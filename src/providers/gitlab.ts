/**
 * GitLab provider implementation
 * Maps GitLab API v4 to the unified Provider base class
 *
 * Key differences from GitHub:
 * - Uses Private-Token header (not Authorization)
 * - Merge Requests instead of Pull Requests
 * - path_with_namespace instead of full_name
 * - iid (project-scoped) vs id (global) for issues/MRs
 * - x-next-page header for pagination (not Link header)
 * - Most endpoints require numeric project ID
 */

import type { ForgeProvider as Forge, ReleaseRef } from "forges";
import { gitlab } from "forges/gitlab";

import {
  ForgeBackedProvider,
  type BranchRequest,
  type BranchSlice,
  type ForgeOptions,
  type ReleaseTag,
  type ReviewThreadRef,
} from "./forge.ts";

import {
  type ContinuedPage,
  type Positioned,
  type Numbered,
  type NumberedPage,
  type NumberedSearchPage,
  type WithPage,
  type ProviderRawTypes,
  type RepositoryTreeRequest,
  type RepositoryTreeSlice,
} from "../provider.ts";
import type {
  RepositoryContents,
  RepositoryContentsOptions,
  RepositoryEntry,
  ProviderConfig,
  RepoRef,
  Repository,
  RepositoryMergeSettings,
  RepositoryPermission,
  CodeSearchItem,
  CodeSearchOptions,
  CiJob,
  CiJobLog,
  CiJobLogOptions,
  CiRun,
  Commit,
  CommitComparison,
  CommitPatch,
  CommitPatchFile,
  CommitPatchOptions,
  CommitSearchItem,
  CommitSearchOptions,
  CommitSearchResult,
  CommitSummary,
  CompareCommitsOptions,
  ContributionTemplateKind,
  ContributionTemplateSummary,
  Issue,
  IssueRef,
  PullRequest,
  ClosingIssue,
  PullRequestCheck,
  PullRequestReview,
  PullRequestReviewState,
  PullRequestFile,
  PullRequestSearchItem,
  GlobalPullRequestSearchOptions,
  GlobalPullRequestSearchResult,
  GlobalIssueSearchOptions,
  GlobalIssueSearchResult,
  User,
  Owner,
  ListOptions,
  ListCommentOptions,
  ListPullRequestChecksOptions,
  ListCiRunsOptions,
  ListCommitChecksOptions,
  ListPullRequestReviewsOptions,
  ListPullRequestFilesOptions,
  ListReactionOptions,
  ListThreadOptions,
  Comment,
  CreateCommentInput,
  CreateIssueInput,
  CreatePullRequestInput,
  CreatePullRequestReviewInput,
  CreateReleaseInput,
  IssueState,
  ListTagsOptions,
  Reaction,
  Release,
  ReplyThreadInput,
  Tag,
  Thread,
  ThreadComment,
  UpdateCommentInput,
  UpdateIssueInput,
  UpdatePullRequestInput,
  MergePullRequestInput,
  UpdateReleaseInput,
} from "../types.ts";
import { rawFetch } from "../http.ts";
import { cachedFetch, invalidateCache } from "../cache.ts";
import {
  FetchError,
  ForgesError,
  normalizeError,
  normalizeMergeError,
  NotFoundError,
} from "../errors.ts";
import { assertProviderConfig } from "../provider-config.ts";
import {
  encodeApiResponsePathSegment,
  encodePathSegment,
  encodeRefPathSegment,
  encodeRevisionPathSegment,
  normalizeApiBaseURL,
} from "./base-url.ts";
import { normalizeCiRunState } from "../ci-run.ts";
import { normalizeReviewState } from "../review.ts";
import { countDiffLines } from "../changed-file.ts";
import { changesAssignees, nextAssignees } from "../update-input.ts";
import { mergeSettings } from "../repository-merge.ts";
import { repositoryTimes } from "../repository-times.ts";
import { buildCommitPatch } from "../commit-patch.ts";
import { parseLinkHeader, slicePage } from "../pagination.ts";
import { buildCiJobLog, cleanGitLabTrace, jobStarted, readJobLogText } from "../ci-job-log.ts";
import {
  assertContinuationRef,
  assertFileSize,
  buildRepositoryFile,
  gitTreeEntryType,
  isCommitSha,
} from "../repository-contents.ts";

const MAX_COMMIT_DIFF_PAGES = 100;
const MAX_TREE_PAGES = 10;
const MAX_SEARCH_PROJECT_REQUESTS = 5;
/** Matches GitLab's basic search counts beyond the pages already read. */
const SEARCH_COUNT_LIMIT = 100;
const MAX_PIPELINE_NAME_REQUESTS = 5;
const MAX_TAG_TARGET_REQUESTS = 5;
const MAX_CONTRIBUTION_TEMPLATE_PAGES = 100;

/** By project id, so a renamed project resolves the way its REST lookup did. */
const MERGE_REQUEST_HEAD_QUERY = `
  query($projects: [ID!], $iid: String!) {
    projects(ids: $projects) {
      nodes { mergeRequest(iid: $iid) { diffHeadSha headPipeline { id } } }
    }
  }
`;

// GitLab API response types (internal)

interface GitLabContributionTemplate {
  key: string;
  name: string;
  content?: string;
}

interface GitLabTreeEntry {
  name: string;
  path: string;
  type: string;
}

interface GitLabProjectParent {
  path_with_namespace: string;
  web_url: string;
}

interface GitLabProjectAccess {
  access_level: number;
}

interface GitLabCodeSearchItem {
  path: string;
  ref: string;
  project_id: number;
}

/** A commit search row names its project only by id. */
interface GitLabCommitSearchItem extends GitLabCommit {
  project_id: number;
}

interface GitLabProject {
  id: number;
  name: string;
  path_with_namespace: string;
  description: string | null;
  visibility: string;
  default_branch: string | null;
  web_url: string;
  http_url_to_repo: string;
  namespace: {
    path: string;
    avatar_url: string | null;
  };
  owner?: {
    username: string;
    avatar_url: string | null;
  };
  forked_from_project?: GitLabProjectParent | null;
  mr_default_target_self?: boolean;
  permissions?: {
    project_access: GitLabProjectAccess | null;
    group_access: GitLabProjectAccess | null;
  } | null;
  /** Sent only to a signed-in caller. An anonymous read gets the basic project. */
  merge_method?: string | null;
  squash_option?: string | null;
  remove_source_branch_after_merge?: boolean | null;
  merge_requests_access_level?: string | null;
  created_at?: string | null;
  last_activity_at?: string | null;
}

interface GitLabJob {
  id: number;
  name: string;
  status: string;
  started_at: string | null;
  finished_at: string | null;
  web_url: string;
  pipeline: { id: number };
}

interface GitLabPipeline {
  id: number;
  project_id: number;
  ref: string | null;
  sha: string;
  status: string;
  name?: string | null;
  source?: string | null;
  web_url?: string | null;
}

interface GitLabAssignee {
  id?: number;
  username: string;
}

interface GitLabIssue {
  id: number;
  iid: number;
  title: string;
  description: string | null;
  state: string;
  labels: string[];
  author: {
    username: string;
  };
  assignees?: GitLabAssignee[];
  created_at: string;
  updated_at: string;
  web_url: string;
  references?: { full?: string | null } | null;
}

interface GitLabMergeRequest {
  id: number;
  iid: number;
  title: string;
  description: string | null;
  state: string;
  labels: string[];
  author: {
    username: string;
  };
  assignees?: GitLabAssignee[];
  created_at: string;
  updated_at: string;
  web_url: string;
  source_branch: string;
  target_branch: string;
  merged_at: string | null;
  merge_user?: { username: string } | null;
  merged_by?: { username: string } | null;
  draft: boolean;
  merge_commit_sha: string | null;
  sha?: string | null;
  merge_status?: string | null;
  detailed_merge_status?: string | null;
  head_pipeline?: GitLabPipeline | null;
  references?: { full?: string | null } | null;
}

interface GitLabGraphQLResponse<T> {
  data?: T | null;
  errors?: Array<{ message: string }>;
}

interface GitLabMergeRequestHeadData {
  projects: {
    nodes: Array<{
      mergeRequest: { diffHeadSha: string | null; headPipeline: { id: string } | null } | null;
    }>;
  } | null;
}

interface GitLabMergeRequestDiff {
  old_path: string;
  new_path: string;
  new_file: boolean;
  renamed_file: boolean;
  deleted_file: boolean;
  collapsed?: boolean;
  too_large?: boolean;
  diff: string;
}

interface GitLabRepositoryFile {
  size: number;
  encoding: string;
  content: string;
  commit_id: string;
}

interface GitLabTreeEntry {
  name: string;
  path: string;
  type: string;
  mode: string;
}

interface GitLabComparison {
  commits: GitLabCommit[];
  diffs: GitLabMergeRequestDiff[];
}

interface GitLabCommit {
  id: string;
  message: string;
  author_name: string;
  author_email: string;
  authored_date: string;
  committer_name: string;
  committer_email: string;
  committed_date: string;
  parent_ids: string[];
  web_url: string;
}

interface GitLabUser {
  id: number;
  username: string;
  name: string;
  email?: string | null;
  public_email?: string | null;
  avatar_url: string | null;
  is_admin?: boolean;
  bio?: string | null;
  organization?: string | null;
  location?: string | null;
  website_url?: string | null;
  followers?: number;
  following?: number;
  created_at?: string;
  web_url?: string;
}

interface GitLabNote {
  id: number;
  type: string | null;
  body: string;
  author: {
    username: string;
  };
  created_at: string;
  updated_at: string;
  system: boolean;
  resolvable?: boolean;
}

interface GitLabReviewUser {
  id: number;
  username: string;
}

interface GitLabMergeRequestReviewer {
  user: GitLabReviewUser;
  state?: string | null;
}

interface GitLabMergeRequestApproval {
  user: GitLabReviewUser;
  approved_at?: string | null;
}

interface GitLabMergeRequestApprovals {
  approved_by?: GitLabMergeRequestApproval[] | null;
}

interface GitLabAwardEmoji {
  name: string;
  user: { username: string } | null;
  created_at: string;
}

/** GitLab names the GitHub reactions by shortcode, and four of them differ. */
const GITHUB_REACTIONS = new Map([
  ["thumbsup", "+1"],
  ["thumbsdown", "-1"],
  ["smile", "laugh"],
  ["tada", "hooray"],
]);

/** GitLab releases carry no id; the tag is the whole identity. */
interface GitLabTag {
  name: string;
  /** The tag object of an annotated tag, the commit itself for a lightweight one. */
  target: string;
  /** Null without a tagger, which is how a tag on a tree arrives. Missing before GitLab 16.11. */
  created_at?: string | null;
  /** Already peeled, but the default branch head for a tag on a tree. */
  commit: { id: string; committed_date: string } | null;
}

/** A tag never predates its commit, so a missing or earlier date marks the answer as suspect. */
function tagPredatesCommit(raw: GitLabTag): boolean {
  if (raw.created_at === undefined) return false;
  const tagged = Date.parse(raw.created_at ?? "");
  const committed = Date.parse(raw.commit?.committed_date ?? "");
  return !(tagged >= committed);
}

interface GitLabRelease {
  tag_name: string;
  name: string | null;
  description: string | null;
  author?: { username: string } | null;
  created_at: string;
  released_at: string | null;
  _links?: { self?: string | null } | null;
}

interface GitLabRawTypes extends ProviderRawTypes {
  owner: GitLabProject;
  repository: GitLabProject;
  issue: GitLabIssue;
  pullRequest: GitLabMergeRequest;
  user: GitLabUser;
  thread: GitLabDiscussion;
  comment: GitLabNote;
}

interface GitLabDiscussionPosition {
  new_path?: string | null;
  old_path?: string | null;
  new_line?: number | null;
  old_line?: number | null;
  line_range?: {
    start?: { new_line?: number | null; old_line?: number | null };
  };
}

interface GitLabDiscussionNote {
  id: number;
  body: string;
  author: { username: string };
  created_at: string;
  system: boolean;
  resolvable?: boolean;
  resolved?: boolean;
  position?: GitLabDiscussionPosition | null;
}

interface GitLabDiscussion {
  id: string;
  individual_note: boolean;
  notes: GitLabDiscussionNote[];
}

/**
 * Encode a GitLab namespace path while preserving nested group boundaries.
 */
function encodeNamespacePath(namespace: string): string {
  return namespace
    .split("/")
    .map((group) => encodePathSegment(group, "Each owner group"))
    .join("%2F");
}

/** GitLab serves GraphQL beside REST, at `api/graphql` under the same instance. */
function gitlabGraphqlUrl(apiBaseURL: string): string {
  return new URL("graphql", apiBaseURL.replace(/\/v4\/*$/u, "/")).toString();
}

/** GitLab sends no web URL for a note, so the comment goes out without one. */
function discussionThreadComment(note: GitLabDiscussionNote): ThreadComment {
  return {
    id: String(note.id),
    body: note.body,
    author: { login: note.author.username },
    url: "",
    createdAt: note.created_at,
  };
}

/**
 * Encode owner/repo as GitLab project path for API requests.
 * GitLab requires URL-encoding of the full path (e.g., "owner/repo" → "owner%2Frepo").
 */
function encodeProjectPath(owner: string, repo: string): string {
  return `${encodeNamespacePath(owner)}%2F${encodePathSegment(repo, "Repository name")}`;
}

function encodeWebPath(path: string): string {
  return path.split("/").map(encodeApiResponsePathSegment).join("/");
}

/** The default retry codes without 408: a search that timed out times out again. */
const SEARCH_RETRY_STATUS_CODES = [409, 425, 429, 500, 502, 503, 504];

const DEFAULT_PROJECT_ID_CACHE_MAX = 500;
const DEFAULT_PROJECT_ID_CACHE_TTL = 300000;

interface ProjectIdCacheEntry {
  id: number;
  cachedAt: number;
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) {
    return fallback;
  }

  return Math.floor(value);
}

/** A merge request asks for `merge` under all three, and the project picks how it lands. */
const GITLAB_MERGE_METHODS: ReadonlySet<unknown> = new Set(["merge", "rebase_merge", "ff"]);

const GITLAB_SQUASH_OPTIONS: ReadonlySet<unknown> = new Set([
  "never",
  "always",
  "default_on",
  "default_off",
]);

/** `merge_method` decides how an unsquashed merge lands, `squash_option` whether it may. */
function mapGitLabMergeSettings(raw: GitLabProject): RepositoryMergeSettings | null {
  const squash = raw.squash_option;
  if (!GITLAB_MERGE_METHODS.has(raw.merge_method) || !GITLAB_SQUASH_OPTIONS.has(squash)) {
    return null;
  }
  const open = raw.merge_requests_access_level !== "disabled";
  return mergeSettings(
    { merge: open && squash !== "always", squash: open && squash !== "never", rebase: false },
    {
      defaultMethod: squash === "always" || squash === "default_on" ? "squash" : "merge",
      squashTitle: null,
      squashMessage: null,
      deleteBranchOnMerge: raw.remove_source_branch_after_merge ?? null,
    },
  );
}

/** Guest views and comments: read. Planner and Reporter manage issues, no push: triage. */
function mapGitLabPermission(
  permissions: GitLabProject["permissions"],
): RepositoryPermission | null {
  if (permissions === undefined || permissions === null) return null;
  const accessLevel = Math.max(
    permissions.project_access?.access_level ?? 0,
    permissions.group_access?.access_level ?? 0,
  );
  if (accessLevel >= 50) return "admin";
  if (accessLevel >= 40) return "maintain";
  if (accessLevel >= 30) return "write";
  if (accessLevel >= 15) return "triage";
  if (accessLevel >= 10) return "read";
  return "none";
}

/**
 * GitLab splits the label fields on commas and refuses a comma in a label title,
 * so such a name could only ever reach two other labels.
 */
function assertNoCommaLabels(input: UpdateIssueInput): void {
  const commaLabel = [...(input.addLabels ?? []), ...(input.removeLabels ?? [])].find((name) =>
    name.includes(","),
  );
  if (commaLabel !== undefined) {
    throw new ForgesError(`GitLab label names cannot contain a comma: ${commaLabel}`, {
      status: 400,
      platform: "gitlab",
    });
  }
}

/** An issue or merge request, with the route GitLab files its notes under. */
type Noteable = Readonly<IssueRef & { resource: "issues" | "merge_requests" }>;

/**
 * GitLab provider — implements the unified Provider base class for GitLab API v4.

 *
 * Handles the fundamental differences between GitLab and GitHub:
 * - Private-Token authentication
 * - Merge Requests mapped to PullRequests
 * - Numeric project IDs required for most endpoints
 * - x-next-page pagination headers
 */
export class GitLabProvider extends ForgeBackedProvider<GitLabRawTypes> {
  private readonly apiBaseURL: string;
  private projectIdCache = new Map<string, ProjectIdCacheEntry>();
  /** Lookups still in flight, so concurrent reads of one project share a request. */
  private projectIdLoads = new Map<string, Promise<number>>();
  private readonly projectIdCacheMax: number;
  private readonly projectIdCacheTtl: number;

  constructor(config: ProviderConfig) {
    assertProviderConfig(config, "gitlab");
    const apiBaseURL = normalizeApiBaseURL(config.baseURL, {
      fallbackBaseURL: "https://gitlab.com/api/v4",
      apiPath: "/api/v4",
    });
    super("gitlab", { apiBaseURL, token: config.token, fetch: config.fetch });
    this.apiBaseURL = apiBaseURL;

    this.projectIdCacheMax = normalizePositiveInteger(
      config.gitlab?.projectIdCacheMax,
      DEFAULT_PROJECT_ID_CACHE_MAX,
    );
    this.projectIdCacheTtl = normalizePositiveInteger(
      config.gitlab?.projectIdCacheTtl,
      DEFAULT_PROJECT_ID_CACHE_TTL,
    );
  }

  protected override assertOwnerPath(owner: string): void {
    encodeNamespacePath(owner);
  }

  /** The project id comes along, so later reads by path skip their lookup. */
  protected override async getRepo(ref: RepoRef): Promise<Repository> {
    const repository = await super.getRepo(ref);
    this.setCachedProjectId(`${ref.owner}/${ref.repo}`, Number(repository.id));
    return repository;
  }

  protected override createForge(options: ForgeOptions): Forge {
    return gitlab(options) as Forge;
  }

  /** The mappers here read GitLab's own payload. */
  protected override forgePayload(item: Readonly<{ raw: unknown }>): unknown {
    return item.raw;
  }

  /** GitLab keys a release by its tag, so the update needs no read first. */
  protected override releaseRef(forge: Forge, release: ReleaseTag): Promise<ReleaseRef> {
    return Promise.resolve({
      forge: forge.forge,
      instance: forge.instance,
      repo: this.repoRef(forge, release),
      id: release.tag,
      tag: release.tag,
    });
  }

  /** GitLab answered every state when none was named, and keeps doing so. */
  protected override listIssues(
    ref: RepoRef,
    options?: Positioned<ListOptions>,
  ): Promise<ContinuedPage<Issue>> {
    return super.listIssues(ref, { ...options, state: options?.state ?? "all" });
  }

  protected override mapOwner(raw: GitLabProject): Owner {
    if (raw.owner) {
      return {
        login: raw.owner.username,
        avatarUrl: this.normalizeAvatarUrl(raw.owner.avatar_url),
      };
    }
    return {
      login: raw.namespace.path,
      avatarUrl: this.normalizeAvatarUrl(raw.namespace.avatar_url),
    };
  }

  private normalizeAvatarUrl(avatarUrl: string | null): string {
    if (!avatarUrl || !avatarUrl.startsWith("/")) return avatarUrl ?? "";
    return new URL(avatarUrl, this.apiBaseURL).toString();
  }

  protected override mapRepository(raw: GitLabProject): Repository {
    return {
      id: String(raw.id),
      name: raw.name,
      fullName: raw.path_with_namespace,
      description: raw.description ?? "",
      private: raw.visibility === "private",
      defaultBranch: raw.default_branch ?? "main",
      url: raw.web_url,
      cloneUrl: raw.http_url_to_repo,
      isFork: raw.forked_from_project != null || raw.mr_default_target_self !== undefined,
      parent: raw.forked_from_project
        ? {
            fullName: raw.forked_from_project.path_with_namespace,
            url: raw.forked_from_project.web_url,
          }
        : null,
      viewerPermission: mapGitLabPermission(raw.permissions),
      merge: mapGitLabMergeSettings(raw),
      owner: this.mapOwner(raw),
      ...repositoryTimes({ createdAt: raw.created_at, updatedAt: raw.last_activity_at }),
    };
  }

  private mapGitLabState(state: string): IssueState {
    return state === "closed" || state === "merged" ? "closed" : "open";
  }

  protected override mapCiJob(raw: GitLabJob): CiJob {
    return {
      id: String(raw.id),
      runId: String(raw.pipeline.id),
      name: raw.name,
      ...normalizeCiRunState(raw.status),
      startedAt: raw.started_at,
      completedAt: raw.finished_at,
      url: raw.web_url,
      steps: [],
    };
  }

  protected override mapCiRun(raw: GitLabPipeline): CiRun {
    return {
      id: String(raw.id),
      name: raw.name || null,
      event: raw.source || null,
      branch: raw.ref ?? "",
      revision: raw.sha,
      ...normalizeCiRunState(raw.status),
      url: raw.web_url ?? "",
    };
  }

  protected override mapCommitSummary(raw: GitLabCommit): CommitSummary {
    return {
      sha: raw.id,
      message: raw.message,
      author: {
        name: raw.author_name,
        email: raw.author_email,
        date: raw.authored_date,
      },
      committer: {
        name: raw.committer_name,
        email: raw.committer_email,
        date: raw.committed_date,
      },
      parents: raw.parent_ids,
      url: raw.web_url,
    };
  }

  private mapPullRequestCheck(raw: GitLabPipeline): PullRequestCheck {
    return {
      id: String(raw.id),
      name: raw.name ?? "pipeline",
      ...normalizeCiRunState(raw.status),
      url: raw.web_url ?? "",
    };
  }

  /**
   * Merge request pipeline rows carry no `name`, so the project the pipeline ran in serves it, read
   * fresh because a pipeline can be renamed; a failed read keeps the check under the fallback name.
   */
  private async readPullRequestCheck(raw: GitLabPipeline): Promise<PullRequestCheck> {
    try {
      const pipeline = await this.client<GitLabPipeline>(
        `/projects/${raw.project_id}/pipelines/${raw.id}`,
      );
      return this.mapPullRequestCheck({ ...raw, name: pipeline.name });
    } catch (error: unknown) {
      console.warn(`[forges] Could not read the name of pipeline ${raw.id}: ${String(error)}`);
      return this.mapPullRequestCheck(raw);
    }
  }

  /** List rows carry no pipeline name, so each one costs a read, a few at a time. */
  async #readPipelineChecks(pipelines: GitLabPipeline[]): Promise<PullRequestCheck[]> {
    const items: PullRequestCheck[] = [];
    for (let offset = 0; offset < pipelines.length; offset += MAX_PIPELINE_NAME_REQUESTS) {
      const batch = pipelines.slice(offset, offset + MAX_PIPELINE_NAME_REQUESTS);
      items.push(...(await Promise.all(batch.map((raw) => this.readPullRequestCheck(raw)))));
    }
    return items;
  }

  private mapPullRequestFile(raw: GitLabMergeRequestDiff): PullRequestFile {
    const counts =
      raw.collapsed === true || raw.too_large === true
        ? { additions: null, deletions: null }
        : countDiffLines(raw.diff);
    return {
      path: raw.new_path,
      status: raw.renamed_file
        ? "renamed"
        : raw.new_file
          ? "added"
          : raw.deleted_file
            ? "removed"
            : "modified",
      ...counts,
    };
  }

  protected override mapIssue(raw: GitLabIssue): Issue {
    return {
      id: String(raw.id),
      number: raw.iid,
      title: raw.title,
      body: raw.description ?? "",
      state: this.mapGitLabState(raw.state),
      labels: raw.labels,
      author: { login: raw.author.username },
      assignees: (raw.assignees ?? []).map(({ username }) => ({ login: username })),
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
      url: raw.web_url,
    };
  }

  private mapPullRequestSearchItem(raw: GitLabMergeRequest): PullRequestSearchItem {
    return {
      id: String(raw.id),
      number: raw.iid,
      title: raw.title,
      body: raw.description ?? "",
      state: this.mapGitLabState(raw.state),
      labels: raw.labels,
      author: { login: raw.author.username },
      assignees: (raw.assignees ?? []).map(({ username }) => ({ login: username })),
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
      url: raw.web_url,
      merged: raw.merged_at !== null,
      draft: raw.draft,
    };
  }

  protected override mapPullRequest(raw: GitLabMergeRequest): PullRequest {
    const searchItem = this.mapPullRequestSearchItem(raw);
    // `merged_by` is deprecated in favor of `merge_user`, which is also set before
    // the merge on a merge request queued to merge when its pipeline succeeds.
    const mergeUser = searchItem.merged ? (raw.merge_user ?? raw.merged_by ?? null) : null;
    return {
      ...searchItem,
      sourceBranch: raw.source_branch,
      targetBranch: raw.target_branch,
      mergeCommitSha: searchItem.merged ? (raw.merge_commit_sha ?? "") : "",
      mergedAt: raw.merged_at,
      mergedBy: mergeUser ? { login: mergeUser.username } : null,
      headSha: raw.sha ?? "",
      mergeable:
        raw.merge_status === "can_be_merged"
          ? true
          : raw.merge_status === "cannot_be_merged"
            ? false
            : null,
      mergeStatus: raw.detailed_merge_status ?? raw.merge_status ?? "",
    };
  }

  protected override mapUser(raw: GitLabUser): User {
    return {
      id: String(raw.id),
      login: raw.username,
      name: raw.name,
      email: raw.email || raw.public_email || "",
      avatarUrl: raw.avatar_url ?? "",
      isAdmin: raw.is_admin ?? false,
      bio: raw.bio ?? "",
      company: raw.organization ?? "",
      location: raw.location ?? "",
      website: raw.website_url ?? "",
      followers: raw.followers ?? 0,
      following: raw.following ?? 0,
      createdAt: raw.created_at ?? "",
      url: raw.web_url ?? "",
    };
  }

  protected override mapThread(raw: GitLabDiscussion): Thread {
    const notes = raw.notes.filter((note) => !note.system);
    const firstNote = notes[0];
    const resolvable = notes.find((note) => note.resolvable);
    const position = firstNote?.position;
    return {
      id: raw.id,
      isResolved: resolvable?.resolved === true,
      isOutdated: false,
      path: position?.new_path ?? position?.old_path ?? "",
      line: position?.new_line ?? position?.old_line ?? null,
      startLine:
        position?.line_range?.start?.new_line ?? position?.line_range?.start?.old_line ?? null,
      comments: notes.map(discussionThreadComment),
    };
  }

  protected override mapComment(raw: GitLabNote): Comment {
    return {
      id: String(raw.id),
      body: raw.body,
      author: { login: raw.author.username },
      url: "",
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  private mapStateFilter(state?: IssueState | "all"): string | undefined {
    if (!state || state === "all") return undefined;
    return state === "open" ? "opened" : state;
  }

  private async resolveAssigneeFields(assignees?: string[]): Promise<Record<string, unknown>> {
    if (!assignees?.length) return {};
    return this.assigneeFields(await this.resolveUserIds(assignees));
  }

  private assigneeFields(ids: readonly number[]): Record<string, unknown> {
    const onlyAssignee = ids[0];
    return ids.length === 1 && onlyAssignee !== undefined
      ? { assignee_id: onlyAssignee }
      : { assignee_ids: ids };
  }

  private resolveUserIds(usernames: readonly string[]): Promise<number[]> {
    return Promise.all(
      usernames.map(async (username) => {
        const users = await this.client<GitLabUser[]>("/users", { query: { username } });
        const match = users.find((user) => user.username.toLowerCase() === username.toLowerCase());
        if (!match) throw new NotFoundError(`User not found: ${username}`, { platform: "gitlab" });
        return match.id;
      }),
    );
  }

  private getCachedProjectId(key: string): number | undefined {
    const entry = this.projectIdCache.get(key);
    if (!entry) {
      return undefined;
    }

    if (Date.now() - entry.cachedAt > this.projectIdCacheTtl) {
      this.projectIdCache.delete(key);
      return undefined;
    }

    this.projectIdCache.delete(key);
    this.projectIdCache.set(key, entry);
    return entry.id;
  }

  private setCachedProjectId(key: string, projectId: number): void {
    this.pruneExpiredProjectIdCache();

    if (this.projectIdCache.size >= this.projectIdCacheMax && !this.projectIdCache.has(key)) {
      const oldestKey = this.projectIdCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.projectIdCache.delete(oldestKey);
      }
    }

    this.projectIdCache.delete(key);
    this.projectIdCache.set(key, {
      id: projectId,
      cachedAt: Date.now(),
    });
  }

  private pruneExpiredProjectIdCache(): void {
    const now = Date.now();

    for (const [key, entry] of this.projectIdCache.entries()) {
      if (now - entry.cachedAt > this.projectIdCacheTtl) {
        this.projectIdCache.delete(key);
      }
    }
  }

  /**
   * Resolve a project's numeric ID from owner/repo path.
   * Caches the result to avoid repeated lookups.
   */
  private async resolveProjectId(owner: string, repo: string): Promise<number> {
    const key = `${owner}/${repo}`;
    const cached = this.getCachedProjectId(key);
    if (cached !== undefined) {
      return cached;
    }
    const pending = this.projectIdLoads.get(key);
    if (pending) return pending;

    const load = (async () => {
      try {
        const encoded = encodeProjectPath(owner, repo);
        const project = await this.client<GitLabProject>(`/projects/${encoded}`);
        this.setCachedProjectId(key, project.id);
        return project.id;
      } catch (error: unknown) {
        throw normalizeError(error, "gitlab");
      }
    })();
    this.projectIdLoads.set(key, load);
    // Settled callbacks run after the set above, even when the lookup failed synchronously.
    const settle = () => this.projectIdLoads.delete(key);
    void load.then(settle, settle);
    return load;
  }

  /**
   * Parse GitLab pagination headers into PageResult metadata.
   */
  private parsePagination<T>(items: T[], headers: Headers): NumberedPage<T> {
    const nextPage = headers.get("x-next-page");
    const total = headers.get("x-total");

    return {
      items,
      totalCount: total ? parseInt(total, 10) : undefined,
      hasNextPage: nextPage !== null && nextPage !== "",
      nextPage: nextPage !== null && nextPage !== "" ? parseInt(nextPage, 10) : undefined,
    };
  }

  // --- Repos ---

  /** GitLab can send X-Next-Page without a Link. */
  protected override async branchPage({ repo, options }: BranchRequest): Promise<BranchSlice> {
    const project = encodeProjectPath(repo.owner, repo.name);
    const page = Number(options.cursor?.token ?? 1);
    const { data, headers } = await rawFetch<
      {
        name: string;
        commit?: { id: string };
        default?: boolean;
        protected?: boolean;
      }[]
    >(this.client, {
      url: `/projects/${project}/repository/branches`,
      query: { page, per_page: options.perPage },
    });
    if (!data) throw new ForgesError("GitLab returned no branches page", { platform: "gitlab" });
    const { nextPage, totalCount } = this.parsePagination(data, headers);
    const link = nextPage ? undefined : parseLinkHeader(headers.get("link")).next;
    const token = nextPage
      ? String(nextPage)
      : link && URL.parse(link, this.apiBaseURL)?.searchParams.get("page");
    const start =
      (Number(headers.get("x-page") ?? page) - 1) *
      Number(headers.get("x-per-page") ?? options.perPage);
    return {
      items: data.map((raw) => ({
        name: raw.name,
        sha: raw.commit?.id ?? "",
        isDefault: raw.default,
        isProtected: raw.protected,
        raw,
      })),
      incomplete: totalCount !== undefined && start + data.length < totalCount,
      ...(token ? { cursor: { token } } : {}),
    };
  }

  /** Version order, newest first, as GitHub lists them; `forges` doesn't ask for it. */
  protected override async listTags(
    { owner, repo }: RepoRef,
    options?: WithPage<ListTagsOptions>,
  ): Promise<NumberedPage<Tag>> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const { data, headers } = await rawFetch<GitLabTag[]>(this.client, {
        url: `/projects/${projectId}/repository/tags`,
        query: {
          order_by: "version",
          sort: "desc",
          page: options?.page ?? 1,
          per_page: options?.perPage ?? 30,
        },
      });
      const rows = data ?? [];
      const tags: Tag[] = [];
      for (let offset = 0; offset < rows.length; offset += MAX_TAG_TARGET_REQUESTS) {
        const batch = rows.slice(offset, offset + MAX_TAG_TARGET_REQUESTS);
        tags.push(...(await Promise.all(batch.map((raw) => this.peelTag(projectId, raw)))));
      }
      return this.parsePagination(tags, headers);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  /** Reads the target of a tag GitLab can't date after its commit. A 404 means a tree. */
  private async peelTag(projectId: number, raw: GitLabTag): Promise<Tag> {
    const sha = raw.commit?.id ?? null;
    if (sha === null || raw.target === sha || !tagPredatesCommit(raw))
      return { name: raw.name, sha };
    try {
      const commit = await this.client<{ id: string }>(
        `/projects/${projectId}/repository/commits/${encodePathSegment(raw.target)}`,
      );
      return { name: raw.name, sha: commit.id };
    } catch (error: unknown) {
      const normalized = normalizeError(error, "gitlab");
      if (normalized.status === 404) return { name: raw.name, sha: null };
      throw normalized;
    }
  }

  protected override async readRepositoryContents(
    { owner, repo }: RepoRef,
    { path, ...options }: RepositoryContentsOptions & { path: string },
  ): Promise<RepositoryContents> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const ref = options?.ref ?? "HEAD";
      if (path !== "") {
        const file = await this.tryRepositoryFile(projectId, { path, ref });
        if (file !== null) {
          assertContinuationRef(options, file.commit_id);
          assertFileSize(path, file.size);
          if (file.encoding !== "base64") {
            throw new ForgesError(`GitLab returned no content for ${path}`, {
              status: 502,
              platform: "gitlab",
            });
          }
          return buildRepositoryFile({ path, sha: file.commit_id, base64: file.content }, options);
        }
      }

      const commit = await this.client<GitLabCommit>(
        `/projects/${projectId}/repository/commits/${encodeRevisionPathSegment(ref, "Ref")}`,
      );
      assertContinuationRef(options, commit.id);
      const entries: RepositoryEntry[] = [];
      let entriesComplete = true;
      let page = 1;
      while (true) {
        const { data, headers } = await rawFetch<GitLabTreeEntry[]>(this.client, {
          url: `/projects/${projectId}/repository/tree`,
          query: { ref: commit.id, path: path === "" ? undefined : path, page, per_page: 100 },
        });
        entries.push(...(data ?? []).map((entry) => this.mapTreeEntry(entry)));
        const next = headers.get("x-next-page");
        if (next === null || next === "") break;
        const nextPage = Number.parseInt(next, 10);
        if (!Number.isInteger(nextPage) || nextPage <= page || nextPage > MAX_TREE_PAGES) {
          entriesComplete = false;
          break;
        }
        page = nextPage;
      }
      if (entries.length === 0 && path !== "") {
        throw new NotFoundError(`Resource not found: ${path}`, { platform: "gitlab" });
      }
      return { type: "directory", path, sha: commit.id, entries, entriesComplete };
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  /** GitLab pages a recursive tree itself and sends no sizes. */
  protected override async listRepositoryTree(
    { owner, repo }: RepoRef,
    { ref, path, perPage, sha: pinned, page = 1 }: RepositoryTreeRequest,
  ): Promise<RepositoryTreeSlice> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const sha =
        pinned ??
        (isCommitSha(ref)
          ? ref
          : (
              await this.client<GitLabCommit>(
                `/projects/${projectId}/repository/commits/${encodeRevisionPathSegment(ref ?? "HEAD", "Ref")}`,
              )
            ).id);
      const { data, headers } = await rawFetch<GitLabTreeEntry[]>(this.client, {
        url: `/projects/${projectId}/repository/tree`,
        query: {
          ref: sha,
          path: path === "" ? undefined : path,
          recursive: "true",
          page,
          per_page: perPage,
        },
      });
      const items = (data ?? []).map((entry) => ({
        path: entry.path,
        type: gitTreeEntryType(entry),
        size: null,
      }));
      const { hasNextPage, totalCount } = this.parsePagination(items, headers);
      return { items, totalCount, hasNextPage, sha, path, truncated: false };
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  /** The files API answers 404 for a directory too, so null means "try the tree". */
  private async tryRepositoryFile(
    projectId: number,
    { path, ref }: Readonly<{ path: string; ref: string }>,
  ): Promise<GitLabRepositoryFile | null> {
    try {
      return await this.client<GitLabRepositoryFile>(
        `/projects/${projectId}/repository/files/${encodeURIComponent(path)}`,
        { query: { ref } },
      );
    } catch (error: unknown) {
      const normalized = normalizeError(error, "gitlab");
      if (normalized.status === 404) return null;
      throw normalized;
    }
  }

  private mapTreeEntry(entry: GitLabTreeEntry): RepositoryEntry {
    return { name: entry.name, path: entry.path, type: gitTreeEntryType(entry), size: null };
  }

  private contributionTemplateApiType(kind: ContributionTemplateKind): string {
    return kind === "issue" ? "issues" : "merge_requests";
  }

  private contributionTemplateDirectory(kind: ContributionTemplateKind): string {
    return kind === "issue" ? ".gitlab/issue_templates" : ".gitlab/merge_request_templates";
  }

  private nextContributionTemplatePage(headers: Headers, page: number): number | null {
    const next = headers.get("x-next-page");
    if (next === null || next === "") return null;
    const parsed = Number.parseInt(next, 10);
    if (!Number.isInteger(parsed) || parsed <= page || parsed > MAX_CONTRIBUTION_TEMPLATE_PAGES) {
      throw new ForgesError("GitLab returned unsafe template pagination", {
        status: 502,
        platform: "gitlab",
      });
    }
    return parsed;
  }

  private async collectContributionTemplateRows(
    projectId: number,
    apiType: string,
  ): Promise<GitLabContributionTemplate[]> {
    const rows: GitLabContributionTemplate[] = [];
    let page = 1;
    while (page <= MAX_CONTRIBUTION_TEMPLATE_PAGES) {
      const { data, headers } = await rawFetch<GitLabContributionTemplate[]>(this.client, {
        url: `/projects/${projectId}/templates/${apiType}`,
        query: { page, per_page: 100 },
      });
      rows.push(...(data ?? []));
      const next = this.nextContributionTemplatePage(headers, page);
      if (next === null) break;
      page = next;
    }
    return rows;
  }

  private async collectLocalContributionTemplates(
    projectId: number,
    { directory, ref }: Readonly<{ directory: string; ref: string }>,
  ): Promise<Map<string, string>> {
    const local = new Map<string, string>();
    let page = 1;
    try {
      while (page <= MAX_CONTRIBUTION_TEMPLATE_PAGES) {
        const { data, headers } = await rawFetch<GitLabTreeEntry[]>(this.client, {
          url: `/projects/${projectId}/repository/tree`,
          query: { path: directory, ref, page, per_page: 100 },
        });
        for (const entry of data ?? []) {
          if (entry.type !== "blob" || !entry.name.endsWith(".md")) continue;
          local.set(entry.name.slice(0, -3), entry.path);
        }
        const next = this.nextContributionTemplatePage(headers, page);
        if (next === null) break;
        page = next;
      }
      return local;
    } catch (error: unknown) {
      const normalized = normalizeError(error, "gitlab");
      if (normalized.status === 404) return local;
      throw normalized;
    }
  }

  protected override async listContributionTemplates(
    { owner, repo }: RepoRef,
    { kind }: { kind: ContributionTemplateKind },
  ): Promise<ContributionTemplateSummary[]> {
    try {
      const project = await this.client<GitLabProject>(
        `/projects/${encodeProjectPath(owner, repo)}`,
      );
      this.setCachedProjectId(`${owner}/${repo}`, project.id);
      const sourceRef = project.default_branch ?? "main";
      const apiType = this.contributionTemplateApiType(kind);
      const directory = this.contributionTemplateDirectory(kind);
      const [rows, local] = await Promise.all([
        this.collectContributionTemplateRows(project.id, apiType),
        this.collectLocalContributionTemplates(project.id, { directory, ref: sourceRef }),
      ]);
      const seen = new Set<string>();
      return rows.flatMap((row): ContributionTemplateSummary[] => {
        if (seen.has(row.key)) return [];
        seen.add(row.key);
        const sourcePath = local.get(row.key) ?? null;
        const inherited = sourcePath === null;
        return [
          {
            kind,
            key: row.key,
            name: row.name,
            scope: inherited ? "unknown" : "repository",
            inherited,
            sourceRepository: inherited ? null : project.path_with_namespace,
            sourcePath,
            sourceRef: inherited ? null : sourceRef,
          },
        ];
      });
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async readContributionTemplate(
    { owner, repo }: RepoRef,
    template: ContributionTemplateSummary,
  ): Promise<string> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const apiType = this.contributionTemplateApiType(template.kind);
      const row = await this.client<GitLabContributionTemplate>(
        `/projects/${projectId}/templates/${apiType}/${encodeApiResponsePathSegment(template.key)}`,
      );
      if (row.content === undefined) {
        throw new ForgesError("GitLab returned template metadata without content", {
          status: 502,
          platform: "gitlab",
        });
      }
      return row.content;
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async readCiJobLog(
    { owner, repo }: RepoRef,
    { jobId, ...options }: CiJobLogOptions & { jobId: string },
  ): Promise<CiJobLog> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const route = `/projects/${projectId}/jobs/${jobId}`;
      const job = this.mapCiJob(await this.client<GitLabJob>(route));
      if (!jobStarted(job, false)) return buildCiJobLog({ job, log: null }, options);
      const stream = await this.client<unknown, "stream">(`${route}/trace`, {
        responseType: "stream",
      });
      const log = await readJobLogText(stream);
      return buildCiJobLog(
        {
          job,
          log: { text: cleanGitLabTrace(log.text), complete: log.complete, timestamped: false },
        },
        options,
      );
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async getCommit(
    { owner, repo }: RepoRef,
    { sha }: { sha: string },
  ): Promise<Commit> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const encodedSha = encodePathSegment(sha, "Commit SHA");
      const commit = await this.client<GitLabCommit>(
        `/projects/${projectId}/repository/commits/${encodedSha}`,
      );
      const files: PullRequestFile[] = [];
      let page = 1;

      while (page <= MAX_COMMIT_DIFF_PAGES) {
        const { data, headers } = await rawFetch<GitLabMergeRequestDiff[]>(this.client, {
          url: `/projects/${projectId}/repository/commits/${encodedSha}/diff`,
          query: { page, per_page: 100 },
        });
        files.push(...(data ?? []).map((diff) => this.mapPullRequestFile(diff)));

        const next = headers.get("x-next-page");
        if (next === null || next === "") break;
        const nextPage = parseInt(next, 10);
        if (!Number.isInteger(nextPage) || nextPage <= page || nextPage > MAX_COMMIT_DIFF_PAGES) {
          break;
        }
        page = nextPage;
      }

      return {
        ...this.mapCommitSummary(commit),
        files,
        filesComplete: null,
      };
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  /**
   * The compare route answers with every commit and diff at once, oldest commit first, and tells
   * neither what base has that head lacks nor whether it cut the file list.
   */
  protected override async compareCommits(
    { owner, repo }: RepoRef,
    { base, head, ...options }: WithPage<CompareCommitsOptions> & { base: string; head: string },
  ): Promise<Numbered<CommitComparison>> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const comparison = await this.client<GitLabComparison>(
        `/projects/${projectId}/repository/compare`,
        { query: { from: base, to: head } },
      );
      const page = options?.page ?? 1;
      const commits = comparison.commits.map((raw) => this.mapCommitSummary(raw));
      return {
        ...slicePage(commits, { page, perPage: options?.perPage }),
        totalCount: commits.length,
        status: null,
        aheadBy: commits.length,
        behindBy: null,
        mergeBaseSha: null,
        files: page === 1 ? comparison.diffs.map((diff) => this.mapPullRequestFile(diff)) : null,
        filesComplete: null,
      };
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async readCommitPatch(
    { owner, repo }: RepoRef,
    { sha, ...options }: CommitPatchOptions & { sha: string },
  ): Promise<CommitPatch> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const encodedSha = encodeRevisionPathSegment(sha, "Commit SHA");
      const commit = await this.client<GitLabCommit>(
        `/projects/${projectId}/repository/commits/${encodedSha}`,
      );
      if ((options?.offset ?? 0) > 0 && sha !== commit.id) {
        throw new ForgesError("Continue commit patches with the resolved SHA from the first page", {
          status: 409,
        });
      }

      const files: CommitPatchFile[] = [];
      let page = 1;
      while (page <= MAX_COMMIT_DIFF_PAGES) {
        const { data, headers } = await rawFetch<GitLabMergeRequestDiff[]>(this.client, {
          url: `/projects/${projectId}/repository/commits/${encodePathSegment(commit.id)}/diff`,
          query: { page, per_page: 100 },
        });
        files.push(
          ...(data ?? []).map((diff) => {
            const unavailable = diff.too_large === true || diff.collapsed === true;
            const binary = /^Binary files .+ differ$/mu.test(diff.diff);
            const state = unavailable ? "unavailable" : binary ? "binary" : "included";
            return {
              path: diff.new_path,
              previousPath: diff.renamed_file ? diff.old_path : null,
              status: this.mapPullRequestFile(diff).status,
              state,
              patch: state === "included" ? diff.diff : "",
            } satisfies CommitPatchFile;
          }),
        );

        const next = headers.get("x-next-page");
        if (next === null || next === "") break;
        const nextPage = Number.parseInt(next, 10);
        if (!Number.isInteger(nextPage) || nextPage <= page || nextPage > MAX_COMMIT_DIFF_PAGES) {
          break;
        }
        page = nextPage;
      }
      return buildCommitPatch({ sha: commit.id, files, filesComplete: null }, options);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  // --- Code search ---

  protected override async searchCode(
    search: string,
    options?: WithPage<CodeSearchOptions>,
  ): Promise<NumberedSearchPage<CodeSearchItem>> {
    try {
      let route = "/search";
      let scopedProject: GitLabProject | undefined;
      if (options?.owner !== undefined && options.repo !== undefined) {
        scopedProject = await this.client<GitLabProject>(
          `/projects/${encodeProjectPath(options.owner, options.repo)}`,
        );
        this.setCachedProjectId(`${options.owner}/${options.repo}`, scopedProject.id);
        route = `/projects/${scopedProject.id}/search`;
      } else if (options?.owner !== undefined) {
        route = `/groups/${encodeNamespacePath(options.owner)}/search`;
      }

      const response = await rawFetch<GitLabCodeSearchItem[]>(this.client, {
        url: route,
        query: {
          scope: "blobs",
          search,
          page: options?.page ?? 1,
          per_page: options?.perPage ?? 30,
        },
      });
      const rawItems = response.data ?? [];
      // Blob rows expose only project_id, so repository names and web URLs need
      // separate project reads. Deduplicate them and cap concurrency per page.
      const projects = await this.readSearchProjects(rawItems, scopedProject);

      const items = rawItems.flatMap((raw): CodeSearchItem[] => {
        const project = projects.get(raw.project_id);
        if (!project) return [];
        return [
          {
            repository: project.path_with_namespace,
            path: raw.path,
            url: `${project.web_url}/-/blob/${encodeWebPath(raw.ref)}/${encodeWebPath(raw.path)}`,
          },
        ];
      });
      return {
        ...this.parsePagination(items, response.headers),
        incomplete: items.length !== rawItems.length,
      };
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async searchCommits(
    search: string,
    options?: WithPage<CommitSearchOptions>,
  ): Promise<Numbered<CommitSearchResult>> {
    const page = options?.page ?? 1;
    const perPage = options?.perPage ?? 30;
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      !Number.isSafeInteger(perPage) ||
      perPage < 1 ||
      perPage > 100
    ) {
      throw new ForgesError("Commit search requires a positive page and perPage from 1 to 100", {
        status: 400,
        platform: "gitlab",
      });
    }
    const owner = options?.owner;
    const repo = options?.repo;
    const projectScope = owner !== undefined && repo !== undefined;
    try {
      let route = "/search";
      let scopedProject: GitLabProject | undefined;
      if (projectScope) {
        scopedProject = await this.client<GitLabProject>(
          `/projects/${encodeProjectPath(owner, repo)}`,
        );
        this.setCachedProjectId(`${owner}/${repo}`, scopedProject.id);
        route = `/projects/${scopedProject.id}/search`;
      } else if (owner !== undefined) {
        route = `/groups/${encodeNamespacePath(owner)}/search`;
      }

      const response = await rawFetch<GitLabCommitSearchItem[]>(this.client, {
        url: route,
        query: { scope: "commits", search, page, per_page: perPage },
      });
      const rawItems = response.data ?? [];
      const projects = await this.readSearchProjects(rawItems, scopedProject);
      const items = rawItems.flatMap((raw): CommitSearchItem[] => {
        const repository = projects.get(raw.project_id)?.path_with_namespace;
        return repository === undefined ? [] : [{ ...this.mapCommitSummary(raw), repository }];
      });
      // Basic search stops counting 100 matches past the earlier pages, so x-total
      // is no count. At that cap a 100-row page gets no x-next-page though more match.
      const { totalCount, ...pagination } = this.parsePagination(items, response.headers);
      if (!pagination.hasNextPage && totalCount === SEARCH_COUNT_LIMIT + (page - 1) * perPage) {
        pagination.hasNextPage = true;
        pagination.nextPage = page + 1;
      }
      return {
        ...pagination,
        incomplete: items.length !== rawItems.length,
        resultLimit: null,
      };
    } catch (error: unknown) {
      if (
        !projectScope &&
        error instanceof FetchError &&
        error.status === 400 &&
        /\bscope\b/iu.test(JSON.stringify(error.data ?? null))
      ) {
        throw new ForgesError(
          "GitLab searches commits across a group or the whole instance only with advanced search. Pass owner and repo to search one project",
          { status: 501, platform: "gitlab", originalError: error },
        );
      }
      throw normalizeError(error, "gitlab");
    }
  }

  /**
   * Read the projects that search rows name only by id, five requests at a time.
   *
   * A project that fails to load drops its rows. The first failure is thrown
   * only when no project is known at all, since then no row can be kept.
   */
  private async readSearchProjects(
    rawItems: readonly { project_id: number }[],
    scopedProject: GitLabProject | undefined,
  ): Promise<Map<number, GitLabProject>> {
    const projects = new Map<number, GitLabProject>();
    if (scopedProject !== undefined) projects.set(scopedProject.id, scopedProject);
    const projectIds = [...new Set(rawItems.map((item) => item.project_id))].filter(
      (projectId) => !projects.has(projectId),
    );
    let enrichmentError: unknown;
    for (let offset = 0; offset < projectIds.length; offset += MAX_SEARCH_PROJECT_REQUESTS) {
      const batch = projectIds.slice(offset, offset + MAX_SEARCH_PROJECT_REQUESTS);
      await Promise.all(
        batch.map(async (projectId) => {
          try {
            const project = await this.client<GitLabProject>(`/projects/${projectId}`);
            projects.set(projectId, project);
          } catch (error: unknown) {
            enrichmentError ??= error;
          }
        }),
      );
    }
    if (rawItems.length > 0 && projects.size === 0 && enrichmentError !== undefined) {
      throw enrichmentError;
    }
    return projects;
  }

  // --- Issues ---

  protected override async searchIssues(
    { owner, repo }: RepoRef,
    { query: search, ...options }: WithPage<ListOptions> & { query: string },
  ): Promise<NumberedSearchPage<Issue>> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const query: Record<string, string | number> = {
        search,
        page: options?.page ?? 1,
        per_page: options?.perPage ?? 30,
      };

      const stateFilter = this.mapStateFilter(options?.state);
      if (stateFilter) query.state = stateFilter;

      const response = await rawFetch<GitLabIssue[]>(this.client, {
        url: `/projects/${projectId}/issues`,
        query,
      });
      return {
        ...this.parsePagination(
          (response.data ?? []).map((raw) => this.mapIssue(raw)),
          response.headers,
        ),
        incomplete: false,
      };
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async getIssue({ owner, repo, number: iid }: IssueRef): Promise<Issue> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const issue = await this.client<GitLabIssue>(
        `/projects/${projectId}/issues/${encodePathSegment(iid, "Number")}`,
      );
      return this.mapIssue(issue);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async createIssue(
    { owner, repo }: RepoRef,
    input: CreateIssueInput,
  ): Promise<Issue> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const assigneeFields = await this.resolveAssigneeFields(input.assignees);
      const issue = await this.client<GitLabIssue>(`/projects/${projectId}/issues`, {
        method: "POST",
        body: {
          title: input.title,
          description: input.body,
          labels: input.labels?.join(","),
          ...assigneeFields,
        },
      });
      return this.mapIssue(issue);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  // --- Merge Requests (mapped to Pull Requests) ---

  protected override async listPullRequests(
    { owner, repo }: RepoRef,
    options?: WithPage<ListOptions>,
  ): Promise<NumberedPage<PullRequest>> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const query: Record<string, string | number> = {
        page: options?.page ?? 1,
        per_page: options?.perPage ?? 30,
      };

      const stateFilter = this.mapStateFilter(options?.state);
      if (stateFilter) {
        query.state = stateFilter;
      }

      const response = await rawFetch<GitLabMergeRequest[]>(this.client, {
        url: `/projects/${projectId}/merge_requests`,
        query,
      });

      const prs = (response.data ?? []).map((raw) => this.mapPullRequest(raw));
      return this.parsePagination(prs, response.headers);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async listPullRequestFiles(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListPullRequestFilesOptions>,
  ): Promise<NumberedPage<PullRequestFile>> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const response = await rawFetch<GitLabMergeRequestDiff[]>(this.client, {
        url: `/projects/${projectId}/merge_requests/${encodePathSegment(number, "Number")}/diffs`,
        query: {
          page: options?.page ?? 1,
          per_page: options?.perPage ?? 30,
        },
      });
      return this.parsePagination(
        (response.data ?? []).map((raw) => this.mapPullRequestFile(raw)),
        response.headers,
      );
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  /**
   * A merged results pipeline runs on a merge commit, so the head pipeline stands in for it.
   * GraphQL names that one, while REST can still point at the previous head's after a push.
   */
  protected override async listPullRequestChecks(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListPullRequestChecksOptions>,
  ): Promise<NumberedPage<PullRequestCheck>> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const base = `/projects/${projectId}/merge_requests/${encodePathSegment(number, "Number")}`;
      const { headSha, headPipelineId } = await this.#readMergeRequestHead(projectId, number);
      const perPage = options?.perPage ?? 30;
      const page = options?.page ?? 1;
      const skip = (page - 1) * perPage;
      const matched: GitLabPipeline[] = [];
      let remotePage = 1;
      let hasMore = true;

      // MR pipelines include earlier revisions. Scan one current-head match past
      // the requested page so normalized pagination never reports stale checks.
      while (hasMore && matched.length <= skip + perPage) {
        const { data, headers } = await rawFetch<GitLabPipeline[]>(this.client, {
          url: `${base}/pipelines`,
          query: { page: remotePage, per_page: 100 },
        });
        const batch = data ?? [];
        if (batch.length === 0) {
          hasMore = false;
          continue;
        }
        matched.push(...batch.filter((raw) => raw.sha === headSha || raw.id === headPipelineId));
        const nextPage = headers.get("x-next-page");
        if (nextPage === null || nextPage === "") {
          hasMore = false;
        } else {
          hasMore = true;
          remotePage = parseInt(nextPage, 10);
        }
      }

      const listed = matched.slice(skip, skip + perPage);
      const items = await this.#readPipelineChecks(listed);
      const hasNextPage = matched.length > skip + perPage;
      return {
        items,
        hasNextPage,
        nextPage: hasNextPage ? page + 1 : undefined,
      };
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  /** `forges` has no name filter for pipelines, so a `workflow` query asks GitLab directly. */
  protected override async listCiRuns(
    repo: RepoRef,
    options?: Positioned<ListCiRunsOptions>,
  ): Promise<ContinuedPage<CiRun> | NumberedPage<CiRun>> {
    if (!options?.workflow) return super.listCiRuns(repo, options);
    try {
      const projectId = await this.resolveProjectId(repo.owner, repo.repo);
      const { data, headers } = await rawFetch<GitLabPipeline[]>(this.client, {
        url: `/projects/${projectId}/pipelines`,
        query: {
          name: options.workflow,
          ...(options.branch ? { ref: options.branch } : {}),
          page: options.page ?? 1,
          per_page: options.perPage ?? 30,
        },
      });
      const pipelines = data ?? [];
      if (pipelines.some((raw) => raw.name !== options.workflow)) {
        throw new ForgesError(
          "This GitLab ignored the pipeline name filter and listed other pipelines",
          { status: 501, platform: "gitlab" },
        );
      }
      return {
        ...this.parsePagination(pipelines, headers),
        items: pipelines.map((raw) => this.mapCiRun(raw)),
      };
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  /** Pipelines filter on an exact SHA, so a branch or tag is resolved to its commit first. */
  protected override async listCommitChecks(
    { owner, repo }: RepoRef,
    { ref, ...options }: WithPage<ListCommitChecksOptions> & { ref: string },
  ): Promise<NumberedPage<PullRequestCheck>> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const commit = await this.client<GitLabCommit>(
        `/projects/${projectId}/repository/commits/${encodeRefPathSegment(ref, "Ref")}`,
      );
      const { data, headers } = await rawFetch<GitLabPipeline[]>(this.client, {
        url: `/projects/${projectId}/pipelines`,
        query: { sha: commit.id, page: options?.page ?? 1, per_page: options?.perPage ?? 30 },
      });
      const pipelines = data ?? [];
      const items = await this.#readPipelineChecks(pipelines);
      return { ...this.parsePagination(pipelines, headers), items };
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  /** The head sha and the pipeline GitLab evaluates for it, from one read so they agree. */
  async #readMergeRequestHead(
    projectId: number,
    number: IssueRef["number"],
  ): Promise<{ headSha: string; headPipelineId: number | undefined }> {
    const response = await this.client<GitLabGraphQLResponse<GitLabMergeRequestHeadData>>(
      gitlabGraphqlUrl(this.apiBaseURL),
      {
        method: "POST",
        body: {
          query: MERGE_REQUEST_HEAD_QUERY,
          variables: { projects: [`gid://gitlab/Project/${projectId}`], iid: String(number) },
        },
        retry: 2,
      },
    );
    const error = response.errors?.[0];
    if (error) throw new ForgesError(error.message, { platform: "gitlab" });
    const mergeRequest = response.data?.projects?.nodes[0]?.mergeRequest;
    if (!mergeRequest)
      throw new NotFoundError(`Merge request not found: !${number}`, { platform: "gitlab" });
    const pipelineGid = mergeRequest.headPipeline?.id;
    return {
      headSha: mergeRequest.diffHeadSha ?? "",
      headPipelineId:
        pipelineGid === undefined
          ? undefined
          : Number(pipelineGid.slice(pipelineGid.lastIndexOf("/") + 1)),
    };
  }

  /** GitLab returns every approver, not necessarily the caller last. */
  protected override async createPullRequestReview(
    { owner, repo, number }: IssueRef,
    _input: CreatePullRequestReviewInput,
  ): Promise<PullRequestReview> {
    try {
      const [projectId, viewer] = await Promise.all([
        this.resolveProjectId(owner, repo),
        this.client<GitLabReviewUser>("/user"),
      ]);
      const approvals = await this.client<GitLabMergeRequestApprovals>(
        `/projects/${projectId}/merge_requests/${encodePathSegment(number, "Number")}/approve`,
        { method: "POST" },
      );
      const approval = approvals.approved_by?.find(({ user }) => user.id === viewer.id);
      if (!approval) {
        throw new ForgesError(
          "Check the merge request before retrying: GitLab did not list your approval",
          {
            platform: "gitlab",
          },
        );
      }
      return this.mapPullRequestReview(approval.user, {
        state: "approved",
        submittedAt: approval.approved_at ?? "",
      });
    } catch (error) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override getPullRequestReview(
    _pull: IssueRef,
    _request: { reviewId: string },
  ): Promise<PullRequestReview> {
    return Promise.reject(
      new ForgesError("GitLab exposes reviewer stances, not individual review bodies", {
        status: 501,
        platform: "gitlab",
      }),
    );
  }

  /**
   * GitLab keeps no review objects: an approval is a row on the approvals endpoint, a
   * reviewer's stance a state on the reviewers endpoint, and the two merge per user, approvals
   * first. Neither endpoint paginates, so the page is cut here.
   */
  protected override async listPullRequestReviews(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListPullRequestReviewsOptions>,
  ): Promise<NumberedPage<PullRequestReview>> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const base = `/projects/${projectId}/merge_requests/${encodePathSegment(number, "Number")}`;
      const [approvals, reviewers] = await Promise.all([
        this.client<GitLabMergeRequestApprovals>(`${base}/approvals`),
        this.client<GitLabMergeRequestReviewer[]>(`${base}/reviewers`),
      ]);
      const reviews: PullRequestReview[] = [];
      const approved = new Set<number>();
      for (const approval of approvals.approved_by ?? []) {
        approved.add(approval.user.id);
        reviews.push(
          this.mapPullRequestReview(approval.user, {
            state: "approved",
            submittedAt: approval.approved_at ?? "",
          }),
        );
      }
      for (const reviewer of reviewers ?? []) {
        if (approved.has(reviewer.user.id) || reviewer.state == null) continue;
        const state = normalizeReviewState(reviewer.state);
        if (state === null) continue;
        reviews.push(this.mapPullRequestReview(reviewer.user, { state, submittedAt: "" }));
      }

      const page = options?.page ?? 1;
      const perPage = options?.perPage ?? 30;
      const start = (page - 1) * perPage;
      const items = reviews.slice(start, start + perPage);
      const hasNextPage = start + items.length < reviews.length;
      return {
        items,
        totalCount: reviews.length,
        hasNextPage,
        nextPage: hasNextPage ? page + 1 : undefined,
      };
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  private mapPullRequestReview(
    user: GitLabReviewUser,
    { state, submittedAt }: Readonly<{ state: PullRequestReviewState; submittedAt: string }>,
  ): PullRequestReview {
    return {
      id: String(user.id),
      state,
      body: "",
      author: { login: user.username },
      revision: "",
      submittedAt,
      url: "",
    };
  }

  // --- Releases ---

  protected override mapRelease(raw: GitLabRelease): Release {
    return {
      id: raw.tag_name,
      tag: raw.tag_name,
      name: raw.name ?? "",
      body: raw.description ?? "",
      draft: false,
      prerelease: false,
      author: { login: raw.author?.username ?? "" },
      createdAt: raw.created_at,
      publishedAt: raw.released_at ?? "",
      url: raw._links?.self ?? "",
    };
  }

  /** A draft or pre-release asked of GitLab would silently publish, so it is refused instead. */
  /** GitLab has no drafts or pre-releases, so only the name and notes go out. */
  protected override createRelease(ref: RepoRef, input: CreateReleaseInput): Promise<Release> {
    this.assertReleaseFlags(input);
    return super.createRelease(ref, {
      tag: input.tag,
      ref: input.ref,
      name: input.name,
      body: input.body,
    });
  }

  /** Clearing a flag GitLab never had leaves nothing to send, so that update is a read. */
  protected override updateRelease(
    ref: RepoRef,
    { tag, ...input }: UpdateReleaseInput & { tag: string },
  ): Promise<Release> {
    this.assertReleaseFlags(input);
    if (input.name === undefined && input.body === undefined) {
      return this.getRelease(ref, { tag });
    }
    return super.updateRelease(ref, { tag, name: input.name, body: input.body });
  }

  private assertReleaseFlags(input: { draft?: boolean; prerelease?: boolean }): void {
    if (input.draft === true) {
      throw new ForgesError("GitLab releases have no draft state", {
        status: 501,
        platform: "gitlab",
      });
    }
    if (input.prerelease === true) {
      throw new ForgesError("GitLab releases have no pre-release flag", {
        status: 501,
        platform: "gitlab",
      });
    }
  }

  protected override async searchPullRequests(
    { owner, repo }: RepoRef,
    { query: search, ...options }: WithPage<ListOptions> & { query: string },
  ): Promise<NumberedSearchPage<PullRequestSearchItem>> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const query: Record<string, string | number> = {
        search,
        page: options?.page ?? 1,
        per_page: options?.perPage ?? 30,
      };

      const stateFilter = this.mapStateFilter(options?.state);
      if (stateFilter) query.state = stateFilter;

      const response = await rawFetch<GitLabMergeRequest[]>(this.client, {
        url: `/projects/${projectId}/merge_requests`,
        query,
      });
      return {
        ...this.parsePagination(
          (response.data ?? []).map((raw) => this.mapPullRequestSearchItem(raw)),
          response.headers,
        ),
        incomplete: false,
      };
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async searchPullRequestsGlobal(
    searchQuery: string,
    options?: WithPage<GlobalPullRequestSearchOptions>,
  ): Promise<Numbered<GlobalPullRequestSearchResult>> {
    return this.searchAcrossProjects<GitLabMergeRequest, PullRequestSearchItem>(searchQuery, {
      route: "merge_requests",
      options,
      map: (raw) => this.mapPullRequestSearchItem(raw),
    });
  }

  protected override async searchIssuesGlobal(
    searchQuery: string,
    options?: WithPage<GlobalIssueSearchOptions>,
  ): Promise<Numbered<GlobalIssueSearchResult>> {
    return this.searchAcrossProjects<GitLabIssue, Issue>(searchQuery, {
      route: "issues",
      options,
      map: (raw) => this.mapIssue(raw),
    });
  }

  /** Without `scope=all`, GitLab's `/merge_requests` and `/issues` list only the caller's own. */
  private async searchAcrossProjects<
    TRaw extends { references?: { full?: string | null } | null },
    T extends Issue,
  >(
    searchQuery: string,
    {
      route,
      options,
      map,
    }: Readonly<{
      route: "merge_requests" | "issues";
      options: WithPage<GlobalIssueSearchOptions> | undefined;
      map: (raw: TRaw) => T;
    }>,
  ): Promise<NumberedSearchPage<T & { repository: string }> & { resultLimit: null }> {
    const noun = route === "issues" ? "Issue" : "Pull-request";
    const plural = route === "issues" ? "issues" : "merge requests";
    try {
      const page = options?.page ?? 1;
      const perPage = options?.perPage ?? 30;
      if (
        !Number.isSafeInteger(page) ||
        page < 1 ||
        !Number.isSafeInteger(perPage) ||
        perPage < 1 ||
        perPage > 100
      ) {
        throw new ForgesError(`${noun} search requires a positive page and perPage from 1 to 100`, {
          status: 400,
          platform: "gitlab",
        });
      }
      const sort = options?.sort ?? "created";
      if (sort !== "created" && sort !== "updated") {
        throw new ForgesError(`GitLab can't order ${plural} by comments`, {
          status: 501,
          platform: "gitlab",
        });
      }
      const order = options?.order ?? "desc";
      if (order !== "asc" && order !== "desc") {
        throw new ForgesError(`${noun} search order must be asc or desc`, {
          status: 400,
          platform: "gitlab",
        });
      }
      const query: Record<string, string> = {
        order_by: `${sort}_at`,
        sort: order,
        page: String(page),
        per_page: String(perPage),
      };
      const filters = route === "issues" ? options : undefined;
      const state = route === "merge_requests" ? "all" : this.mapStateFilter(filters?.state);
      if (state) query.state = state;
      if (searchQuery.trim() !== "") query.search = searchQuery.trim();
      if (options?.author !== undefined) query.author_username = options.author;
      if (filters?.labels?.length) query.labels = filters.labels.join(",");
      let path = `/${route}`;
      if (options?.owner !== undefined && options.repo !== undefined) {
        path = `/projects/${encodeProjectPath(options.owner, options.repo)}/${route}`;
      } else if (options?.owner !== undefined) {
        path = `/groups/${encodeNamespacePath(options.owner)}/${route}`;
      } else {
        query.scope = "all";
      }
      const { data, headers } = await rawFetch<TRaw[]>(this.client, {
        url: path,
        query,
        retryStatusCodes: SEARCH_RETRY_STATUS_CODES,
      });
      const rawItems = data ?? [];
      const reference = route === "issues" ? /#\d+$/u : /!\d+$/u;
      const items: Array<T & { repository: string }> = [];
      for (const raw of rawItems) {
        const repository = raw.references?.full?.replace(reference, "");
        if (!repository || repository === raw.references?.full) continue;
        items.push({ ...map(raw), repository });
      }
      return {
        ...this.parsePagination(items, headers),
        incomplete: items.length !== rawItems.length,
        resultLimit: null,
      };
    } catch (error: unknown) {
      const normalized = normalizeError(error, "gitlab");
      if (normalized.status === 408) {
        throw new ForgesError(
          "GitLab timed out on this search. Narrow it with an owner or an author",
          { status: 408, platform: "gitlab", originalError: normalized.originalError },
        );
      }
      if (normalized.status === 404 && options?.owner !== undefined && options.repo === undefined) {
        throw new NotFoundError(
          `No GitLab group ${options.owner}. For one user's ${plural}, pass author instead`,
          { platform: "gitlab", originalError: normalized.originalError },
        );
      }
      throw normalized;
    }
  }

  protected override async getPullRequest({
    owner,
    repo,
    number: iid,
  }: IssueRef): Promise<PullRequest> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const mr = await this.client<GitLabMergeRequest>(
        `/projects/${projectId}/merge_requests/${encodePathSegment(iid, "Number")}`,
      );
      return this.mapPullRequest(mr);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async listClosingIssues({
    owner,
    repo,
    number: iid,
  }: IssueRef): Promise<ClosingIssue[]> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const issues: ClosingIssue[] = [];
      let page = 1;
      for (;;) {
        const { data, headers } = await rawFetch<Array<Partial<GitLabIssue>>>(this.client, {
          url: `/projects/${projectId}/merge_requests/${encodePathSegment(iid, "Number")}/closes_issues`,
          query: { page, per_page: 100 },
        });
        for (const raw of data ?? []) {
          // An external tracker such as Jira answers with its own keys and no iid.
          if (typeof raw.iid !== "number") continue;
          issues.push({
            number: raw.iid,
            title: raw.title ?? "",
            state: this.mapGitLabState(raw.state ?? ""),
            url: raw.web_url ?? "",
          });
        }
        const next = headers.get("x-next-page");
        const nextPage = next ? parseInt(next, 10) : NaN;
        if (!Number.isInteger(nextPage) || nextPage <= page) break;
        page = nextPage;
      }
      return issues;
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async createPullRequest(
    { owner, repo }: RepoRef,
    input: CreatePullRequestInput,
  ): Promise<PullRequest> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const body: Record<string, unknown> = {
        title: input.title,
        description: input.body,
        source_branch: input.sourceBranch,
        target_branch: input.targetBranch,
      };

      if (input.draft !== undefined) {
        body.draft = input.draft;
      }
      Object.assign(body, await this.resolveAssigneeFields(input.assignees));

      const mr = await this.client<GitLabMergeRequest>(`/projects/${projectId}/merge_requests`, {
        method: "POST",
        body,
      });
      return this.mapPullRequest(mr);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  /**
   * One PUT carries the whole update. Labels have add and remove fields of their
   * own, assignees only the full `assignee_ids`, so an assignee change reads the
   * merge request first and keeps whoever the update does not remove. An empty
   * list goes out as `assignee_id: 0`, GitLab's way to unassign everyone.
   */
  protected override async updatePullRequest(
    { owner, repo, number: iid }: IssueRef,
    input: UpdatePullRequestInput,
  ): Promise<PullRequest> {
    assertNoCommaLabels(input);
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const path = `/projects/${projectId}/merge_requests/${encodePathSegment(iid, "Number")}`;
      const body = await this.updateBody(path, input);
      const mr = await this.client<GitLabMergeRequest>(path, { method: "PUT", body });
      return this.mapPullRequest(mr);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  /**
   * GitLab squashes by a flag and takes the commit message whole, title first.
   * Whether it rebases or makes a merge commit is the project's merge method,
   * so a request for `rebase` is refused before anything is sent.
   */
  protected override async mergePullRequest(
    { owner, repo, number: iid }: IssueRef,
    input: MergePullRequestInput,
  ): Promise<PullRequest> {
    if (input.method === "rebase") {
      throw new ForgesError(
        "GitLab merges by the project's merge method; rebase cannot be chosen per merge request",
        { status: 501, platform: "gitlab" },
      );
    }
    if (input.message !== undefined && input.title === undefined) {
      throw new ForgesError(
        "GitLab takes the commit message whole; pass a title with the message",
        { status: 400, platform: "gitlab" },
      );
    }
    const commitMessage =
      input.title === undefined
        ? undefined
        : input.message
          ? `${input.title}\n\n${input.message}`
          : input.title;
    const squash = input.method === undefined ? undefined : input.method === "squash";
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const mr = await this.client<GitLabMergeRequest>(
        `/projects/${projectId}/merge_requests/${encodePathSegment(iid, "Number")}/merge`,
        {
          method: "PUT",
          body: {
            squash,
            sha: input.headSha,
            merge_commit_message: squash === true ? undefined : commitMessage,
            squash_commit_message: squash === false ? undefined : commitMessage,
          },
        },
      );
      return this.mapPullRequest(mr);
    } catch (error: unknown) {
      throw normalizeMergeError(error, {
        platform: "gitlab",
        pinnedHead: input.headSha !== undefined,
      });
    }
  }

  /** The same single PUT as a merge request update, on the issue route. */
  protected override async updateIssue(
    { owner, repo, number: iid }: IssueRef,
    input: UpdateIssueInput,
  ): Promise<Issue> {
    assertNoCommaLabels(input);
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const path = `/projects/${projectId}/issues/${encodePathSegment(iid, "Number")}`;
      const body = await this.updateBody(path, input);
      const issue = await this.client<GitLabIssue>(path, { method: "PUT", body });
      return this.mapIssue(issue);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  /** The PUT body for an issue or merge request at `path`. */
  private async updateBody(
    path: string,
    input: UpdateIssueInput,
  ): Promise<Record<string, unknown>> {
    const body: Record<string, unknown> = {};
    if (input.title !== undefined) body.title = input.title;
    if (input.body !== undefined) body.description = input.body;
    if (input.state !== undefined) {
      body.state_event = input.state === "closed" ? "close" : "reopen";
    }
    if (input.addLabels?.length) body.add_labels = input.addLabels.join(",");
    if (input.removeLabels?.length) body.remove_labels = input.removeLabels.join(",");

    if (changesAssignees(input)) {
      const current = (await this.client<{ assignees?: GitLabAssignee[] }>(path)).assignees ?? [];
      // An assignee without an id would drop out of the list, so it is looked up instead.
      const known = new Map(
        current.flatMap(({ id, username }) =>
          typeof id === "number" ? [[username.toLowerCase(), id] as const] : [],
        ),
      );
      const next = nextAssignees(
        current.map(({ username }) => username),
        input,
      );
      const added = next.filter((username) => !known.has(username.toLowerCase()));
      const addedIds = await this.resolveUserIds(added);
      added.forEach((username, index) => {
        const id = addedIds[index];
        if (id !== undefined) known.set(username.toLowerCase(), id);
      });
      const ids = next.flatMap((username) => known.get(username.toLowerCase()) ?? []);
      Object.assign(body, ids.length === 0 ? { assignee_id: 0 } : this.assigneeFields(ids));
    }
    return body;
  }

  // --- Comments ---

  protected override async listIssueComments(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListCommentOptions>,
  ): Promise<NumberedPage<Comment>> {
    return this.listNotes({ owner, repo, number, resource: "issues" }, options);
  }

  protected override async listPullRequestComments(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListCommentOptions>,
  ): Promise<NumberedPage<Comment>> {
    return this.listNotes({ owner, repo, number, resource: "merge_requests" }, options);
  }

  /**
   * GitLab lists notes newest first by default while GitHub and Gitea list
   * discussion comments oldest first, so the ascending sort is pinned in the
   * query. Two note kinds are dropped: system notes record label and state
   * churn rather than discussion, and DiffNotes, along with their pre-position
   * LegacyDiffNote predecessors, are inline code-review comments that belong
   * to the thread surface, which GitHub's issue-comments endpoint never mixes
   * in either. Replies inside a diff discussion carry the root's type, so the
   * type check drops the whole discussion. A short page whose hasNextPage is
   * true therefore just means keep paging. That filtering is also why
   * totalCount is withheld: x-total counts the dropped notes too, so it does
   * not describe the returned items.
   */
  private async listNotes(
    { owner, repo, resource, number }: Noteable,
    options?: WithPage<ListCommentOptions>,
  ): Promise<NumberedPage<Comment>> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const response = await rawFetch<GitLabNote[]>(this.client, {
        url: `/projects/${projectId}/${resource}/${encodePathSegment(number, "Number")}/notes`,
        query: {
          page: options?.page ?? 1,
          per_page: options?.perPage ?? 30,
          order_by: "created_at",
          sort: "asc",
        },
      });

      const notes = (response.data ?? []).filter((note) => this.isDiscussionNote(note));
      const page = this.parsePagination(
        notes.map((raw) => this.mapComment(raw)),
        response.headers,
      );
      return { ...page, totalCount: undefined };
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async getIssueComment(
    { owner, repo, number }: IssueRef,
    { commentId }: { commentId: string },
  ): Promise<Comment> {
    return this.getNote({ owner, repo, number, resource: "issues" }, commentId);
  }

  protected override async getPullRequestComment(
    { owner, repo, number }: IssueRef,
    { commentId }: { commentId: string },
  ): Promise<Comment> {
    return this.getNote({ owner, repo, number, resource: "merge_requests" }, commentId);
  }

  protected override async createIssueComment(
    { owner, repo, number }: IssueRef,
    input: CreateCommentInput,
  ): Promise<Comment> {
    return this.createNote({ owner, repo, number, resource: "issues" }, input);
  }

  protected override async createPullRequestComment(
    { owner, repo, number }: IssueRef,
    input: CreateCommentInput,
  ): Promise<Comment> {
    return this.createNote({ owner, repo, number, resource: "merge_requests" }, input);
  }

  protected override async listIssueReactions(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListReactionOptions>,
  ): Promise<NumberedPage<Reaction>> {
    return this.listAwardEmoji({ owner, repo, number, resource: "issues" }, options);
  }

  protected override async listPullRequestReactions(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListReactionOptions>,
  ): Promise<NumberedPage<Reaction>> {
    return this.listAwardEmoji({ owner, repo, number, resource: "merge_requests" }, options);
  }

  /** Oldest first, and a note's route already sits under its issue or merge request. */
  private async listAwardEmoji(
    { owner, repo, resource, number }: Noteable,
    options?: WithPage<ListReactionOptions>,
  ): Promise<NumberedPage<Reaction>> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const noteable = `/projects/${projectId}/${resource}/${encodePathSegment(number, "Number")}`;
      const { data, headers } = await rawFetch<GitLabAwardEmoji[]>(this.client, {
        url:
          options?.commentId === undefined
            ? `${noteable}/award_emoji`
            : `${noteable}/notes/${encodePathSegment(options.commentId, "Comment id")}/award_emoji`,
        query: { page: options?.page ?? 1, per_page: options?.perPage ?? 30 },
      });
      const reactions = (data ?? []).map((raw) => ({
        content: GITHUB_REACTIONS.get(raw.name) ?? raw.name,
        user: { login: raw.user?.username ?? "" },
        createdAt: raw.created_at,
      }));
      return this.parsePagination(reactions, headers);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  private async createNote(
    { owner, repo, resource, number }: Noteable,
    input: CreateCommentInput,
  ): Promise<Comment> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const note = await this.client<GitLabNote>(
        `/projects/${projectId}/${resource}/${encodePathSegment(number, "Number")}/notes`,
        { method: "POST", body: { body: input.body } },
      );
      return this.mapComment(note);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  /** System notes and diff notes are not discussion, so both list and get drop them. */
  private isDiscussionNote(note: GitLabNote): boolean {
    return !note.system && note.type !== "DiffNote" && note.type !== "LegacyDiffNote";
  }

  /**
   * GitLab scopes a note to its issue or merge request, so unlike GitHub and
   * Gitea the number is part of the request here. Every note kind shares that
   * id space, so a note the list would drop answers 404 instead of passing as
   * a discussion comment.
   */
  private async getNote(noteable: Noteable, commentId: string): Promise<Comment> {
    return this.mapComment(await this.#fetchNote(noteable, commentId));
  }

  /**
   * A note of a review discussion is a thread comment, and the discussion cache
   * only drops on the thread route, so the conversation write refuses it.
   */
  protected override async readCommentToWrite(
    home: Readonly<IssueRef & { kind: "issue" | "pull_request" }>,
    { commentId }: { commentId: string },
  ): Promise<Comment> {
    const resource = home.kind === "issue" ? "issues" : "merge_requests";
    const note = await this.#fetchNote({ ...home, resource }, commentId);
    if (note.resolvable === true) {
      throw new ForgesError(
        `Comment ${commentId} sits in a review thread: edit or delete it through threads`,
        { status: 400, platform: "gitlab" },
      );
    }
    return this.mapComment(note);
  }

  async #fetchNote(
    { owner, repo, resource, number }: Noteable,
    commentId: string,
  ): Promise<GitLabNote> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const note = await this.client<GitLabNote>(
        `/projects/${projectId}/${resource}/${encodePathSegment(number, "Number")}/notes/${encodePathSegment(commentId, "Comment id")}`,
      );
      if (!this.isDiscussionNote(note)) {
        throw new NotFoundError(`Comment not found: ${commentId}`, { platform: "gitlab" });
      }
      return note;
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  // --- Users ---

  // --- Threads ---

  protected override async listThreads(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListThreadOptions>,
  ): Promise<NumberedPage<Thread>> {
    try {
      const projectId = await this.resolveProjectId(owner, repo);
      const perPage = options?.perPage ?? 30;
      const page = options?.page ?? 1;
      const skip = (page - 1) * perPage;
      const matched: Thread[] = [];
      let remotePage = 1;
      let hasMore = true;

      // Scan one match past the page: with a state filter, a full page says
      // nothing about whether any later thread still matches.
      while (hasMore && matched.length <= skip + perPage) {
        const response = await rawFetch<GitLabDiscussion[]>(this.client, {
          url: `/projects/${projectId}/merge_requests/${encodePathSegment(number, "Number")}/discussions`,
          query: {
            page: remotePage,
            per_page: 50,
          },
        });
        const batch = response.data ?? [];
        if (batch.length === 0) {
          hasMore = false;
          continue;
        }
        matched.push(
          ...this.filterThreadsByState(
            batch
              .filter((discussion) => discussion.notes.some((note) => note.resolvable))
              .map((discussion) => this.mapThread(discussion)),
            options?.state,
          ),
        );
        const nextPage = response.headers.get("x-next-page");
        hasMore = nextPage !== null && nextPage !== "";
        remotePage += 1;
      }

      const items = matched.slice(skip, skip + perPage);
      const hasNextPage = matched.length > skip + perPage;
      return {
        items,
        hasNextPage,
        nextPage: hasNextPage ? page + 1 : undefined,
      };
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async getThread(
    { owner, repo, number }: IssueRef,
    { threadId }: { threadId: string },
  ): Promise<Thread> {
    try {
      const discussion = await this.fetchDiscussion({ owner, repo, number, threadId });
      return this.mapThread(discussion);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async replyToThread(
    { owner, repo, number }: IssueRef,
    { threadId, ...input }: ReplyThreadInput & { threadId: string },
  ): Promise<ThreadComment> {
    try {
      const url = await this.discussionUrl({ owner, repo, number, threadId });
      const note = await this.client<GitLabDiscussionNote>(`${url}/notes`, {
        method: "POST",
        body: { body: input.body },
      });
      await this.dropCachedDiscussion(url);
      return discussionThreadComment(note);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  /** The discussion route scopes the note, so a note from another thread answers 404 here too. */
  protected override async updateThreadComment(
    { owner, repo, number }: IssueRef,
    { threadId, commentId, body }: UpdateCommentInput & { threadId: string; commentId: string },
  ): Promise<ThreadComment> {
    try {
      const url = await this.discussionUrl({ owner, repo, number, threadId });
      const note = await this.client<GitLabDiscussionNote>(
        `${url}/notes/${encodePathSegment(commentId, "Comment id")}`,
        { method: "PUT", body: { body } },
      );
      await this.dropCachedDiscussion(url);
      return discussionThreadComment(note);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async deleteThreadComment(
    { owner, repo, number }: IssueRef,
    { threadId, commentId }: { threadId: string; commentId: string },
  ): Promise<void> {
    try {
      const url = await this.discussionUrl({ owner, repo, number, threadId });
      await this.client(`${url}/notes/${encodePathSegment(commentId, "Comment id")}`, {
        method: "DELETE",
      });
      await this.dropCachedDiscussion(url);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }

  protected override async resolveThread(
    { owner, repo, number }: IssueRef,
    { threadId }: { threadId: string },
  ): Promise<Thread> {
    return this.setDiscussionResolved({ owner, repo, number, threadId }, true);
  }

  protected override async unresolveThread(
    { owner, repo, number }: IssueRef,
    { threadId }: { threadId: string },
  ): Promise<Thread> {
    return this.setDiscussionResolved({ owner, repo, number, threadId }, false);
  }

  /**
   * Cache eviction must never fail a mutation the platform already accepted:
   * a rejecting storage backend would surface as a failed reply and invite a
   * duplicate retry.
   */
  private async dropCachedDiscussion(url: string): Promise<void> {
    try {
      await invalidateCache(this.client, { url });
    } catch (error) {
      console.warn(`[forges] Could not invalidate cached discussion ${url}: ${String(error)}`);
    }
  }

  private async discussionUrl({ owner, repo, number, threadId }: ReviewThreadRef): Promise<string> {
    const projectId = await this.resolveProjectId(owner, repo);
    return `/projects/${projectId}/merge_requests/${encodePathSegment(number, "Number")}/discussions/${encodePathSegment(threadId, "Thread id")}`;
  }

  private async fetchDiscussion({
    owner,
    repo,
    number,
    threadId,
  }: ReviewThreadRef): Promise<GitLabDiscussion> {
    return cachedFetch<GitLabDiscussion>(this.client, {
      url: await this.discussionUrl({ owner, repo, number, threadId }),
    });
  }

  private async setDiscussionResolved(
    { owner, repo, number, threadId }: ReviewThreadRef,
    resolved: boolean,
  ): Promise<Thread> {
    try {
      const url = await this.discussionUrl({ owner, repo, number, threadId });
      const discussion = await this.client<GitLabDiscussion>(url, {
        method: "PUT",
        body: { resolved },
      });
      await this.dropCachedDiscussion(url);
      return this.mapThread(discussion);
    } catch (error: unknown) {
      throw normalizeError(error, "gitlab");
    }
  }
}
