/**
 * GitHub provider implementation
 * Also serves GitBucket (GitHub API v3 compatible) via custom baseURL
 */

import { Buffer } from "node:buffer";
import type { ForgeProvider as Forge, ReleaseRef } from "forges";
import { github } from "forges/github";

import {
  commitTag,
  ForgeBackedProvider,
  type CommitTag,
  type ForgeOptions,
  type KindedIssue,
  type ReleaseTag,
  type ReviewThreadRef,
  wrongIssueKind,
} from "./forge.ts";
import { issueReferenceSource, type ReferenceSource } from "./forge-model.ts";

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
  BranchRequirements,
  ProviderConfig,
  RepoRef,
  Repository,
  RepositoryMergeSettings,
  RepositoryContents,
  RepositoryContentsOptions,
  RepositoryTreeEntry,
  CodeSearchItem,
  CodeSearchOptions,
  CiJob,
  CiJobLog,
  CiJobLogOptions,
  CiJobRerun,
  RerunCiJobOptions,
  CiRun,
  Commit,
  CommitComparison,
  CommitComparisonStatus,
  CommitPatch,
  CommitPatchFile,
  CommitPatchOptions,
  CommitSummary,
  CommitSearchOptions,
  CommitSearchResult,
  CompareCommitsOptions,
  ContributionTemplateKind,
  ContributionTemplateSummary,
  AddSubIssueInput,
  Issue,
  IssueDependency,
  IssueDependencyInput,
  IssueFields,
  IssueFieldValue,
  IssueRef,
  IssueType,
  SubIssue,
  SubIssueInput,
  ListCommentOptions,
  ListIssueDependenciesOptions,
  PullRequest,
  ClosingIssue,
  PullRequestCheck,
  PullRequestReview,
  PullRequestFile,
  PullRequestSearchItem,
  Reaction,
  GlobalPullRequestSearchOptions,
  GlobalPullRequestSearchResult,
  GlobalIssueSearchOptions,
  GlobalIssueSearchResult,
  User,
  Owner,
  ListOptions,
  ListPullRequestChecksOptions,
  ListCiJobsOptions,
  ListCiRunsOptions,
  ListCommitChecksOptions,
  ListPullRequestReviewsOptions,
  ListEventOptions,
  ListReactionOptions,
  ListThreadOptions,
  Comment,
  CreateCommentInput,
  CreateIssueInput,
  CreatePullRequestInput,
  CreatePullRequestReviewInput,
  CreateReleaseInput,
  IssueState,
  ListReleasesOptions,
  Release,
  ReplyThreadInput,
  Thread,
  ThreadComment,
  ThreadEvent,
  UpdateCommentInput,
  UpdateIssueInput,
  UpdatePullRequestInput,
  MergePullRequestInput,
  DismissPullRequestReviewInput,
  Tag,
} from "../types.ts";
import {
  AuthenticationError,
  FetchError,
  ForgesError,
  NotFoundError,
  normalizeError,
  normalizeMergeError,
  normalizeMergedReadError,
  withHint,
} from "../errors.ts";
import { assertProviderConfig } from "../provider-config.ts";
import { rawFetch } from "../http.ts";
import { buildPageResult, paginationFromLink, slicePage } from "../pagination.ts";
import {
  encodeApiResponsePathSegment,
  encodeLabelPathSegment,
  encodePathSegment,
  encodeRefPathSegment,
  encodeRevisionPathSegment,
} from "./base-url.ts";
import { matchIssueType } from "../issue-fields.ts";
import {
  fieldClears,
  fieldWrites,
  issueFieldValues,
  issueTypeName,
  mapIssueFields,
  mapIssueTypes,
  type GitHubIssueField,
  type GitHubIssueFieldValue,
  type GitHubIssueType,
  type GitHubIssueTypeValue,
  type ResolvedIssueField,
} from "./github-issue-fields.ts";
import { readBranchRequirements } from "./github-branch-requirements.ts";
import { mapBooleanRepositoryPermission } from "../repository-access.ts";
import { mergeSettings } from "../repository-merge.ts";
import { repositoryTimes } from "../repository-times.ts";
import { normalizeCiRunState } from "../ci-run.ts";
import { isPullRequestReview, normalizeReviewState } from "../review.ts";
import { normalizeChangedFileStatus } from "../changed-file.ts";
import { buildCommitPatch } from "../commit-patch.ts";
import {
  buildCiJobLog,
  jobStarted,
  mapActionsJob,
  readJobLogText,
  type ActionsJob,
} from "../ci-job-log.ts";
import {
  assertContinuationRef,
  assertFileSize,
  buildRepositoryFile,
  contentsEntryType,
  encodeRepositoryPath,
  fileTooLarge,
  isCommitSha,
  missingTreeDirectory,
  treeEntry,
  unreadableEntry,
} from "../repository-contents.ts";

const MAX_COMMIT_FILE_PAGES = 30;
/** A comparison lists at most this many changed files and says nothing of the rest. */
const COMPARE_FILE_LIMIT = 300;
const MAX_DRAFT_RELEASE_PAGES = 5;
/** GitHub lists at most this many entries of one directory through the contents API. */
const GITHUB_DIRECTORY_ENTRY_LIMIT = 1000;
const GITHUB_SEARCH_RESULT_LIMIT = 1000;
const GITHUB_ISSUE_TEMPLATE_DIRECTORY = ".github/ISSUE_TEMPLATE";
const GITHUB_COMMUNITY_FILE_DIRECTORIES = [".github", "", "docs"] as const;
/** An assignment refused right after the create can pass seconds later, so it gets one retry. */
const ASSIGNMENT_RETRY_DELAY = 1000;

// --- GitHub API response types (snake_case) ---

interface GitHubOwner {
  login: string;
  avatar_url: string;
}

interface GitHubRepositoryParent {
  full_name: string;
  html_url: string;
}

interface GitHubCodeSearchItem {
  path: string;
  html_url: string;
  repository: {
    full_name: string;
  };
}

interface GitHubCodeSearchResponse {
  total_count: number;
  incomplete_results: boolean;
  items: GitHubCodeSearchItem[];
}

interface GitHubContent {
  type: string;
  name: string;
  path: string;
  size?: number;
  content?: string;
  encoding?: string;
}

/** `GET …/git/trees/:sha?recursive=1`, the whole tree in one answer. */
interface GitHubTree {
  tree: { path: string; type: string; mode?: string; size?: number }[];
  truncated: boolean;
}

interface GitHubRepo {
  id: number;
  name: string;
  full_name: string;
  description: string | null;
  private: boolean;
  archived?: boolean;
  disabled?: boolean;
  has_issues?: boolean;
  has_discussions?: boolean;
  visibility?: string;
  default_branch: string;
  html_url: string;
  clone_url: string;
  fork: boolean;
  parent?: GitHubRepositoryParent | null;
  permissions?: {
    admin?: boolean;
    maintain?: boolean;
    push?: boolean;
    triage?: boolean;
    pull?: boolean;
  } | null;
  has_pull_requests?: boolean;
  /** The merge settings come back only with push access, and never on a list page. */
  allow_merge_commit?: boolean | null;
  allow_squash_merge?: boolean | null;
  allow_rebase_merge?: boolean | null;
  squash_merge_commit_title?: string | null;
  squash_merge_commit_message?: string | null;
  delete_branch_on_merge?: boolean | null;
  owner: GitHubOwner;
  created_at?: string | null;
  updated_at?: string | null;
  pushed_at?: string | null;
}

/** Pull requests switched off leave nothing to merge, and GitHub says so without push access. */
function mapGitHubMergeSettings(raw: GitHubRepo): RepositoryMergeSettings | null {
  const open = raw.has_pull_requests !== false;
  return mergeSettings(
    {
      merge: open && raw.allow_merge_commit,
      squash: open && raw.allow_squash_merge,
      rebase: open && raw.allow_rebase_merge,
    },
    {
      defaultMethod: null,
      squashTitle: raw.squash_merge_commit_title ?? null,
      squashMessage: raw.squash_merge_commit_message ?? null,
      deleteBranchOnMerge: raw.delete_branch_on_merge ?? null,
    },
  );
}

/**
 * The profile fields are optional because GitBucket's GitHub-compatible
 * payload omits them.
 */
interface GitHubCiRun {
  id: number;
  name?: string | null;
  event?: string;
  head_branch: string | null;
  head_sha: string;
  status: string;
  conclusion: string | null;
  html_url: string;
}

interface GitHubCiRunsResponse {
  total_count?: number;
  workflow_runs?: GitHubCiRun[];
}

interface GitHubJob extends ActionsJob {
  run_attempt?: number;
}

interface GitHubCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  details_url?: string | null;
  app?: { id?: number; slug?: string | null } | null;
  output?: { title?: string | null; summary?: string | null } | null;
}

/** The annotation fields `reason` reads. */
interface GitHubCheckRunAnnotation {
  annotation_level: string | null;
  message: string | null;
}

interface GitHubCheckRunsResponse {
  total_count: number;
  check_runs: GitHubCheckRun[];
}

interface GitHubCommitStatus {
  id: number;
  context: string;
  state: string;
  target_url: string | null;
}

interface GitHubCombinedStatus {
  total_count: number;
  statuses: GitHubCommitStatus[];
}

interface GitHubPullRequestReview {
  id: number;
  user: { login: string } | null;
  body: string | null;
  state: string;
  html_url: string;
  commit_id: string | null;
  submitted_at?: string | null;
}

interface GitHubUser {
  id: number;
  login: string;
  name: string | null;
  email: string | null;
  avatar_url: string;
  site_admin: boolean;
  bio?: string | null;
  company?: string | null;
  location?: string | null;
  blog?: string | null;
  followers?: number;
  following?: number;
  created_at?: string;
  html_url?: string;
}

interface GitHubLabel {
  name: string;
}

interface GitHubPullRequestSearchMetadata {
  merged_at?: string | null;
}

interface GitHubIssue {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: string;
  labels: GitHubLabel[];
  user: { login: string } | null;
  assignees?: Array<{ login: string }> | null;
  created_at: string;
  updated_at: string;
  html_url: string;
  repository_url?: string;
  pull_request?: GitHubPullRequestSearchMetadata;
  draft?: boolean;
  type?: GitHubIssueTypeValue;
  issue_field_values?: GitHubIssueFieldValue[] | null;
  issue_dependencies_summary?: { blocked_by: number; total_blocked_by: number } | null;
}

interface GitHubIssueSearchResponse {
  total_count?: number;
  items: GitHubIssue[];
  incomplete_results: boolean;
}

interface GitHubPullRequest extends GitHubIssue {
  node_id?: string;
  head: { ref: string; sha?: string | null; repo?: { full_name: string } | null };
  base: { ref: string; repo?: { full_name: string } | null };
  maintainer_can_modify?: boolean;
  requested_reviewers?: Array<{ login: string }> | null;
  requested_teams?: Array<{ slug: string; name: string }> | null;
  merged?: boolean;
  merged_at?: string | null;
  merged_by?: { login: string } | null;
  draft: boolean;
  merge_commit_sha?: string | null;
  mergeable?: boolean | null;
  mergeable_state?: string | null;
}

interface GitHubPullRequestFile {
  filename: string;
  status: string;
  additions?: number;
  deletions?: number;
  previous_filename?: string;
  patch?: string;
}

interface GitHubCommitIdentity {
  name: string;
  email: string;
  date: string;
}

interface GitHubCommit {
  sha: string;
  commit: {
    message: string;
    author: GitHubCommitIdentity;
    committer: GitHubCommitIdentity;
  };
  html_url: string;
  parents: Array<{ sha: string }>;
  files?: GitHubPullRequestFile[];
}

interface GitHubComparison {
  status: string;
  ahead_by: number;
  behind_by: number;
  total_commits: number;
  merge_base_commit: { sha: string } | null;
  commits: GitHubCommit[];
  files?: GitHubPullRequestFile[];
}

interface GitHubCommitSearchResponse {
  total_count: number;
  incomplete_results: boolean;
  items: Array<GitHubCommit & { repository: { full_name: string } }>;
}

interface GitHubComment {
  id: number;
  body: string | null;
  user: { login: string } | null;
  html_url: string;
  issue_url?: string | null;
  created_at: string;
  updated_at: string;
}

interface GitHubReaction {
  /** Null once the account that reacted is gone. */
  user: { login: string } | null;
  content: string;
  created_at: string;
}

interface GitHubRelease {
  id: number;
  tag_name: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  author: { login: string } | null;
  created_at: string;
  published_at: string | null;
  html_url: string;
}

interface GitHubRawTypes extends ProviderRawTypes {
  owner: GitHubOwner;
  repository: GitHubRepo;
  issue: GitHubIssue;
  pullRequest: GitHubPullRequest;
  user: GitHubUser;
  thread: GitHubGraphQLReviewThread;
  comment: GitHubComment;
}

interface GitHubReviewComment {
  id: number;
  body: string;
  user: { login: string } | null;
  html_url: string;
  created_at: string;
}

interface GitHubGraphQLPageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface GitHubGraphQLReviewComment {
  databaseId: number | null;
  fullDatabaseId: string | number | null;
  body: string;
  url: string;
  createdAt: string;
  author: { login: string } | null;
}

interface GitHubGraphQLCommentConnection {
  pageInfo: GitHubGraphQLPageInfo;
  nodes: Array<GitHubGraphQLReviewComment | null> | null;
}

interface GitHubGraphQLThreadScope {
  number: number;
  repository: { name: string; owner: { login: string } } | null;
}

interface GitHubGraphQLReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  startLine: number | null;
  pullRequest: GitHubGraphQLThreadScope | null;
  comments: GitHubGraphQLCommentConnection;
}

interface GitHubGraphQLError {
  message: string;
  type?: string;
}

interface GitHubGraphQLResponse<T> {
  data?: T | null;
  errors?: GitHubGraphQLError[];
}

interface GitHubGraphQLThreadListData {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: GitHubGraphQLPageInfo;
        nodes: Array<GitHubGraphQLReviewThread | null> | null;
      };
    } | null;
  } | null;
}

interface GitHubGraphQLThreadNodeData {
  node: GitHubGraphQLReviewThread | null;
}

interface GitHubGraphQLThreadScopeData {
  node: { pullRequest: GitHubGraphQLThreadScope | null } | null;
}

interface GitHubGraphQLClosingIssue {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  url: string;
}

interface GitHubGraphQLClosingIssuesData {
  repository: {
    pullRequest: {
      closingIssuesReferences: {
        pageInfo: GitHubGraphQLPageInfo;
        nodes: Array<GitHubGraphQLClosingIssue | null> | null;
      };
    } | null;
  } | null;
}

interface GitHubGraphQLThreadMutationData {
  resolveReviewThread?: { thread: GitHubGraphQLReviewThread | null };
  unresolveReviewThread?: { thread: GitHubGraphQLReviewThread | null };
}

const THREAD_SCOPE_FIELDS = `
  pullRequest {
    number
    repository { name owner { login } }
  }
`;

const THREAD_FIELDS = `
  id
  isResolved
  isOutdated
  path
  line
  startLine
  ${THREAD_SCOPE_FIELDS}
  comments(first: 100, after: $commentsAfter) {
    pageInfo { hasNextPage endCursor }
    nodes { databaseId fullDatabaseId body url createdAt author { login } }
  }
`;

const LIST_THREADS_QUERY = `
  query($owner: String!, $name: String!, $number: Int!, $first: Int!, $after: String, $commentsAfter: String) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        reviewThreads(first: $first, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { ${THREAD_FIELDS} }
        }
      }
    }
  }
`;

const GET_THREAD_QUERY = `
  query($id: ID!, $commentsAfter: String) {
    node(id: $id) {
      ... on PullRequestReviewThread { ${THREAD_FIELDS} }
    }
  }
`;

const THREAD_SCOPE_QUERY = `
  query($id: ID!) {
    node(id: $id) {
      ... on PullRequestReviewThread { ${THREAD_SCOPE_FIELDS} }
    }
  }
`;

const CLOSING_ISSUES_QUERY = `
  query($owner: String!, $name: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        closingIssuesReferences(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { number title state url }
        }
      }
    }
  }
`;

const RESOLVE_THREAD_MUTATION = `
  mutation($id: ID!, $commentsAfter: String) {
    resolveReviewThread(input: {threadId: $id}) {
      thread { ${THREAD_FIELDS} }
    }
  }
`;

const UNRESOLVE_THREAD_MUTATION = `
  mutation($id: ID!, $commentsAfter: String) {
    unresolveReviewThread(input: {threadId: $id}) {
      thread { ${THREAD_FIELDS} }
    }
  }
`;

function githubGraphqlUrl(restBaseURL: string): string {
  const base = restBaseURL.replace(/\/+$/, "");
  if (base.endsWith("/api/v3")) {
    return `${base.slice(0, -"/api/v3".length)}/api/graphql`;
  }
  return "/graphql";
}

/**
 * A review-thread node id is globally unique, so a stale or mismatched id would
 * otherwise read or mutate a thread on a different pull request.
 */
function threadMatchesPullRequest(
  scope: GitHubGraphQLThreadScope | null | undefined,
  { owner, repo, number }: IssueRef,
): boolean {
  const repository = scope?.repository;
  if (!repository) {
    return false;
  }
  return (
    scope.number === number &&
    repository.name.toLowerCase() === repo.toLowerCase() &&
    repository.owner.login.toLowerCase() === owner.toLowerCase()
  );
}

/**
 * GraphQL `Int` cannot hold the newer 64-bit comment ids, so `databaseId` comes
 * back null for them while `fullDatabaseId` (a BigInt, serialized as a string)
 * still carries the value. It stays a string all the way into the REST reply
 * URL, because `Number()` would lose precision on exactly those ids.
 */
function reviewCommentId(comment: GitHubGraphQLReviewComment): string {
  const id = comment.fullDatabaseId ?? comment.databaseId;
  return id === null || id === undefined ? "" : String(id);
}

function reviewThreadComment(data: GitHubReviewComment): ThreadComment {
  return {
    id: String(data.id),
    body: data.body,
    author: { login: data.user?.login ?? "" },
    url: data.html_url,
    createdAt: data.created_at,
  };
}

/** GitHub keys a review comment by repository and id, with no pull request in the route. */
function reviewCommentPath({ owner, repo }: RepoRef, commentId: string): string {
  return `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/comments/${encodePathSegment(commentId, "Comment id")}`;
}

function presentGraphQLNodes<T>(nodes: Array<T | null> | null | undefined): T[] {
  return (nodes ?? []).filter((node): node is T => node !== null);
}

function comparisonStatus(status: string): CommitComparisonStatus | null {
  return status === "identical" ||
    status === "ahead" ||
    status === "behind" ||
    status === "diverged"
    ? status
    : null;
}

const RENAME_UNCHECKED =
  "GitHub search doesn't follow renames, and reading the repository for its current name failed too.";

const BLOCKER_LINKED = "This issue is already linked as a blocker";

function githubSearchQualifierSegment(value: string, field: string): string {
  encodePathSegment(value, field);
  if (/[\s:'"]/u.test(value)) {
    throw new ForgesError(`${field} must not contain spaces, ":" or quotes in a search`, {
      status: 400,
      platform: "github",
    });
  }
  return value;
}

function actionsJobTarget({ owner, repo }: RepoRef, jobId: string) {
  const repository = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`;
  return { repository, route: `${repository}/actions/jobs/${jobId}`, jobId };
}

function issuePath({ owner, repo, number }: IssueRef): string {
  return `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues/${encodePathSegment(number, "Number")}`;
}

/** Older hosts omit metadata, including the blocker count. */
function issueMetadata(raw: GitHubIssue): Pick<Issue, "type" | "fields" | "openBlockers"> {
  const type = issueTypeName(raw.type);
  const fields = issueFieldValues(raw.issue_field_values);
  const openBlockers = raw.issue_dependencies_summary?.blocked_by;
  return {
    ...(type !== undefined && { type }),
    ...(fields !== undefined && { fields }),
    ...(typeof openBlockers === "number" && { openBlockers }),
  };
}

/** Even a merged PR can still name reviewers. */
function reviewRequests({
  requested_reviewers: users,
  requested_teams: teams,
}: GitHubPullRequest): Pick<PullRequest, "requestedReviewers" | "requestedTeams"> {
  return {
    ...(users && { requestedReviewers: users.map(({ login }) => ({ login })) }),
    ...(teams && { requestedTeams: teams.map(({ slug, name }) => ({ slug, name })) }),
  };
}

/** GitHub also sends `false` where there's no fork to edit. */
function pullRequestPushTarget(
  raw: GitHubPullRequest,
): Pick<PullRequest, "headRepository" | "maintainerCanModify"> {
  const { head, base, state, maintainer_can_modify: maintainerCanModify } = raw;
  if (!head.repo) return head.repo === null ? { headRepository: null } : {};
  const headRepository = head.repo.full_name;
  const openFork = state === "open" && base.repo && headRepository !== base.repo.full_name;
  return {
    headRepository,
    ...(openFork && maintainerCanModify !== undefined && { maintainerCanModify }),
  };
}

/** `owner/name` from a `repository_url` such as `https://api.github.com/repos/agntn/web`. */
function repositoryFromApiUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const match = URL.parse(url)?.pathname.match(/\/repos\/([^/]+)\/([^/]+)$/u);
  if (!match) return undefined;
  try {
    return `${decodeURIComponent(match[1]!)}/${decodeURIComponent(match[2]!)}`;
  } catch {
    return undefined;
  }
}

/** A type and the field writes, resolved against the repository before anything is sent. */
interface ResolvedIssueMetadata {
  type: string | undefined;
  writes: Array<{ field_id: number; value: IssueFieldValue }>;
  clears: number[];
}

// --- Provider ---

export class GitHubProvider extends ForgeBackedProvider<GitHubRawTypes> {
  private readonly restBaseURL: string;
  private readonly authenticated: boolean;
  private gitHubHost: boolean | undefined;
  /** The last tree read, kept for its next page: a tree at one commit never changes. */
  #lastTree: { key: string; entries: RepositoryTreeEntry[]; truncated: boolean } | undefined;

  constructor(config: ProviderConfig) {
    assertProviderConfig(config, "github");
    const restBaseURL = config.baseURL || "https://api.github.com";
    super("github", { apiBaseURL: restBaseURL, token: config.token, fetch: config.fetch });

    this.restBaseURL = restBaseURL;
    const token = config.token ?? "";
    this.authenticated = token !== "";
  }

  private repositoryRoute(fullName: string): string {
    const segments = fullName.split("/");
    const owner = segments[0];
    const repo = segments[1];
    if (segments.length !== 2 || owner === undefined || repo === undefined) {
      throw new ForgesError("GitHub returned an invalid repository name", {
        status: 502,
        platform: "github",
      });
    }
    return `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`;
  }

  private contentsRoute(fullName: string, path: string): string {
    const encodedPath =
      path === "" ? "" : path.split("/").map(encodeApiResponsePathSegment).join("/");
    const suffix = encodedPath === "" ? "" : `/${encodedPath}`;
    return `${this.repositoryRoute(fullName)}/contents${suffix}`;
  }

  private async tryRepository(owner: string, repo: string): Promise<GitHubRepo | null> {
    try {
      return await this.client<GitHubRepo>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`,
      );
    } catch (error) {
      const normalized = normalizeError(error, "github");
      if (normalized.status === 404) return null;
      throw normalized;
    }
  }

  /** GitHub.com and Enterprise serve the whole API, GitBucket and the like do not. Probed once per instance. */
  private async isGitHubHost(owner: string, repo: string): Promise<boolean> {
    if (this.gitHubHost !== undefined) return this.gitHubHost;
    const hostname = new URL(this.restBaseURL).hostname;
    if (hostname === "api.github.com" || hostname.endsWith(".ghe.com")) return true;
    try {
      const { headers } = await rawFetch<GitHubRepo>(this.client, {
        url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`,
      });
      this.gitHubHost = headers.has("x-github-enterprise-version");
      return this.gitHubHost;
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** Search again under the current name when GitHub refuses a renamed repository. */
  async #followRename<T>(
    scope: Readonly<Partial<RepoRef>> | undefined,
    search: (renamed?: RepoRef) => Promise<T>,
  ): Promise<T> {
    try {
      return await search();
    } catch (error) {
      const current = await this.#renamedScope(scope, error);
      if (current === undefined) throw error;
      return search(current);
    }
  }

  /** The new name behind a 422, or nothing when the repository wasn't renamed. */
  async #renamedScope(
    scope: Readonly<Partial<RepoRef>> | undefined,
    error: unknown,
  ): Promise<RepoRef | undefined> {
    if (!(error instanceof ForgesError) || error.status !== 422) return undefined;
    return this.#currentName(scope).catch(() => {
      throw withHint(error, RENAME_UNCHECKED);
    });
  }

  /** The repository's new name, if it has one. */
  async #currentName(scope: Readonly<Partial<RepoRef>> | undefined): Promise<RepoRef | undefined> {
    if (scope?.owner === undefined || scope.repo === undefined) return undefined;
    const repository = await this.tryRepository(scope.owner, scope.repo);
    const segments = repository?.full_name.split("/") ?? [];
    if (segments.length !== 2) return undefined;
    const [owner = "", repo = ""] = segments;
    const unchanged =
      `${owner}/${repo}`.toLowerCase() === `${scope.owner}/${scope.repo}`.toLowerCase();
    return unchanged ? undefined : { owner, repo };
  }

  /** Reads `path` on the default branch, where GitHub looks for community files. */
  private async tryListContents(repository: GitHubRepo, path: string): Promise<GitHubContent[]> {
    try {
      const contents = await this.client<GitHubContent[] | GitHubContent>(
        this.contentsRoute(repository.full_name, path),
        { query: { ref: repository.default_branch } },
      );
      return Array.isArray(contents) ? contents : [];
    } catch (error) {
      const normalized = normalizeError(error, "github");
      if (normalized.status === 404) return [];
      throw normalized;
    }
  }

  private templateSummary(
    file: GitHubContent,
    {
      kind,
      repository,
      inherited,
    }: Readonly<{ kind: ContributionTemplateKind; repository: GitHubRepo; inherited: boolean }>,
  ): ContributionTemplateSummary {
    const name = file.name.replace(/\.[^.]+$/u, "");
    return {
      kind,
      key: `${repository.full_name}:${file.path}`,
      name,
      scope: inherited ? "owner" : "repository",
      inherited,
      sourceRepository: repository.full_name,
      sourcePath: file.path,
      sourceRef: repository.default_branch,
    };
  }

  private async discoverIssueTemplates(
    repository: GitHubRepo,
    inherited: boolean,
  ): Promise<{ templates: ContributionTemplateSummary[]; overrides: boolean }> {
    const entries = await this.tryListContents(repository, GITHUB_ISSUE_TEMPLATE_DIRECTORY);
    const files = entries.filter(
      (entry) =>
        entry.type === "file" &&
        !/^config\.ya?ml$/iu.test(entry.name) &&
        /\.(?:md|ya?ml)$/iu.test(entry.name),
    );
    const hasConfiguration = entries.some(
      (entry) => entry.type === "file" && /^config\.ya?ml$/iu.test(entry.name),
    );
    if (files.length > 0 || hasConfiguration) {
      return {
        templates: files.map((file) =>
          this.templateSummary(file, { kind: "issue", repository, inherited }),
        ),
        overrides: true,
      };
    }

    const listings = await Promise.all(
      GITHUB_COMMUNITY_FILE_DIRECTORIES.map((location) =>
        this.tryListContents(repository, location),
      ),
    );
    const singular = listings
      .flatMap((listing) =>
        listing.filter(
          (entry) => entry.type === "file" && /^issue_template(?:\.[^/]+)?$/iu.test(entry.name),
        ),
      )
      .at(0);
    return {
      templates:
        singular === undefined
          ? []
          : [this.templateSummary(singular, { kind: "issue", repository, inherited })],
      overrides: singular !== undefined,
    };
  }

  private async discoverPullRequestTemplates(
    repository: GitHubRepo,
    inherited: boolean,
  ): Promise<{ templates: ContributionTemplateSummary[]; overrides: boolean }> {
    const baseEntries = await Promise.all(
      GITHUB_COMMUNITY_FILE_DIRECTORIES.map((location) =>
        this.tryListContents(repository, location),
      ),
    );
    const templateDirectories = await Promise.all(
      GITHUB_COMMUNITY_FILE_DIRECTORIES.map((location) => {
        const path =
          location === "" ? "PULL_REQUEST_TEMPLATE" : `${location}/PULL_REQUEST_TEMPLATE`;
        return this.tryListContents(repository, path);
      }),
    );
    const singular = baseEntries
      .flatMap((entries) =>
        entries.filter(
          (entry) =>
            entry.type === "file" && /^pull_request_template(?:\.[^/]+)?$/iu.test(entry.name),
        ),
      )
      .at(0);
    const seenNames = new Set<string>();
    const selectable = templateDirectories.flatMap((entries) =>
      entries.filter((entry) => {
        if (entry.type !== "file") return false;
        const name = entry.name.toLowerCase();
        if (seenNames.has(name)) return false;
        seenNames.add(name);
        return true;
      }),
    );
    const files = singular === undefined ? selectable : [singular, ...selectable];
    return {
      templates: files.map((file) =>
        this.templateSummary(file, { kind: "pull_request", repository, inherited }),
      ),
      overrides:
        singular !== undefined || templateDirectories.some((entries) => entries.length > 0),
    };
  }

  protected override async listContributionTemplates(
    { owner, repo }: RepoRef,
    { kind }: { kind: ContributionTemplateKind },
  ): Promise<ContributionTemplateSummary[]> {
    try {
      const repository = await this.client<GitHubRepo>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`,
      );
      const local =
        kind === "issue"
          ? await this.discoverIssueTemplates(repository, false)
          : await this.discoverPullRequestTemplates(repository, false);
      if (local.overrides || repository.name.toLowerCase() === ".github") {
        return local.templates;
      }
      if (!(await this.isGitHubHost(owner, repo))) return local.templates;

      const defaults = await this.tryRepository(owner, ".github");
      const usableDefaults =
        defaults !== null && (!defaults.private || defaults.visibility === "internal");
      if (!usableDefaults) return local.templates;
      const inherited =
        kind === "issue"
          ? await this.discoverIssueTemplates(defaults, true)
          : await this.discoverPullRequestTemplates(defaults, true);
      return inherited.templates;
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override async readContributionTemplate(
    _ref: RepoRef,
    template: ContributionTemplateSummary,
  ): Promise<string> {
    try {
      if (
        template.sourceRepository === null ||
        template.sourcePath === null ||
        template.sourceRef === null
      ) {
        throw new ForgesError("GitHub template source metadata is incomplete", {
          status: 502,
          platform: "github",
        });
      }
      const file = await this.client<GitHubContent>(
        this.contentsRoute(template.sourceRepository, template.sourcePath),
        { query: { ref: template.sourceRef } },
      );
      if (file.type !== "file" || file.encoding !== "base64" || file.content === undefined) {
        throw new ForgesError("GitHub did not return decodable template content", {
          status: 502,
          platform: "github",
        });
      }
      return Buffer.from(file.content.replaceAll("\n", ""), "base64").toString("utf8");
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override createForge(options: ForgeOptions): Forge {
    return github(options) as Forge;
  }

  /** The mappers here read GitHub's own payload. */
  protected override forgePayload(item: Readonly<{ raw: unknown }>): unknown {
    return item.raw;
  }

  protected override async listIssueEvents(
    issue: IssueRef,
    options?: Positioned<ListEventOptions>,
  ): Promise<ContinuedPage<ThreadEvent>> {
    return this.kindedTimeline(
      { ...issue, pullRequest: false },
      super.listIssueEvents(issue, options),
    );
  }

  protected override async listPullRequestEvents(
    pull: IssueRef,
    options?: Positioned<ListEventOptions>,
  ): Promise<ContinuedPage<ThreadEvent>> {
    return this.kindedTimeline(
      { ...pull, pullRequest: true },
      super.listPullRequestEvents(pull, options),
    );
  }

  /** The route serves both kinds, so an issue read beside it refuses the wrong one. */
  private async kindedTimeline(
    target: KindedIssue,
    read: Promise<ContinuedPage<ThreadEvent>>,
  ): Promise<ContinuedPage<ThreadEvent>> {
    const [page, kind] = await Promise.allSettled([read, this.assertIssueKind(target)]);
    if (kind.status === "rejected") throw kind.reason;
    if (page.status === "rejected") throw await this.timelineError(target, page.reason);
    return page.value;
  }

  /** GitBucket has no timeline route, and its 404 says nothing about the issue. */
  private async timelineError(issue: IssueRef, error: unknown): Promise<unknown> {
    if (!(error instanceof NotFoundError) || (await this.isGitHubHost(issue.owner, issue.repo))) {
      return error;
    }
    return new ForgesError("Timeline events are not supported by this GitHub-compatible host", {
      status: 501,
      platform: "github",
      originalError: error,
    });
  }

  /** A `cross-referenced` entry carries the mentioning issue whole, title and state included. */
  protected override referenceSource(payload: unknown): ReferenceSource | undefined {
    return issueReferenceSource(
      (payload as { source?: { issue?: unknown } } | null)?.source?.issue,
    );
  }

  protected override mapTag(raw: CommitTag): Tag {
    return commitTag(raw);
  }

  protected override mapOwner(raw: GitHubOwner): Owner {
    return {
      login: raw.login,
      avatarUrl: raw.avatar_url,
    };
  }

  protected override mapRepository(raw: GitHubRepo): Repository {
    return {
      id: String(raw.id),
      name: raw.name,
      fullName: raw.full_name,
      description: raw.description ?? "",
      private: raw.private,
      ...(typeof raw.archived === "boolean" && { archived: raw.archived }),
      ...(typeof raw.disabled === "boolean" && { disabled: raw.disabled }),
      ...(typeof raw.has_issues === "boolean" && { hasIssues: raw.has_issues }),
      ...(typeof raw.has_discussions === "boolean" && { hasDiscussions: raw.has_discussions }),
      defaultBranch: raw.default_branch,
      url: raw.html_url,
      cloneUrl: raw.clone_url,
      isFork: raw.fork,
      parent: raw.parent ? { fullName: raw.parent.full_name, url: raw.parent.html_url } : null,
      viewerPermission: mapBooleanRepositoryPermission(raw.permissions),
      merge: mapGitHubMergeSettings(raw),
      owner: this.mapOwner(raw.owner),
      ...repositoryTimes({
        createdAt: raw.created_at,
        updatedAt: raw.updated_at,
        pushedAt: raw.pushed_at,
      }),
    };
  }

  protected override mapCiJob(raw: GitHubJob): CiJob {
    const job = mapActionsJob(raw);
    if (raw.run_attempt !== undefined) job.attempt = raw.run_attempt;
    return job;
  }

  protected override mapCiRun(raw: GitHubCiRun): CiRun {
    return {
      id: String(raw.id),
      name: raw.name || null,
      event: raw.event || null,
      branch: raw.head_branch ?? "",
      revision: raw.head_sha,
      ...normalizeCiRunState(raw.status, raw.conclusion),
      url: raw.html_url,
    };
  }

  protected override mapCommitSummary(raw: GitHubCommit): CommitSummary {
    return {
      sha: raw.sha,
      message: raw.commit.message,
      author: raw.commit.author,
      committer: raw.commit.committer,
      parents: raw.parents.map((parent) => parent.sha),
      url: raw.html_url,
    };
  }

  private mapPullRequestCheck(raw: GitHubCheckRun): PullRequestCheck {
    const summary = checkRunSummary(raw);
    const appId = raw.app?.id;
    return {
      id: String(raw.id),
      ...(typeof appId === "number" ? { appId: String(appId) } : {}),
      name: raw.name,
      ...normalizeCiRunState(raw.status, raw.conclusion),
      url: raw.html_url,
      ...(summary === "" ? {} : { summary }),
    };
  }

  /** `target_url` is the page a status links, if any. Its `url` is only the API route. */
  private mapCommitStatus(raw: GitHubCommitStatus): PullRequestCheck {
    return {
      id: String(raw.id),
      name: raw.context,
      ...normalizeCiRunState(raw.state),
      url: raw.target_url ?? "",
    };
  }

  private mapPullRequestReview(raw: GitHubPullRequestReview): PullRequestReview | null {
    const state = normalizeReviewState(raw.state);
    if (state === null) return null;
    return {
      id: String(raw.id),
      state,
      body: raw.body ?? "",
      author: { login: raw.user?.login ?? "" },
      revision: raw.commit_id ?? "",
      submittedAt: raw.submitted_at ?? "",
      url: raw.html_url,
    };
  }

  private mapPullRequestFile(raw: GitHubPullRequestFile): PullRequestFile {
    return {
      path: raw.filename,
      status: normalizeChangedFileStatus(raw.status),
      additions: raw.additions ?? null,
      deletions: raw.deletions ?? null,
    };
  }

  protected override mapRelease(raw: GitHubRelease): Release {
    return {
      id: String(raw.id),
      tag: raw.tag_name,
      name: raw.name ?? "",
      body: raw.body ?? "",
      draft: raw.draft,
      prerelease: raw.prerelease,
      author: { login: raw.author?.login ?? "" },
      createdAt: raw.created_at,
      publishedAt: raw.published_at ?? "",
      url: raw.html_url,
    };
  }

  protected override mapIssue(raw: GitHubIssue): Issue {
    return {
      id: String(raw.id),
      number: raw.number,
      title: raw.title,
      body: raw.body ?? "",
      state: raw.state as IssueState,
      labels: raw.labels.map((label) => label.name),
      author: { login: raw.user?.login ?? "" },
      assignees: (raw.assignees ?? []).map(({ login }) => ({ login })),
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
      url: raw.html_url,
      ...issueMetadata(raw),
    };
  }

  /** Search mixes issue metadata into pull requests. */
  private mapPullRequestSearchItem(raw: GitHubIssue): PullRequestSearchItem {
    const { type: _type, fields: _fields, openBlockers: _blockers, ...issue } = this.mapIssue(raw);
    return {
      ...issue,
      number: raw.number,
      merged: raw.pull_request?.merged_at != null,
      draft: raw.draft ?? false,
    };
  }

  protected override mapPullRequest(raw: GitHubPullRequest): PullRequest {
    const merged = raw.merged ?? raw.merged_at != null;
    return {
      ...this.mapPullRequestSearchItem(raw),
      sourceBranch: raw.head.ref,
      targetBranch: raw.base.ref,
      merged,
      draft: raw.draft,
      mergeCommitSha: merged ? (raw.merge_commit_sha ?? "") : "",
      mergedAt: merged ? (raw.merged_at ?? null) : null,
      mergedBy: merged && raw.merged_by ? { login: raw.merged_by.login } : null,
      headSha: raw.head.sha ?? "",
      ...pullRequestPushTarget(raw),
      ...reviewRequests(raw),
      mergeable: raw.mergeable ?? null,
      mergeStatus: raw.mergeable_state ?? "",
    };
  }

  protected override mapUser(raw: GitHubUser): User {
    return {
      id: String(raw.id),
      login: raw.login,
      name: raw.name ?? "",
      email: raw.email ?? "",
      avatarUrl: raw.avatar_url,
      isAdmin: raw.site_admin,
      bio: raw.bio ?? "",
      company: raw.company ?? "",
      location: raw.location ?? "",
      website: raw.blog ?? "",
      followers: raw.followers ?? 0,
      following: raw.following ?? 0,
      createdAt: raw.created_at ?? "",
      url: raw.html_url ?? "",
    };
  }

  protected override mapComment(raw: GitHubComment): Comment {
    return {
      id: String(raw.id),
      body: raw.body ?? "",
      author: { login: raw.user?.login ?? "" },
      url: raw.html_url,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  protected override mapThread(raw: GitHubGraphQLReviewThread): Thread {
    return {
      id: raw.id,
      isResolved: raw.isResolved,
      isOutdated: raw.isOutdated,
      path: raw.path ?? "",
      line: raw.line,
      startLine: raw.startLine,
      comments: presentGraphQLNodes(raw.comments.nodes).map((comment) => ({
        id: reviewCommentId(comment),
        body: comment.body,
        author: { login: comment.author?.login ?? "" },
        url: comment.url,
        createdAt: comment.createdAt,
      })),
    };
  }

  // --- Repos ---

  protected override async getBranchRequirements(
    ref: RepoRef,
    request: Readonly<{ branch: string }>,
  ): Promise<BranchRequirements> {
    try {
      const route = `/repos/${encodePathSegment(ref.owner, "Owner")}/${encodePathSegment(ref.repo, "Repository name")}`;
      const branch = encodeRefPathSegment(request.branch, "Branch");
      if (!(await this.isGitHubHost(ref.owner, ref.repo))) {
        return await super.getBranchRequirements(ref, request);
      }
      return await readBranchRequirements(this.client, {
        route,
        branch,
        authenticated: this.authenticated,
      });
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override async readRepositoryContents(
    { owner, repo }: RepoRef,
    { path, ...options }: RepositoryContentsOptions & { path: string },
  ): Promise<RepositoryContents> {
    try {
      const route = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`;
      const sha = isCommitSha(options?.ref)
        ? options.ref
        : await this.resolveCommitSha(route, options?.ref ?? "HEAD");
      assertContinuationRef(options, sha);
      const contents = await this.client<GitHubContent[] | GitHubContent>(
        `${route}/contents${path === "" ? "" : `/${encodeRepositoryPath(path)}`}`,
        { query: { ref: sha } },
      );
      if (Array.isArray(contents)) {
        return {
          type: "directory",
          path,
          sha,
          entries: contents.map((entry) => ({
            name: entry.name,
            path: entry.path,
            type: contentsEntryType(entry.type),
            size: entry.type === "file" ? (entry.size ?? null) : null,
          })),
          entriesComplete: contents.length < GITHUB_DIRECTORY_ENTRY_LIMIT ? true : null,
        };
      }
      if (contents.type !== "file") throw unreadableEntry(path, contents.type);
      if (contents.encoding === "none") throw fileTooLarge(path, contents.size ?? 0);
      assertFileSize(path, contents.size ?? 0);
      if (contents.encoding !== "base64" || contents.content === undefined) {
        throw new ForgesError(`GitHub returned no content for ${path}`, {
          status: 502,
          platform: "github",
        });
      }
      return buildRepositoryFile({ path, sha, base64: contents.content }, options);
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** One recursive read, cut into pages; a tree GitHub truncated says so on every page. */
  protected override async listRepositoryTree(
    { owner, repo }: RepoRef,
    { ref, path, perPage, sha: pinned, page = 1 }: RepositoryTreeRequest,
  ): Promise<RepositoryTreeSlice> {
    try {
      const route = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`;
      const sha =
        pinned ?? (isCommitSha(ref) ? ref : await this.resolveCommitSha(route, ref ?? "HEAD"));
      const target = path === "" ? sha : `${sha}:${path}`;
      const key = `${route}/${target}`;
      if (this.#lastTree?.key !== key) {
        const tree = await this.client<GitHubTree>(
          `${route}/git/trees/${encodeURIComponent(target)}`,
          { query: { recursive: "1" } },
        ).catch((error: unknown) => {
          throw missingTreeDirectory(normalizeError(error, "github"), { path, status: 422 });
        });
        const entries = tree.tree.map((entry) => treeEntry(path, entry));
        this.#lastTree = { key, entries, truncated: tree.truncated };
      }
      const { entries, truncated } = this.#lastTree;
      const { items, hasNextPage, totalCount } = slicePage(entries, { page, perPage });
      return { items, totalCount, hasNextPage, sha, path, truncated };
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** Resolve a ref to a commit SHA; GitBucket ignores the sha media type and sends the commit. */
  private async resolveCommitSha(route: string, ref: string): Promise<string> {
    const body = await this.client<string, "text">(
      `${route}/commits/${encodeRevisionPathSegment(ref, "Ref")}`,
      {
        headers: { Accept: "application/vnd.github.sha" },
        responseType: "text",
      },
    );
    const sha = body.trim();
    if (isCommitSha(sha)) return sha;
    try {
      const parsed: unknown = JSON.parse(sha);
      if (typeof parsed === "object" && parsed !== null && "sha" in parsed) {
        const { sha: parsedSha } = parsed;
        if (typeof parsedSha === "string" && isCommitSha(parsedSha)) return parsedSha;
      }
    } catch {
      /* Neither a SHA nor JSON: the error below says so. */
    }
    throw new ForgesError(`GitHub could not resolve ${ref} to a commit`, {
      status: 502,
      platform: "github",
    });
  }

  /** `forges` has no workflow filter; that one lives on the workflow's own route. */
  protected override async listCiRuns(
    repo: RepoRef,
    options?: Positioned<ListCiRunsOptions>,
  ): Promise<ContinuedPage<CiRun> | NumberedPage<CiRun>> {
    if (!options?.workflow) return super.listCiRuns(repo, options);
    try {
      const { owner, repo: name } = repo;
      const page = options.page ?? 1;
      const query: Record<string, string> = {
        page: String(page),
        per_page: String(options.perPage ?? 30),
      };
      if (options.branch) query.branch = options.branch;
      const { data, headers } = await rawFetch<GitHubCiRunsResponse>(this.client, {
        url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(name, "Repository name")}/actions/workflows/${encodePathSegment(options.workflow, "Workflow")}/runs`,
        query,
      });
      return {
        ...buildPageResult({ items: data?.workflow_runs ?? [], headers }, (raw) =>
          this.mapCiRun(raw),
        ),
        totalCount: data?.total_count,
      };
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override async listCiJobsForAttempt(
    { owner, repo }: RepoRef,
    {
      runId,
      attempt,
      page = 1,
      perPage,
    }: WithPage<Required<ListCiJobsOptions>> & { runId: string },
  ): Promise<NumberedPage<CiJob>> {
    try {
      const { data, headers } = await rawFetch<{ total_count: number; jobs: GitHubJob[] }>(
        this.client,
        {
          url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/actions/runs/${runId}/attempts/${attempt}/jobs`,
          query: { page: String(page), per_page: String(perPage) },
        },
      );
      if (!data || !Array.isArray(data.jobs)) {
        throw new ForgesError("GitHub omitted the jobs for this attempt", {
          status: 502,
          platform: "github",
        });
      }
      return {
        ...buildPageResult({ items: data.jobs, headers }, (raw) => this.mapCiJob(raw)),
        totalCount: data.total_count,
      };
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** The POST won't tell us which run to follow. */
  protected override async rerunCiJob(
    ref: RepoRef,
    { jobId, signal }: RerunCiJobOptions,
  ): Promise<CiJobRerun> {
    if (!this.authenticated) {
      throw new AuthenticationError(
        "Rerunning a job needs a GitHub token with Actions write access",
        {
          platform: "github",
        },
      );
    }
    let runId: string | undefined;
    try {
      const target = actionsJobTarget(ref, jobId);
      const job = await this.#readActionsJob(target, signal);
      signal?.throwIfAborted();
      if (!job || String(job.id) !== jobId || !Number.isSafeInteger(job.run_id) || job.run_id < 1) {
        throw new ForgesError(`GitHub did not identify the run for job ${jobId}`, {
          status: 502,
          platform: "github",
        });
      }
      runId = String(job.run_id);
      const { status } = await rawFetch(this.client, {
        url: `${target.route}/rerun`,
        method: "POST",
        signal,
      });
      if (status !== 201) {
        throw new ForgesError(
          `GitHub returned ${status} instead of confirming the rerun. Check run ${runId} before retrying.`,
          {
            status: 502,
            platform: "github",
          },
        );
      }
      return { accepted: true, jobId, runId };
    } catch (error) {
      const failure = normalizeError(error, "github");
      if (runId !== undefined && signal?.aborted && error === signal.reason) {
        throw withHint(
          failure,
          `GitHub may have accepted the rerun. Check run ${runId} before retrying.`,
        );
      }
      throw failure;
    }
  }

  protected override async readCiJobLog(
    ref: RepoRef,
    { jobId, ...options }: CiJobLogOptions & { jobId: string },
  ): Promise<CiJobLog> {
    try {
      const target = actionsJobTarget(ref, jobId);
      const { repository, route } = target;
      const job = mapActionsJob(await this.#readActionsJob(target));
      if (!jobStarted(job, true)) {
        const reason = await this.#neverStartedReason({ repository, job });
        return buildCiJobLog({ job, log: null, reason }, options);
      }
      // The route redirects to blob storage; fetch drops the token on that cross-origin hop.
      const stream = await this.client<unknown, "stream">(`${route}/logs`, {
        responseType: "stream",
      });
      const log = await readJobLogText(stream);
      return buildCiJobLog({ job, log: { ...log, timestamped: true } }, options);
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** Why GitHub gave up on a job, in its annotations' words. */
  async #neverStartedReason({
    repository,
    job,
  }: Readonly<{ repository: string; job: CiJob }>): Promise<string[] | undefined> {
    if (job.status !== "completed" || job.conclusion === "skipped") return undefined;
    const annotations = await Promise.resolve()
      .then(() =>
        this.client<GitHubCheckRunAnnotation[]>(`${repository}/check-runs/${job.id}/annotations`),
      )
      .catch(() => null);
    return annotations
      ?.filter((annotation) => annotation.annotation_level !== "notice")
      .map((annotation) => annotation.message?.trim() ?? "")
      .filter((message) => message !== "");
  }

  /** A 404 on another app's check run names that app and its details page. */
  async #readActionsJob(
    { route, repository, jobId }: Readonly<{ route: string; repository: string; jobId: string }>,
    signal?: AbortSignal,
  ): Promise<ActionsJob> {
    const options = signal && { signal };
    try {
      return await this.client<ActionsJob>(route, options);
    } catch (error) {
      if (!(error instanceof FetchError) || error.status !== 404) throw error;
      signal?.throwIfAborted();
      const run = await Promise.resolve()
        .then(() => this.client<GitHubCheckRun>(`${repository}/check-runs/${jobId}`, options))
        .catch(() => null);
      signal?.throwIfAborted();
      if (!run?.name || run.app?.slug === "github-actions") throw error;
      throw new NotFoundError(externalCheckLogMessage(run, jobId), {
        platform: "github",
        originalError: error,
      });
    }
  }

  protected override async searchCommits(
    searchQuery: string,
    options?: WithPage<CommitSearchOptions>,
  ): Promise<Numbered<CommitSearchResult>> {
    return this.#followRename(options, (renamed) =>
      this.#searchCommitsIn(searchQuery, renamed ? { ...options, ...renamed } : options),
    );
  }

  async #searchCommitsIn(
    searchQuery: string,
    options?: WithPage<CommitSearchOptions>,
  ): Promise<Numbered<CommitSearchResult>> {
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
        throw new ForgesError("Commit search requires a positive page and perPage from 1 to 100", {
          status: 400,
        });
      }
      const offset = (page - 1) * perPage;
      if (offset >= GITHUB_SEARCH_RESULT_LIMIT) {
        throw new ForgesError("GitHub commit search only exposes the first 1000 results", {
          status: 400,
        });
      }
      let query = searchQuery;
      if (options?.owner !== undefined) {
        const owner = githubSearchQualifierSegment(options.owner, "Owner");
        query +=
          options.repo === undefined
            ? ` user:${owner}`
            : ` repo:${owner}/${githubSearchQualifierSegment(options.repo, "Repository name")}`;
      }
      const { data, headers } = await rawFetch<GitHubCommitSearchResponse>(this.client, {
        url: "/search/commits",
        query: { q: query, page: String(page), per_page: String(perPage) },
      });
      const rawItems = data?.items ?? [];
      const expectedOwner = options?.owner?.toLowerCase();
      const expectedRepository =
        options?.repo === undefined ? undefined : `${options.owner}/${options.repo}`.toLowerCase();
      const scopedItems = rawItems.slice(0, GITHUB_SEARCH_RESULT_LIMIT - offset).filter((item) => {
        const repository = item.repository.full_name.toLowerCase();
        if (expectedRepository !== undefined) return repository === expectedRepository;
        return expectedOwner === undefined || repository.startsWith(`${expectedOwner}/`);
      });
      const result = buildPageResult({ items: scopedItems, headers }, (raw) => ({
        ...this.mapCommitSummary(raw),
        repository: raw.repository.full_name,
      }));
      if (page * perPage >= GITHUB_SEARCH_RESULT_LIMIT) {
        result.hasNextPage = false;
        delete result.nextPage;
      }
      return {
        ...result,
        totalCount: data?.total_count,
        incomplete:
          (data?.incomplete_results ?? false) ||
          (data?.total_count ?? 0) > GITHUB_SEARCH_RESULT_LIMIT ||
          scopedItems.length !== rawItems.length,
        resultLimit: GITHUB_SEARCH_RESULT_LIMIT,
      };
    } catch (error) {
      if (error instanceof FetchError && (error.status === 404 || error.status === 405)) {
        throw new ForgesError("Commit search is not supported by this GitHub-compatible host", {
          status: 501,
          platform: "github",
          originalError: error,
        });
      }
      throw normalizeError(error, "github");
    }
  }

  protected override async getCommit(
    { owner, repo }: RepoRef,
    { sha }: { sha: string },
  ): Promise<Commit> {
    try {
      const path = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/commits/${encodePathSegment(sha, "Commit SHA")}`;
      const files: PullRequestFile[] = [];
      let commit: GitHubCommit | undefined;
      let filesComplete: boolean | null = true;
      let page = 1;

      while (page <= MAX_COMMIT_FILE_PAGES) {
        const { data, headers } = await rawFetch<GitHubCommit>(this.client, {
          url: path,
          query: { page: String(page), per_page: "100" },
        });
        if (!data) {
          throw new ForgesError("GitHub returned no commit data", {
            status: 502,
            platform: "github",
          });
        }
        commit ??= data;
        files.push(...(data.files ?? []).map((file) => this.mapPullRequestFile(file)));

        const { hasNextPage, nextPage } = paginationFromLink(headers);
        if (!hasNextPage) break;
        if (nextPage === undefined || nextPage <= page || nextPage > MAX_COMMIT_FILE_PAGES) {
          filesComplete = null;
          break;
        }
        page = nextPage;
      }

      if (!commit) {
        throw new ForgesError("GitHub commit pagination produced no pages", {
          status: 502,
          platform: "github",
        });
      }

      return {
        ...this.mapCommitSummary(commit),
        files,
        filesComplete: files.length < 3000 ? filesComplete : null,
      };
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** Files come only with the first page of commits. */
  protected override async compareCommits(
    { owner, repo }: RepoRef,
    { base, head, ...options }: WithPage<CompareCommitsOptions> & { base: string; head: string },
  ): Promise<Numbered<CommitComparison>> {
    try {
      const page = options?.page ?? 1;
      const { data, headers } = await rawFetch<GitHubComparison>(this.client, {
        url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/compare/${encodeRevisionPathSegment(base, "Base")}...${encodeRevisionPathSegment(head, "Head")}`,
        query: { page: String(page), per_page: String(options?.perPage ?? 30) },
      });
      if (!data)
        throw new ForgesError("GitHub returned no comparison data", {
          status: 502,
          platform: "github",
        });
      const files =
        page === 1 && data.files ? data.files.map((file) => this.mapPullRequestFile(file)) : null;
      return {
        items: data.commits.map((commit) => this.mapCommitSummary(commit)),
        totalCount: data.total_commits,
        ...paginationFromLink(headers),
        status: comparisonStatus(data.status),
        aheadBy: data.ahead_by,
        behindBy: data.behind_by,
        mergeBaseSha: data.merge_base_commit?.sha ?? null,
        files,
        filesComplete: files === null ? null : files.length < COMPARE_FILE_LIMIT ? true : null,
      };
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override async readCommitPatch(
    { owner, repo }: RepoRef,
    { sha, ...options }: CommitPatchOptions & { sha: string },
  ): Promise<CommitPatch> {
    try {
      const files: CommitPatchFile[] = [];
      let resolvedSha: string | undefined;
      let filesComplete: boolean | null = true;
      let page = 1;

      while (page <= MAX_COMMIT_FILE_PAGES) {
        const commitRef = resolvedSha ?? sha;
        const encodedCommitRef =
          resolvedSha === undefined
            ? encodeRevisionPathSegment(commitRef, "Commit SHA")
            : encodePathSegment(commitRef);
        const route = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/commits/${encodedCommitRef}`;
        const { data, headers } = await rawFetch<GitHubCommit>(this.client, {
          url: route,
          query: { page: String(page), per_page: "100" },
        });
        if (!data)
          throw new ForgesError("GitHub returned no commit data", {
            status: 502,
            platform: "github",
          });
        if (resolvedSha !== undefined && data.sha !== resolvedSha) {
          throw new ForgesError("GitHub changed commit identity during patch pagination", {
            status: 502,
            platform: "github",
          });
        }
        resolvedSha ??= data.sha;
        files.push(
          ...(data.files ?? []).map(
            (file) =>
              ({
                path: file.filename,
                previousPath: file.previous_filename ?? null,
                status: normalizeChangedFileStatus(file.status),
                state: file.patch === undefined ? "unavailable" : "included",
                patch: file.patch ?? "",
              }) satisfies CommitPatchFile,
          ),
        );

        const { hasNextPage, nextPage } = paginationFromLink(headers);
        if (!hasNextPage) break;
        if (nextPage === undefined || nextPage <= page || nextPage > MAX_COMMIT_FILE_PAGES) {
          filesComplete = null;
          break;
        }
        page = nextPage;
      }

      if (resolvedSha === undefined) {
        throw new ForgesError("GitHub commit pagination produced no pages", {
          status: 502,
          platform: "github",
        });
      }
      if ((options?.offset ?? 0) > 0 && sha !== resolvedSha) {
        throw new ForgesError("Continue commit patches with the resolved SHA from the first page", {
          status: 409,
        });
      }
      return buildCommitPatch(
        { sha: resolvedSha, files, filesComplete: files.length < 3000 ? filesComplete : null },
        options,
      );
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  // --- Code search ---

  /** Code search answers an old name with zero hits instead of a 422. */
  protected override async searchCode(
    searchQuery: string,
    options?: WithPage<CodeSearchOptions>,
  ): Promise<NumberedSearchPage<CodeSearchItem>> {
    const result = await this.#searchCodeIn(searchQuery, options);
    if (result.totalCount !== 0) return result;
    const renamed = await this.#currentName(options).catch(() => undefined);
    return renamed ? this.#searchCodeIn(searchQuery, { ...options, ...renamed }) : result;
  }

  async #searchCodeIn(
    searchQuery: string,
    options?: WithPage<CodeSearchOptions>,
  ): Promise<NumberedSearchPage<CodeSearchItem>> {
    try {
      const qualifiers: string[] = [];
      if (options?.owner !== undefined && options.repo !== undefined) {
        const owner = githubSearchQualifierSegment(options.owner, "Owner");
        const repo = githubSearchQualifierSegment(options.repo, "Repository name");
        qualifiers.push(`repo:${owner}/${repo}`);
      } else if (options?.owner !== undefined) {
        qualifiers.push(`user:${githubSearchQualifierSegment(options.owner, "Owner")}`);
      }

      const query: Record<string, string> = {
        q: qualifiers.length === 0 ? searchQuery : `${searchQuery} ${qualifiers.join(" ")}`,
      };
      if (options?.page) query.page = String(options.page);
      if (options?.perPage) query.per_page = String(options.perPage);

      const { data, headers } = await rawFetch<GitHubCodeSearchResponse>(this.client, {
        url: "/search/code",
        query,
      });
      const rawItems = data?.items ?? [];
      const expectedOwner = options?.owner?.toLowerCase();
      const expectedRepository =
        options?.owner !== undefined && options.repo !== undefined
          ? `${options.owner}/${options.repo}`.toLowerCase()
          : undefined;
      const scopedItems = rawItems.filter((item) => {
        const repository = item.repository.full_name.toLowerCase();
        if (expectedRepository !== undefined) return repository === expectedRepository;
        if (expectedOwner !== undefined) return repository.startsWith(`${expectedOwner}/`);
        return true;
      });
      return {
        ...buildPageResult({ items: scopedItems, headers }, (raw) => ({
          repository: raw.repository.full_name,
          path: raw.path,
          url: raw.html_url,
        })),
        totalCount: data?.total_count,
        incomplete:
          (data?.incomplete_results ?? false) ||
          (data?.total_count ?? 0) > GITHUB_SEARCH_RESULT_LIMIT ||
          scopedItems.length !== rawItems.length,
      };
    } catch (error) {
      if (error instanceof FetchError && (error.status === 404 || error.status === 405)) {
        throw new ForgesError("Code search is not supported by this GitHub-compatible host", {
          status: 501,
          platform: "github",
          originalError: error,
        });
      }
      throw normalizeError(error, "github");
    }
  }

  protected override async getPullRequestReview(
    { owner, repo, number }: IssueRef,
    { reviewId }: { reviewId: string },
  ): Promise<PullRequestReview> {
    try {
      const raw = await this.client<GitHubPullRequestReview>(
        this.#reviewPath({ owner, repo, number }, reviewId),
      );
      return this.#requireReview(raw);
    } catch (error) {
      throw await this.#reviewError({ owner, repo }, error);
    }
  }

  protected override async createPullRequestReview(
    pull: IssueRef,
    { event, body, comments }: CreatePullRequestReviewInput,
  ): Promise<PullRequestReview> {
    try {
      const raw = await this.client<GitHubPullRequestReview>(this.#reviewPath(pull), {
        method: "POST",
        body: {
          event: event.toUpperCase(),
          body,
          comments: comments?.map(({ path, body, line, side = "right", startLine }) => ({
            path,
            body,
            line,
            side: side.toUpperCase(),
            ...(startLine === undefined
              ? {}
              : { start_line: startLine, start_side: side.toUpperCase() }),
          })),
        },
      });
      return this.#requireReview(raw);
    } catch (error) {
      throw await this.#reviewError(pull, error);
    }
  }

  /** The dismissal answers with the review itself, no second read. */
  protected override async dismissPullRequestReview(
    pull: IssueRef,
    { reviewId, message }: DismissPullRequestReviewInput,
  ): Promise<PullRequestReview> {
    try {
      const raw = await this.client<GitHubPullRequestReview>(
        `${this.#reviewPath(pull, reviewId)}/dismissals`,
        { method: "PUT", body: { message, event: "DISMISS" } },
      );
      return this.#requireReview(raw);
    } catch (error) {
      throw await this.#reviewError(pull, error);
    }
  }

  #reviewPath({ owner, repo, number }: IssueRef, reviewId?: string): string {
    const path = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/${encodePathSegment(number, "Number")}/reviews`;
    return reviewId === undefined ? path : `${path}/${encodePathSegment(reviewId, "Review id")}`;
  }

  #requireReview(raw: GitHubPullRequestReview): PullRequestReview {
    const review = this.mapPullRequestReview(raw);
    if (review === null) {
      throw new ForgesError("This review state cannot be represented as a pull request review", {
        status: 501,
        platform: "github",
      });
    }
    return review;
  }

  /** A 404 off GitHub, from GitBucket say, is a missing route, not a missing review. */
  async #reviewError(ref: RepoRef, error: unknown): Promise<ForgesError> {
    if (
      error instanceof FetchError &&
      error.status === 404 &&
      !(await this.isGitHubHost(ref.owner, ref.repo))
    ) {
      return new ForgesError(
        "Pull request reviews are not supported by this GitHub-compatible host",
        {
          status: 501,
          platform: "github",
          originalError: error,
        },
      );
    }
    return normalizeError(error, "github");
  }

  protected override async listPullRequestReviews(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListPullRequestReviewsOptions>,
  ): Promise<NumberedPage<PullRequestReview>> {
    try {
      const query: Record<string, string> = {};
      if (options?.page) query.page = String(options.page);
      if (options?.perPage) query.per_page = String(options.perPage);

      const { data, headers } = await rawFetch<GitHubPullRequestReview[]>(this.client, {
        url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/${encodePathSegment(number, "Number")}/reviews`,
        query,
      });
      const page = buildPageResult({ items: data ?? [], headers }, (raw) =>
        this.mapPullRequestReview(raw),
      );
      return { ...page, items: page.items.filter(isPullRequestReview) };
    } catch (error) {
      throw await this.#reviewError({ owner, repo }, error);
    }
  }

  // --- Releases ---

  /** A 404 from a host without the releases API, GitBucket for one, is a 501, not a missing release. */
  private async releaseError(ref: RepoRef, error: unknown): Promise<ForgesError> {
    const normalized = normalizeError(error, "github");
    if (normalized.status === 404 && !(await this.isGitHubHost(ref.owner, ref.repo))) {
      return new ForgesError("Releases are not supported by this GitHub-compatible host", {
        status: 501,
        platform: "github",
        originalError: normalized,
      });
    }
    return normalized;
  }

  protected override async listReleases(
    ref: RepoRef,
    options?: Positioned<ListReleasesOptions>,
  ): Promise<ContinuedPage<Release>> {
    try {
      return await super.listReleases(ref, options);
    } catch (error) {
      throw await this.releaseError(ref, error);
    }
  }

  /** A draft has no tag in git yet, the tag route serves published releases only, and only a token sees drafts. */
  private async findDraftRelease(release: ReleaseTag): Promise<GitHubRelease | null> {
    return this.forgeCall(async (forge) => {
      let cursor: { nextUrl?: string } | undefined;
      for (let page = 1; page <= MAX_DRAFT_RELEASE_PAGES; page += 1) {
        const releases = await forge.releases
          .list(this.repoRef(forge, release), { perPage: 100, ...(cursor ? { cursor } : {}) })
          .page();
        const draft = releases.items.find((item) => item.isDraft && item.tag === release.tag);
        if (draft) return draft.raw as GitHubRelease;
        if (!releases.cursor) break;
        cursor = releases.cursor;
      }
      return null;
    });
  }

  private async readRelease(release: ReleaseTag): Promise<GitHubRelease> {
    encodeRefPathSegment(release.tag, "Tag");
    try {
      return await this.forgeCall(
        async (forge) =>
          (await forge.releases.getByTag(this.repoRef(forge, release), release.tag))
            .raw as GitHubRelease,
      );
    } catch (error) {
      const normalized = await this.releaseError(release, error);
      if (normalized.status !== 404 || !this.authenticated) throw normalized;
      const draft = await this.findDraftRelease(release);
      if (draft) return draft;
      throw normalized;
    }
  }

  protected override async getRelease(ref: RepoRef, { tag }: { tag: string }): Promise<Release> {
    return this.mapRelease(await this.readRelease({ ...ref, tag }));
  }

  protected override async createRelease(
    ref: RepoRef,
    input: CreateReleaseInput,
  ): Promise<Release> {
    try {
      return await super.createRelease(ref, input);
    } catch (error) {
      throw await this.releaseError(ref, error);
    }
  }

  /** GitHub edits by id, and a draft's id comes from the draft walk the tag route can't do. */
  protected override async releaseRef(forge: Forge, release: ReleaseTag): Promise<ReleaseRef> {
    const raw = await this.readRelease(release);
    const repo = this.repoRef(forge, release);
    return {
      forge: forge.forge,
      instance: forge.instance,
      repo,
      id: String(raw.id),
      tag: release.tag,
    };
  }

  // --- Issues ---

  protected override async searchIssues(
    repository: RepoRef,
    request: WithPage<ListOptions> & { query: string },
  ): Promise<NumberedSearchPage<Issue>> {
    return this.#followRename(repository, (renamed) =>
      this.#searchIssuesIn(renamed ?? repository, request),
    );
  }

  async #searchIssuesIn(
    { owner, repo }: RepoRef,
    { query: searchQuery, ...options }: WithPage<ListOptions> & { query: string },
  ): Promise<NumberedSearchPage<Issue>> {
    try {
      const encodedOwner = encodePathSegment(owner, "Owner");
      const encodedRepo = encodePathSegment(repo, "Repository name");
      const qualifiers = [`repo:${owner}/${repo}`, "is:issue"];
      if (options?.state && options.state !== "all") qualifiers.push(`is:${options.state}`);

      const query: Record<string, string> = {
        q: `${searchQuery} ${qualifiers.join(" ")}`,
      };
      if (options?.page) query.page = String(options.page);
      if (options?.perPage) query.per_page = String(options.perPage);

      const { data, headers } = await rawFetch<GitHubIssueSearchResponse>(this.client, {
        url: "/search/issues",
        query,
      });
      const expectedRepositoryPath = `/repos/${encodedOwner}/${encodedRepo}`.toLowerCase();
      const rawIssues = data?.items ?? [];
      const scopedIssues = rawIssues.filter((issue) => {
        if (issue.pull_request !== undefined) return false;
        if (options?.state && options.state !== "all" && issue.state !== options.state)
          return false;
        if (!issue.repository_url) return false;
        try {
          return new URL(issue.repository_url).pathname
            .toLowerCase()
            .endsWith(expectedRepositoryPath);
        } catch {
          return false;
        }
      });

      return {
        ...buildPageResult({ items: scopedIssues, headers }, (raw) => this.mapIssue(raw)),
        incomplete: (data?.incomplete_results ?? false) || scopedIssues.length !== rawIssues.length,
      };
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override async getIssue(issue: IssueRef): Promise<Issue> {
    return this.mapIssue(await this.#readIssue(issue));
  }

  async #readIssue(issue: IssueRef, signal?: AbortSignal): Promise<GitHubIssue> {
    try {
      const url = issuePath(issue);
      const data = signal
        ? await this.client<GitHubIssue>(url, { signal })
        : await this.client<GitHubIssue>(url);
      if (data.pull_request !== undefined) {
        throw wrongIssueKind({ number: issue.number, pullRequest: false }, "github");
      }
      return data;
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override async createIssue(
    { owner, repo }: RepoRef,
    input: CreateIssueInput,
  ): Promise<Issue> {
    try {
      const data = await this.client<GitHubIssue>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues`,
        {
          method: "POST",
          body: {
            title: input.title,
            body: input.body,
            labels: input.labels,
            assignees: input.assignees,
            ...(await this.issueMetadataBody({ owner, repo }, input)),
          },
        },
      );
      return this.mapIssue(data);
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override supportsIssueFields(): boolean {
    return true;
  }

  protected override async getIssueFields(ref: RepoRef): Promise<IssueFields> {
    try {
      const [types, fields] = await Promise.all([
        this.issueTypes(ref),
        this.issueFieldDefinitions(ref),
      ]);
      return { types, fields: fields.map(({ id: _id, ...field }) => field) };
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** GitBucket 404s the route and so does a missing repository, so a 404 reads the repository. */
  private async issueTypes({ owner, repo }: RepoRef): Promise<IssueType[]> {
    const repoPath = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`;
    try {
      return mapIssueTypes(await this.client<GitHubIssueType[]>(`${repoPath}/issue-types`));
    } catch (error) {
      if (!(error instanceof FetchError && error.status === 404)) throw error;
      await this.client(repoPath);
      return [];
    }
  }

  /** Fields belong to the organization; a personal account, or one without them, answers 404. */
  private async issueFieldDefinitions({ owner }: RepoRef): Promise<ResolvedIssueField[]> {
    try {
      return mapIssueFields(
        await this.client<GitHubIssueField[]>(
          `/orgs/${encodePathSegment(owner, "Owner")}/issue-fields`,
        ),
      );
    } catch (error) {
      if (error instanceof FetchError && error.status === 404) return [];
      throw error;
    }
  }

  /** The type and field writes, every name and value checked first, so a typo writes nothing. */
  private async resolveIssueMetadata(
    ref: RepoRef,
    input: Pick<UpdateIssueInput, "type" | "fields" | "clearFields">,
  ): Promise<ResolvedIssueMetadata> {
    const fields = input.fields ?? {};
    const clears = input.clearFields ?? [];
    const wantsFields = Object.keys(fields).length > 0 || clears.length > 0;
    const definitions = wantsFields ? await this.issueFieldDefinitions(ref) : [];
    if (wantsFields && definitions.length === 0) {
      throw new ForgesError(
        "No issue fields here: GitHub keeps them per organization, and only where they are turned on",
        { status: 422, platform: "github" },
      );
    }
    return {
      type:
        input.type === undefined
          ? undefined
          : matchIssueType(await this.issueTypes(ref), { name: input.type, platform: "github" }),
      writes: fieldWrites(definitions, fields),
      clears: fieldClears(definitions, clears),
    };
  }

  /** What a create adds to its body; GitHub takes the type by name and the fields by id. */
  private async issueMetadataBody(
    ref: RepoRef,
    input: CreateIssueInput,
  ): Promise<{ type?: string; issue_field_values?: ResolvedIssueMetadata["writes"] }> {
    const { type, writes } = await this.resolveIssueMetadata(ref, {
      type: input.type,
      fields: input.fields,
    });
    return {
      ...(type !== undefined && { type }),
      ...(writes.length > 0 && { issue_field_values: writes }),
    };
  }

  /** POST keeps the rest, PUT wouldn't, an empty POST wipes it all; DELETE 404s an empty field. */
  private async writeIssueFields(
    issuePath: string,
    { writes, clears }: Readonly<ResolvedIssueMetadata>,
  ): Promise<boolean> {
    if (writes.length > 0) {
      await this.client(`${issuePath}/issue-field-values`, {
        method: "POST",
        body: { issue_field_values: writes },
      });
    }
    for (const id of clears) {
      try {
        await this.client(`${issuePath}/issue-field-values/${encodePathSegment(id, "Field")}`, {
          method: "DELETE",
        });
      } catch (error) {
        if (!(error instanceof FetchError && error.status === 404)) throw error;
      }
    }
    return writes.length > 0 || clears.length > 0;
  }

  // --- Pull Requests ---

  protected override async listPullRequests(
    { owner, repo }: RepoRef,
    options?: WithPage<ListOptions>,
  ): Promise<NumberedPage<PullRequest>> {
    try {
      const query: Record<string, string> = {};
      if (options?.page) query.page = String(options.page);
      if (options?.perPage) query.per_page = String(options.perPage);
      if (options?.state) query.state = options.state;

      const { data, headers } = await rawFetch<GitHubPullRequest[]>(this.client, {
        url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls`,
        query,
      });

      return buildPageResult({ items: data ?? [], headers }, (raw) => this.mapPullRequest(raw));
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /**
   * CLA bots and Jenkins report commit statuses, not check runs, and branch protection
   * can require one. Statuses go first: a handful of rows, and a required one is the
   * row nobody should have to find behind pages of check runs.
   */
  protected override async listPullRequestChecks(
    pull: IssueRef,
    options?: WithPage<ListPullRequestChecksOptions>,
  ): Promise<NumberedPage<PullRequestCheck>> {
    try {
      const pullRequest = await this.getPullRequest(pull);
      return await this.#readRevisionChecks(pull, { ...options, ref: pullRequest.headSha });
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** A branch is pinned to one SHA first, so a push between reads can't mix two commits. */
  protected override async listCommitChecks(
    repository: RepoRef,
    { ref, ...options }: WithPage<ListCommitChecksOptions> & { ref: string },
  ): Promise<NumberedPage<PullRequestCheck>> {
    try {
      const sha = isCommitSha(ref) ? ref : await this.#commitOf(repository, ref);
      return await this.#readRevisionChecks(repository, { ...options, ref: sha });
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** The sha media type answers an unknown ref with 422, the status route with 404. */
  async #commitOf({ owner, repo }: RepoRef, ref: string): Promise<string> {
    try {
      return await this.resolveCommitSha(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`,
        ref,
      );
    } catch (error) {
      if (error instanceof FetchError && error.status === 422) {
        throw new NotFoundError(`Ref not found: ${ref}`, {
          platform: "github",
          originalError: error,
        });
      }
      throw error;
    }
  }

  async #readRevisionChecks(
    repository: RepoRef,
    { ref, ...options }: WithPage<ListCommitChecksOptions> & { ref: string },
  ): Promise<NumberedPage<PullRequestCheck>> {
    const perPage = options.perPage ?? 30;
    const page = options.page ?? 1;
    const skip = (page - 1) * perPage;
    const wanted = skip + perPage + 1;
    const revision = `/repos/${encodePathSegment(repository.owner, "Owner")}/${encodePathSegment(repository.repo, "Repository name")}/commits/${encodeRefPathSegment(ref, "Ref")}`;

    const statuses = await this.readRevisionRows<GitHubCombinedStatus, GitHubCommitStatus>(
      `${revision}/status`,
      { rows: (data) => data.statuses, wanted },
    );
    const runs = await this.readCheckRuns(repository, {
      path: `${revision}/check-runs`,
      wanted: Math.max(1, wanted - statuses.rows.length),
    });
    const checks = [
      ...statuses.rows.map((raw) => this.mapCommitStatus(raw)),
      ...runs.rows.map((raw) => this.mapPullRequestCheck(raw)),
    ];
    const items = checks.slice(skip, skip + perPage);
    const hasNextPage = checks.length > skip + perPage;
    return {
      items,
      totalCount: statuses.total + runs.total,
      hasNextPage,
      nextPage: hasNextPage ? page + 1 : undefined,
    };
  }

  /** A 404 from a host without check runs, GitBucket for one, leaves the commit statuses. */
  private async readCheckRuns(
    { owner, repo }: RepoRef,
    { path, wanted }: Readonly<{ path: string; wanted: number }>,
  ): Promise<{ rows: GitHubCheckRun[]; total: number }> {
    try {
      return await this.readRevisionRows<GitHubCheckRunsResponse, GitHubCheckRun>(path, {
        rows: (data) => data.check_runs,
        wanted,
      });
    } catch (error) {
      if (
        error instanceof FetchError &&
        error.status === 404 &&
        !(await this.isGitHubHost(owner, repo))
      ) {
        return { rows: [], total: 0 };
      }
      throw error;
    }
  }

  /** Pages one revision listing until `wanted` rows are in hand, a page is empty or Link ends. */
  private async readRevisionRows<TResponse extends { total_count: number }, TRow>(
    path: string,
    { rows, wanted }: Readonly<{ rows: (data: TResponse) => TRow[]; wanted: number }>,
  ): Promise<{ rows: TRow[]; total: number }> {
    const collected: TRow[] = [];
    const perPage = String(Math.min(100, wanted));
    let total = 0;
    let page = 1;
    while (collected.length < wanted) {
      const { data, headers } = await rawFetch<TResponse>(this.client, {
        url: path,
        query: { page: String(page), per_page: perPage },
      });
      if (data) total = data.total_count;
      const batch = data ? rows(data) : [];
      if (batch.length === 0) break;
      collected.push(...batch);
      const { hasNextPage, nextPage } = paginationFromLink(headers);
      if (!hasNextPage || nextPage === undefined || nextPage <= page) break;
      page = nextPage;
    }
    return { rows: collected, total };
  }

  protected override async searchPullRequestsGlobal(
    searchQuery: string,
    options?: WithPage<GlobalPullRequestSearchOptions>,
  ): Promise<Numbered<GlobalPullRequestSearchResult>> {
    return this.#followRename(options, (renamed) =>
      this.searchAcrossRepositories(searchQuery, {
        kind: "pull-request",
        options: renamed ? { ...options, ...renamed } : options,
        map: (raw) => this.mapPullRequestSearchItem(raw),
      }),
    );
  }

  protected override async searchIssuesGlobal(
    searchQuery: string,
    options?: WithPage<GlobalIssueSearchOptions>,
  ): Promise<Numbered<GlobalIssueSearchResult>> {
    return this.#followRename(options, (renamed) =>
      this.searchAcrossRepositories(searchQuery, {
        kind: "issue",
        options: renamed ? { ...options, ...renamed } : options,
        map: (raw) => this.mapIssue(raw),
      }),
    );
  }

  /** One route serves both kinds, so a qualifier picks one and every row is checked again. */
  private async searchAcrossRepositories<T extends Issue>(
    searchQuery: string,
    {
      kind,
      options,
      map,
    }: Readonly<{
      kind: "pull-request" | "issue";
      options: WithPage<GlobalIssueSearchOptions> | undefined;
      map: (raw: GitHubIssue) => T;
    }>,
  ): Promise<NumberedSearchPage<T & { repository: string }> & { resultLimit: number }> {
    const noun = kind === "issue" ? "Issue" : "Pull-request";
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
        });
      }
      const offset = (page - 1) * perPage;
      if (offset >= GITHUB_SEARCH_RESULT_LIMIT) {
        throw new ForgesError(`GitHub ${kind} search only exposes the first 1000 results`, {
          status: 400,
        });
      }
      if (
        options?.sort !== undefined &&
        !["created", "updated", "comments"].includes(options.sort)
      ) {
        throw new ForgesError(`${noun} search sort must be created, updated or comments`, {
          status: 400,
        });
      }
      if (options?.order !== undefined && !["asc", "desc"].includes(options.order)) {
        throw new ForgesError(`${noun} search order must be asc or desc`, { status: 400 });
      }
      const filters = kind === "issue" ? options : undefined;
      let query = `${searchQuery} ${kind === "issue" ? "is:issue" : "is:pr"}`.trim();
      if (filters?.state !== undefined && filters.state !== "all") {
        query += ` is:${filters.state}`;
      }
      for (const label of filters?.labels ?? []) query += ` label:"${label}"`;
      if (options?.author !== undefined) {
        query += ` author:${githubSearchQualifierSegment(options.author, "Author")}`;
      }
      if (options?.owner !== undefined) {
        const owner = githubSearchQualifierSegment(options.owner, "Owner");
        query +=
          options.repo === undefined
            ? ` user:${owner}`
            : ` repo:${owner}/${githubSearchQualifierSegment(options.repo, "Repository name")}`;
      }
      const { data, headers } = await rawFetch<GitHubIssueSearchResponse>(this.client, {
        url: "/search/issues",
        query: {
          q: query,
          page: String(page),
          per_page: String(perPage),
          ...(options?.sort === undefined ? {} : { sort: options.sort }),
          ...(options?.order === undefined ? {} : { order: options.order }),
        },
      });
      const rawItems = data?.items ?? [];
      const items: Array<T & { repository: string }> = [];
      for (const raw of rawItems.slice(0, GITHUB_SEARCH_RESULT_LIMIT - offset)) {
        if ((raw.pull_request !== undefined) !== (kind === "pull-request")) continue;
        if (!raw.repository_url) continue;
        let repository: string;
        try {
          const match = new URL(raw.repository_url).pathname.match(/\/repos\/([^/]+)\/([^/]+)$/u);
          if (!match) continue;
          repository = `${githubSearchQualifierSegment(decodeURIComponent(match[1]!), "Result owner")}/${githubSearchQualifierSegment(decodeURIComponent(match[2]!), "Result repository name")}`;
        } catch {
          continue;
        }
        const normalized = repository.toLowerCase();
        if (
          options?.owner !== undefined &&
          !normalized.startsWith(`${options.owner.toLowerCase()}/`)
        )
          continue;
        if (
          options?.repo !== undefined &&
          normalized !== `${options.owner}/${options.repo}`.toLowerCase()
        )
          continue;
        items.push({ ...map(raw), repository });
      }
      const result = buildPageResult({ items, headers }, (item) => item);
      if (page * perPage >= GITHUB_SEARCH_RESULT_LIMIT) {
        result.hasNextPage = false;
        delete result.nextPage;
      }
      return {
        ...result,
        totalCount: data?.total_count,
        incomplete:
          (data?.incomplete_results ?? false) ||
          (data?.total_count ?? 0) > GITHUB_SEARCH_RESULT_LIMIT ||
          items.length !== rawItems.length,
        resultLimit: GITHUB_SEARCH_RESULT_LIMIT,
      };
    } catch (error) {
      if (error instanceof FetchError && (error.status === 404 || error.status === 405)) {
        throw new ForgesError(
          `Global ${kind} search is not supported by this GitHub-compatible host`,
          { status: 501, platform: "github", originalError: error },
        );
      }
      throw normalizeError(error, "github");
    }
  }

  protected override async searchPullRequests(
    repository: RepoRef,
    request: WithPage<ListOptions> & { query: string },
  ): Promise<NumberedSearchPage<PullRequestSearchItem>> {
    return this.#followRename(repository, (renamed) =>
      this.#searchPullRequestsIn(renamed ?? repository, request),
    );
  }

  async #searchPullRequestsIn(
    { owner, repo }: RepoRef,
    { query: searchQuery, ...options }: WithPage<ListOptions> & { query: string },
  ): Promise<NumberedSearchPage<PullRequestSearchItem>> {
    try {
      const encodedOwner = encodePathSegment(owner, "Owner");
      const encodedRepo = encodePathSegment(repo, "Repository name");
      const qualifiers = [`repo:${owner}/${repo}`, "is:pr"];
      if (options?.state && options.state !== "all") qualifiers.push(`is:${options.state}`);

      const query: Record<string, string> = {
        q: `${searchQuery} ${qualifiers.join(" ")}`,
      };
      if (options?.page) query.page = String(options.page);
      if (options?.perPage) query.per_page = String(options.perPage);

      const { data, headers } = await rawFetch<GitHubIssueSearchResponse>(this.client, {
        url: "/search/issues",
        query,
      });
      const expectedRepositoryPath = `/repos/${encodedOwner}/${encodedRepo}`.toLowerCase();
      const rawPullRequests = data?.items ?? [];
      const scopedPullRequests = rawPullRequests.filter((pullRequest) => {
        if (pullRequest.pull_request === undefined) return false;
        if (options?.state && options.state !== "all" && pullRequest.state !== options.state)
          return false;
        if (!pullRequest.repository_url) return false;
        try {
          return new URL(pullRequest.repository_url).pathname
            .toLowerCase()
            .endsWith(expectedRepositoryPath);
        } catch {
          return false;
        }
      });

      return {
        ...buildPageResult({ items: scopedPullRequests, headers }, (raw) =>
          this.mapPullRequestSearchItem(raw),
        ),
        incomplete:
          (data?.incomplete_results ?? false) ||
          scopedPullRequests.length !== rawPullRequests.length,
      };
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override async getPullRequest(pull: IssueRef): Promise<PullRequest> {
    return this.mapPullRequest(await this.readPullRequest(pull));
  }

  private async readPullRequest({
    owner,
    repo,
    number: prNumber,
  }: IssueRef): Promise<GitHubPullRequest> {
    try {
      return await this.client<GitHubPullRequest>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/${encodePathSegment(prNumber, "Number")}`,
      );
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /**
   * Only GraphQL knows which issues a pull request closes. GitBucket serves no
   * GraphQL, so there the answer is unknown rather than an error.
   */
  protected override async listClosingIssues({
    owner,
    repo,
    number: prNumber,
  }: IssueRef): Promise<ClosingIssue[] | null> {
    try {
      const issues: ClosingIssue[] = [];
      let cursor: string | null = null;
      for (;;) {
        const data: GitHubGraphQLClosingIssuesData = await this.graphql(CLOSING_ISSUES_QUERY, {
          owner,
          name: repo,
          number: prNumber,
          after: cursor,
        });
        const pullRequest = data.repository?.pullRequest;
        if (!pullRequest) {
          throw new NotFoundError(`Resource not found: pull request ${owner}/${repo}#${prNumber}`, {
            platform: "github",
          });
        }
        const connection = pullRequest.closingIssuesReferences;
        for (const node of presentGraphQLNodes(connection.nodes)) {
          issues.push({
            number: node.number,
            title: node.title,
            state: node.state === "CLOSED" ? "closed" : "open",
            url: node.url,
          });
        }
        const endCursor = connection.pageInfo.endCursor;
        if (!connection.pageInfo.hasNextPage || !endCursor || endCursor === cursor) break;
        cursor = endCursor;
      }
      return issues;
    } catch (error) {
      if (
        error instanceof ForgesError &&
        error.originalError instanceof FetchError &&
        (error.originalError.status === 404 || error.originalError.status === 405)
      ) {
        return null;
      }
      throw normalizeError(error, "github");
    }
  }

  protected override async createPullRequest(
    { owner, repo }: RepoRef,
    input: CreatePullRequestInput,
  ): Promise<PullRequest> {
    try {
      const data = await this.client<GitHubPullRequest>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls`,
        {
          method: "POST",
          body: {
            title: input.title,
            body: input.body,
            head: input.sourceBranch,
            base: input.targetBranch,
            draft: input.draft,
          },
        },
      );
      if (!input.assignees?.length) {
        return this.mapPullRequest(data);
      }

      const assigned = await this.assignCreatedPullRequest(
        { owner, repo, number: data.number },
        input.assignees,
      );
      const pullRequest = this.mapPullRequest({
        ...data,
        assignees: assigned.assignees ?? data.assignees,
      });
      return assigned.error === undefined
        ? pullRequest
        : { ...pullRequest, assignmentError: assigned.error };
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** Tries the assignment twice. A silent 201 drop outranks a later failure as the reason. */
  private async assignCreatedPullRequest(
    pull: IssueRef,
    logins: string[],
  ): Promise<{ assignees?: Array<{ login: string }> | null; error?: string }> {
    let assignees: Array<{ login: string }> | null | undefined;
    let dropped: string | undefined;
    let failed = "";
    for (const wait of [0, ASSIGNMENT_RETRY_DELAY]) {
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        ({ assignees } = await this.client<GitHubIssue>(`${issuePath(pull)}/assignees`, {
          method: "POST",
          body: { assignees: logins },
        }));
        const assigned = new Set((assignees ?? []).map(({ login }) => login.toLowerCase()));
        const missing = logins.filter((login) => !assigned.has(login.toLowerCase()));
        if (missing.length === 0) return { assignees };
        dropped =
          "GitHub answered 201 without assigning them, which it does when the account lacks push access or a login is not one it can assign";
      } catch (failure) {
        failed = normalizeError(failure, "github").message;
      }
    }
    return { assignees, error: dropped ?? failed };
  }

  /**
   * Title, body and state go through the pull request; assignees and labels only
   * through its issue, which the add and remove endpoints change without
   * touching the rest. The pull request is read or patched first, so an issue
   * number never gets its assignees or labels changed by mistake, and read again
   * after the issue writes so the result shows them.
   */
  protected override async updatePullRequest(
    { owner, repo, number: prNumber }: IssueRef,
    input: UpdatePullRequestInput,
  ): Promise<PullRequest> {
    try {
      const repository = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`;
      const pullPath = `${repository}/pulls/${encodePathSegment(prNumber, "Number")}`;
      const issuePath = `${repository}/issues/${encodePathSegment(prNumber, "Number")}`;
      const removedLabelPaths = this.removedLabelPaths(issuePath, input.removeLabels);
      const fields = { title: input.title, body: input.body, state: input.state };
      const patched = Object.values(fields).some((value) => value !== undefined);
      let data = await this.client<GitHubPullRequest>(
        pullPath,
        patched ? { method: "PATCH", body: fields } : {},
      );

      const issueWrites = await this.writeIssueLists({ issuePath, removedLabelPaths }, input);
      if (issueWrites) data = await this.client<GitHubPullRequest>(pullPath);
      return this.mapPullRequest(data);
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override async markPullRequestReady(pull: IssueRef): Promise<PullRequest> {
    const current = await this.readPullRequest(pull);
    if (current.draft === false) return this.mapPullRequest(current);
    if (!current.node_id) {
      throw new ForgesError("GitHub returned no node ID for the pull request", {
        platform: "github",
      });
    }
    try {
      const data = await this.graphql<{
        markPullRequestReadyForReview: { pullRequest: { isDraft: boolean } | null } | null;
      }>(
        `mutation MarkReady($id: ID!) {
          markPullRequestReadyForReview(input: { pullRequestId: $id }) {
            pullRequest { isDraft }
          }
        }`,
        { id: current.node_id },
      );
      if (data.markPullRequestReadyForReview?.pullRequest?.isDraft !== false) {
        throw new ForgesError("GitHub did not confirm the pull request is ready for review", {
          platform: "github",
        });
      }
    } catch (error) {
      throw normalizeError(error, "github");
    }
    let updated: PullRequest;
    try {
      updated = await this.getPullRequest(pull);
    } catch (error) {
      throw new ForgesError("GitHub marked the pull request ready, but the follow-up read failed", {
        platform: "github",
        originalError: normalizeError(error, "github"),
      });
    }
    if (updated.draft) {
      throw new ForgesError("GitHub marked the pull request ready, but it still reads as a draft", {
        platform: "github",
      });
    }
    return updated;
  }

  /** The merge answers with the new commit only, so the pull request is read again. */
  protected override async mergePullRequest(
    { owner, repo, number: prNumber }: IssueRef,
    input: MergePullRequestInput,
  ): Promise<PullRequest> {
    let pullPath: string;
    try {
      pullPath = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/${encodePathSegment(prNumber, "Number")}`;
      await this.client(`${pullPath}/merge`, {
        method: "PUT",
        body: {
          merge_method: input.method,
          sha: input.headSha,
          commit_title: input.title,
          commit_message: input.message,
        },
      });
    } catch (error) {
      throw normalizeMergeError(error, {
        platform: "github",
        pinnedHead: input.headSha !== undefined,
      });
    }
    try {
      return this.mapPullRequest(await this.client<GitHubPullRequest>(pullPath));
    } catch (error) {
      throw normalizeMergedReadError(error, "github");
    }
  }

  /**
   * Title, body, state and type go out in one PATCH, assignees, labels and
   * fields through the add and remove endpoints, which leave the rest alone.
   * The issue is read first, because this route answers for a pull request
   * number too, and read again after those writes so the result shows them.
   */
  protected override async updateIssue(
    { owner, repo, number: issueNumber }: IssueRef,
    input: UpdateIssueInput,
  ): Promise<Issue> {
    try {
      const issuePath = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues/${encodePathSegment(issueNumber, "Number")}`;
      const removedLabelPaths = this.removedLabelPaths(issuePath, input.removeLabels);
      const metadata = await this.resolveIssueMetadata({ owner, repo }, input);
      let data = await this.client<GitHubIssue>(issuePath);
      if (data.pull_request !== undefined) {
        throw wrongIssueKind({ number: issueNumber, pullRequest: false }, "github");
      }
      const fields = {
        title: input.title,
        body: input.body,
        state: input.state,
        type: input.clearType === true ? null : metadata.type,
      };
      if (Object.values(fields).some((value) => value !== undefined)) {
        data = await this.client<GitHubIssue>(issuePath, { method: "PATCH", body: fields });
      }

      const listsWritten = await this.writeIssueLists({ issuePath, removedLabelPaths }, input);
      if ((await this.writeIssueFields(issuePath, metadata)) || listsWritten) {
        data = await this.client<GitHubIssue>(issuePath);
      }
      return this.mapIssue(data);
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** Every label path is built before the first write, so a bad name changes nothing. */
  private removedLabelPaths(issuePath: string, labels: readonly string[] = []): string[] {
    return labels.map((label) => {
      if (label === "." || label === "..") {
        throw new ForgesError(`GitHub has no route to remove the label "${label}"`, {
          status: 400,
          platform: "github",
        });
      }
      return `${issuePath}/labels/${encodeLabelPathSegment(label)}`;
    });
  }

  /**
   * Adds and removes assignees and labels through the issue endpoints, which
   * leave the others alone. Resolves to whether anything was written.
   */
  private async writeIssueLists(
    {
      issuePath,
      removedLabelPaths,
    }: Readonly<{ issuePath: string; removedLabelPaths: readonly string[] }>,
    input: UpdateIssueInput,
  ): Promise<boolean> {
    let written = false;
    if (input.addAssignees?.length) {
      await this.client(`${issuePath}/assignees`, {
        method: "POST",
        body: { assignees: input.addAssignees },
      });
      written = true;
    }
    if (input.removeAssignees?.length) {
      await this.client(`${issuePath}/assignees`, {
        method: "DELETE",
        body: { assignees: input.removeAssignees },
      });
      written = true;
    }
    if (input.addLabels?.length) {
      await this.client(`${issuePath}/labels`, {
        method: "POST",
        body: { labels: input.addLabels },
      });
      written = true;
    }
    for (const labelPath of removedLabelPaths) {
      try {
        await this.client(labelPath, { method: "DELETE" });
      } catch (error) {
        // The item was just read, so a 404 here is a label it does not carry.
        if (!(error instanceof FetchError && error.status === 404)) throw error;
      }
      written = true;
    }
    return written;
  }

  // --- Comments ---

  /**
   * GitHub keys discussion comments by id alone, so the endpoint cannot scope
   * the read. The returned issue_url is checked against the requested number
   * instead, so a comment from another issue answers 404 like it does on
   * GitLab. A payload without issue_url, which GitBucket may serve, skips the
   * check rather than failing reads that worked before.
   */
  protected override async getIssueComment(
    issue: IssueRef,
    { commentId }: { commentId: string },
  ): Promise<Comment> {
    return this.mapComment(await this.#fetchIssueComment(issue, commentId));
  }

  /** Without issue_url the read proves nothing, so a write falls back to the issue's own list. */
  protected override async readCommentToWrite(
    home: Readonly<IssueRef & { kind: "issue" | "pull_request" }>,
    comment: { commentId: string },
  ): Promise<Comment> {
    const data = await this.#fetchIssueComment(home, comment.commentId);
    return data.issue_url ? this.mapComment(data) : super.readCommentToWrite(home, comment);
  }

  async #fetchIssueComment(
    { owner, repo, number }: IssueRef,
    commentId: string,
  ): Promise<GitHubComment> {
    try {
      const data = await this.client<GitHubComment>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues/comments/${encodePathSegment(commentId, "Comment id")}`,
      );
      if (data.issue_url && !data.issue_url.endsWith(`/issues/${number}`)) {
        throw new NotFoundError(`Comment not found: ${commentId}`, { platform: "github" });
      }
      return data;
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** Pull-request discussion comments live on the issues endpoint too. */
  protected override async getPullRequestComment(
    pull: IssueRef,
    comment: { commentId: string },
  ): Promise<Comment> {
    return this.getIssueComment(pull, comment);
  }

  protected override async createIssueComment(
    { owner, repo, number }: IssueRef,
    input: CreateCommentInput,
  ): Promise<Comment> {
    try {
      const data = await this.client<GitHubComment>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues/${encodePathSegment(number, "Number")}/comments`,
        { method: "POST", body: { body: input.body } },
      );
      return this.mapComment(data);
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** A pull-request conversation comment is posted through its issue as well. */
  protected override async createPullRequestComment(
    pull: IssueRef,
    input: CreateCommentInput,
  ): Promise<Comment> {
    return this.createIssueComment(pull, input);
  }

  // --- Reactions ---

  protected override async listIssueReactions(
    issue: IssueRef,
    options?: WithPage<ListReactionOptions>,
  ): Promise<NumberedPage<Reaction>> {
    return this.listReactions({ ...issue, pullRequest: false }, options);
  }

  /** Pull requests take reactions on the issue routes too. */
  protected override async listPullRequestReactions(
    pull: IssueRef,
    options?: WithPage<ListReactionOptions>,
  ): Promise<NumberedPage<Reaction>> {
    return this.listReactions({ ...pull, pullRequest: true }, options);
  }

  /** Routes take either kind and a comment ignores its issue; checks win over the reaction 404. */
  private async listReactions(
    target: KindedIssue,
    options?: WithPage<ListReactionOptions>,
  ): Promise<NumberedPage<Reaction>> {
    const { owner, repo, number } = target;
    try {
      const query: Record<string, string> = {};
      if (options?.page) query.page = String(options.page);
      if (options?.perPage) query.per_page = String(options.perPage);

      const base = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues`;
      const commentId = options?.commentId;
      const [read, ...checks] = await Promise.allSettled([
        rawFetch<GitHubReaction[]>(this.client, {
          url:
            commentId === undefined
              ? `${base}/${encodePathSegment(number, "Number")}/reactions`
              : `${base}/comments/${encodePathSegment(commentId, "Comment id")}/reactions`,
          query,
        }),
        this.assertIssueKind(target),
        commentId === undefined ? undefined : this.getIssueComment(target, { commentId }),
      ]);
      const failed = checks.find((check) => check.status === "rejected");
      if (failed) throw failed.reason;
      if (read.status === "rejected") throw read.reason;
      const { data, headers } = read.value;
      return buildPageResult({ items: data ?? [], headers }, (raw) => ({
        content: raw.content,
        user: { login: raw.user?.login ?? "" },
        createdAt: raw.created_at,
      }));
    } catch (error) {
      if (
        error instanceof FetchError &&
        error.status === 404 &&
        !(await this.isGitHubHost(owner, repo))
      ) {
        throw new ForgesError("Reactions are not supported by this GitHub-compatible host", {
          status: 501,
          platform: "github",
          originalError: error,
        });
      }
      throw normalizeError(error, "github");
    }
  }

  protected override listSubIssues(
    issue: IssueRef,
    options?: WithPage<ListCommentOptions>,
  ): Promise<NumberedPage<SubIssue>> {
    return this.#relatedIssues(issue, { ...options, route: "sub_issues" });
  }

  protected override listIssueDependencies(
    issue: IssueRef,
    options?: WithPage<ListIssueDependenciesOptions>,
  ): Promise<NumberedPage<IssueDependency>> {
    const { direction = "blocked_by", ...page } = options ?? {};
    return this.#relatedIssues(issue, { ...page, route: `dependencies/${direction}` });
  }

  async #relatedIssues(
    issue: IssueRef,
    {
      page,
      perPage,
      route,
    }: Readonly<{
      page?: number;
      perPage?: number;
      route: "sub_issues" | "dependencies/blocked_by" | "dependencies/blocking";
    }>,
  ): Promise<NumberedPage<IssueDependency>> {
    const query: Record<string, string> = {};
    if (page) query.page = String(page);
    if (perPage) query.per_page = String(perPage);
    const [read, kind] = await Promise.allSettled([
      rawFetch<GitHubIssue[]>(this.client, { url: `${issuePath(issue)}/${route}`, query }),
      this.assertIssueKind({ ...issue, pullRequest: false }),
    ]);
    if (kind.status === "rejected") throw kind.reason;
    if (read.status === "rejected") {
      const feature = route === "sub_issues" ? "Sub-issues" : "Issue dependencies";
      throw await this.#relationError(issue, { feature, error: read.reason });
    }
    const { data, headers } = read.value;
    return buildPageResult({ items: data ?? [], headers }, (raw) => {
      const repository = repositoryFromApiUrl(raw.repository_url);
      if (repository === undefined && route !== "sub_issues") {
        throw new ForgesError(`GitHub omitted the repository for dependency #${raw.number}`, {
          status: 502,
          platform: "github",
        });
      }
      return { ...this.mapIssue(raw), repository: repository ?? `${issue.owner}/${issue.repo}` };
    });
  }

  protected override async addSubIssue(issue: IssueRef, input: AddSubIssueInput): Promise<Issue> {
    const subIssueId = await this.subIssueId(issue, input);
    try {
      const data = await this.client<GitHubIssue>(`${issuePath(issue)}/sub_issues`, {
        method: "POST",
        body: {
          sub_issue_id: subIssueId,
          ...(input.replaceParent ? { replace_parent: true } : {}),
        },
      });
      return this.mapIssue(data);
    } catch (error) {
      throw await this.#relationError(issue, { feature: "Sub-issues", error });
    }
  }

  protected override async removeSubIssue(issue: IssueRef, input: SubIssueInput): Promise<Issue> {
    const subIssueId = await this.subIssueId(issue, input);
    try {
      const data = await this.client<GitHubIssue>(`${issuePath(issue)}/sub_issue`, {
        method: "DELETE",
        body: { sub_issue_id: subIssueId },
      });
      return this.mapIssue(data);
    } catch (error) {
      throw await this.#relationError(issue, { feature: "Sub-issues", error });
    }
  }

  protected override addIssueDependency(
    issue: IssueRef,
    blocker: IssueDependencyInput,
  ): Promise<Issue> {
    return this.#changeDependency(issue, { blocker, method: "POST" });
  }

  protected override removeIssueDependency(
    issue: IssueRef,
    blocker: IssueDependencyInput,
  ): Promise<Issue> {
    return this.#changeDependency(issue, { blocker, method: "DELETE" });
  }

  async #changeDependency(
    issue: IssueRef,
    { blocker, method }: Readonly<{ blocker: IssueDependencyInput; method: "POST" | "DELETE" }>,
  ): Promise<Issue> {
    const { signal } = blocker;
    const url = `${issuePath(issue)}/dependencies/blocked_by`;
    const [target, { id }] = await Promise.all([
      this.#readIssue(issue, signal),
      this.#readIssue(blocker, signal),
    ]);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new ForgesError("GitHub returned an invalid blocker id", {
        status: 502,
        platform: "github",
      });
    }
    if (target.id === id) {
      throw new ForgesError(`Issue ${issue.number} cannot block itself`, {
        status: 400,
        platform: "github",
      });
    }
    let data: GitHubIssue;
    try {
      if (
        method === "POST" &&
        target.issue_dependencies_summary?.total_blocked_by !== 0 &&
        (await this.#hasBlocker(url, { id, signal }))
      ) {
        throw new ForgesError(BLOCKER_LINKED, { status: 422, platform: "github" });
      }
      signal?.throwIfAborted();
      data =
        method === "POST"
          ? await this.#postBlocker(url, id)
          : await this.client<GitHubIssue>(`${url}/${id}`, { method });
    } catch (error) {
      throw await this.#relationError(issue, { feature: "Issue dependencies", error });
    }

    // Both ends can have the same issue number.
    if (data.id === target.id) return this.mapIssue(data);
    return this.getIssue(issue).catch((error: unknown) => {
      throw withHint(
        normalizeError(error, "github"),
        "GitHub accepted the link change, but reading the blocked issue failed. Check the link before retrying.",
      );
    });
  }

  async #postBlocker(url: string, id: number): Promise<GitHubIssue> {
    try {
      return await this.client<GitHubIssue>(url, { method: "POST", body: { issue_id: id } });
    } catch (error) {
      if (!(error instanceof FetchError) || error.status !== 422) throw error;
      const failure = normalizeError(error, "github");
      // Another writer may have added this link since the first read.
      const linked = await this.#hasBlocker(url, { id }).catch(() => {
        throw withHint(failure, "Check whether the blocker is already linked before retrying.");
      });
      throw linked ? withHint(failure, BLOCKER_LINKED) : failure;
    }
  }

  /** Closed blockers still own their links. */
  async #hasBlocker(
    url: string,
    { id, signal }: Readonly<{ id: number; signal?: AbortSignal }>,
  ): Promise<boolean> {
    let page = 1;
    for (;;) {
      signal?.throwIfAborted();
      const { data, headers } = await rawFetch<GitHubIssue[]>(this.client, {
        url,
        query: { page: String(page), per_page: "100" },
        signal,
      });
      if (!data) {
        throw new ForgesError("GitHub omitted the blocker list", {
          status: 502,
          platform: "github",
        });
      }
      if (data.some((row) => row.id === id)) return true;
      const { hasNextPage, nextPage = page + 1 } = paginationFromLink(headers);
      if (!hasNextPage) return false;
      if (data.length === 0 || nextPage <= page) {
        throw new ForgesError("GitHub repeated a page of blockers", {
          status: 502,
          platform: "github",
        });
      }
      page = nextPage;
    }
  }

  /** GitBucket and the like serve no GraphQL, where GitHub moves issues. */
  protected override async transferIssue(issue: IssueRef, target: RepoRef): Promise<Issue> {
    if (!(await this.isGitHubHost(issue.owner, issue.repo))) {
      throw new ForgesError("Transferring issues is not supported by this GitHub-compatible host", {
        status: 501,
        platform: "github",
      });
    }
    return super.transferIssue(issue, target);
  }

  /** GitHub links children by REST id, and a pull request is no parent, so both get read first. */
  private async subIssueId(issue: IssueRef, input: SubIssueInput): Promise<number> {
    const [child] = await Promise.all([
      this.getIssue({ ...issue, number: input.subIssue }),
      this.assertIssueKind({ ...issue, pullRequest: false }),
    ]);
    return Number(child.id);
  }

  /** A missing route says nothing about the issue. */
  async #relationError(
    issue: IssueRef,
    { feature, error }: Readonly<{ feature: string; error: unknown }>,
  ): Promise<ForgesError> {
    if (
      error instanceof FetchError &&
      error.status === 404 &&
      !(await this.isGitHubHost(issue.owner, issue.repo))
    ) {
      return new ForgesError(`${feature} are not supported by this GitHub-compatible host`, {
        status: 501,
        platform: "github",
        originalError: error,
      });
    }
    return normalizeError(error, "github");
  }

  /** An issue read tells the kinds apart, so the wrong one is a 404 as on GitLab. */
  private async assertIssueKind({ owner, repo, number, pullRequest }: KindedIssue): Promise<void> {
    let issue: { pull_request?: unknown };
    try {
      issue = await this.client<{ pull_request?: unknown }>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues/${encodePathSegment(number, "Number")}`,
      );
    } catch (error) {
      throw normalizeError(error, "github");
    }
    if ((issue.pull_request !== undefined) !== pullRequest) {
      throw wrongIssueKind({ number, pullRequest }, "github");
    }
  }

  // --- Users ---

  // --- Threads ---

  protected override async listThreads(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListThreadOptions>,
  ): Promise<NumberedPage<Thread>> {
    try {
      const perPage = options?.perPage ?? 30;
      const page = options?.page ?? 1;
      const skip = (page - 1) * perPage;
      const matched: Thread[] = [];
      let cursor: string | undefined;
      let hasMore = true;

      // Scan one match past the page: with a state filter, a full page says
      // nothing about whether any later thread still matches.
      while (hasMore && matched.length <= skip + perPage) {
        const data = await this.graphql<GitHubGraphQLThreadListData>(LIST_THREADS_QUERY, {
          owner,
          name: repo,
          number,
          first: 50,
          after: cursor ?? null,
          commentsAfter: null,
        });
        const pullRequest = data.repository?.pullRequest;
        if (!pullRequest) {
          throw new NotFoundError(`Resource not found: pull request ${owner}/${repo}#${number}`, {
            platform: "github",
          });
        }
        const connection = pullRequest.reviewThreads;
        for (const node of presentGraphQLNodes(connection.nodes)) {
          const thread = this.mapThread(await this.completeThreadComments(node));
          if (this.filterThreadsByState([thread], options?.state).length > 0) {
            matched.push(thread);
          }
        }
        const endCursor = connection.pageInfo.endCursor;
        hasMore =
          connection.pageInfo.hasNextPage &&
          endCursor !== null &&
          endCursor !== "" &&
          endCursor !== cursor;
        cursor = endCursor ?? undefined;
      }

      const items = matched.slice(skip, skip + perPage);
      const hasNextPage = matched.length > skip + perPage;
      return {
        items,
        hasNextPage,
        nextPage: hasNextPage ? page + 1 : undefined,
      };
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override async getThread(
    { owner, repo, number }: IssueRef,
    { threadId }: { threadId: string },
  ): Promise<Thread> {
    try {
      const data = await this.graphql<GitHubGraphQLThreadNodeData>(GET_THREAD_QUERY, {
        id: threadId,
        commentsAfter: null,
      });
      if (!data.node || !threadMatchesPullRequest(data.node.pullRequest, { owner, repo, number })) {
        throw new NotFoundError(
          `Resource not found: thread ${threadId} on ${owner}/${repo}#${number}`,
          { platform: "github" },
        );
      }
      return this.mapThread(await this.completeThreadComments(data.node));
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override async replyToThread(
    { owner, repo, number }: IssueRef,
    { threadId, ...input }: ReplyThreadInput & { threadId: string },
  ): Promise<ThreadComment> {
    try {
      // The reply target is always derived from the thread: a caller-supplied
      // comment id could point at another thread on the same pull request.
      const commentId = await this.rootCommentId({ owner, repo, number, threadId });
      const data = await this.client<GitHubReviewComment>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/${encodePathSegment(number, "Number")}/comments/${encodePathSegment(commentId, "Comment id")}/replies`,
        {
          method: "POST",
          body: { body: input.body },
        },
      );
      return reviewThreadComment(data);
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  /** Review comments sit on their own route, apart from the issue comments the conversation edits. */
  protected override async updateThreadComment(
    pull: IssueRef,
    { commentId, body }: UpdateCommentInput & { threadId: string; commentId: string },
  ): Promise<ThreadComment> {
    try {
      const data = await this.client<GitHubReviewComment>(reviewCommentPath(pull, commentId), {
        method: "PATCH",
        body: { body },
      });
      return reviewThreadComment(data);
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override async deleteThreadComment(
    pull: IssueRef,
    { commentId }: { threadId: string; commentId: string },
  ): Promise<void> {
    try {
      await this.client(reviewCommentPath(pull, commentId), { method: "DELETE" });
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  protected override async resolveThread(
    pull: IssueRef,
    { threadId }: { threadId: string },
  ): Promise<Thread> {
    return this.mutateThread(
      { ...pull, threadId },
      { query: RESOLVE_THREAD_MUTATION, field: "resolveReviewThread" },
    );
  }

  protected override async unresolveThread(
    pull: IssueRef,
    { threadId }: { threadId: string },
  ): Promise<Thread> {
    return this.mutateThread(
      { ...pull, threadId },
      { query: UNRESOLVE_THREAD_MUTATION, field: "unresolveReviewThread" },
    );
  }

  private async mutateThread(
    target: ReviewThreadRef,
    {
      query,
      field,
    }: Readonly<{ query: string; field: "resolveReviewThread" | "unresolveReviewThread" }>,
  ): Promise<Thread> {
    const { owner, repo, number, threadId } = target;
    try {
      await this.assertThreadScope(target);

      const data = await this.graphql<GitHubGraphQLThreadMutationData>(query, {
        id: threadId,
        commentsAfter: null,
      });
      const thread = data[field]?.thread;
      if (!thread) {
        throw new NotFoundError(
          `Resource not found: thread ${threadId} on ${owner}/${repo}#${number}`,
          { platform: "github" },
        );
      }
      return this.mapThread(await this.completeThreadComments(thread));
    } catch (error) {
      throw normalizeError(error, "github");
    }
  }

  private async assertThreadScope({
    owner,
    repo,
    number,
    threadId,
  }: ReviewThreadRef): Promise<void> {
    const data = await this.graphql<GitHubGraphQLThreadScopeData>(THREAD_SCOPE_QUERY, {
      id: threadId,
    });
    if (!threadMatchesPullRequest(data.node?.pullRequest, { owner, repo, number })) {
      throw new NotFoundError(
        `Resource not found: thread ${threadId} on ${owner}/${repo}#${number}`,
        { platform: "github" },
      );
    }
  }

  private async rootCommentId({ threadId, ...pull }: ReviewThreadRef): Promise<string> {
    const thread = await this.getThread(pull, { threadId });

    const commentId = thread.comments[0]?.id;
    if (!commentId) {
      throw new ForgesError(`Review thread ${threadId} has no comment id to reply to`, {
        platform: "github",
      });
    }
    return commentId;
  }

  private async completeThreadComments(
    thread: GitHubGraphQLReviewThread,
  ): Promise<GitHubGraphQLReviewThread> {
    const nodes = presentGraphQLNodes(thread.comments.nodes);
    let cursor = thread.comments.pageInfo.endCursor;
    let hasNextPage = thread.comments.pageInfo.hasNextPage;
    while (hasNextPage && cursor) {
      const data = await this.graphql<GitHubGraphQLThreadNodeData>(GET_THREAD_QUERY, {
        id: thread.id,
        commentsAfter: cursor,
      });
      const connection = data.node?.comments;
      if (!connection) {
        break;
      }
      nodes.push(...presentGraphQLNodes(connection.nodes));
      const nextCursor = connection.pageInfo.endCursor;
      if (!nextCursor || nextCursor === cursor) {
        break;
      }
      hasNextPage = connection.pageInfo.hasNextPage;
      cursor = nextCursor;
    }
    return {
      ...thread,
      comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
    };
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const url = githubGraphqlUrl(this.restBaseURL);
    let response: GitHubGraphQLResponse<T>;
    try {
      response = await this.client<GitHubGraphQLResponse<T>>(url, {
        method: "POST",
        body: { query, variables },
      });
    } catch (error) {
      // GitBucket serves GitHub REST v3 but no GraphQL, so the endpoint is absent.
      if (error instanceof FetchError && (error.status === 404 || error.status === 405)) {
        throw new ForgesError(
          `This operation needs the GitHub GraphQL API, which ${url} does not serve. Hosts such as GitBucket only support REST.`,
          { status: error.status, platform: "github", originalError: error },
        );
      }
      throw error;
    }
    const firstError = response.errors?.[0];
    if (firstError) {
      if (firstError.type === "NOT_FOUND") {
        throw new NotFoundError(`Resource not found: ${firstError.message}`, {
          platform: "github",
        });
      }
      throw new ForgesError(firstError.message, { platform: "github" });
    }
    if (response.data === undefined || response.data === null) {
      throw new ForgesError("GitHub GraphQL returned no data", { platform: "github" });
    }
    return response.data;
  }
}

/** Enough of a check run's summary for a build link, not its whole report. */
const CHECK_SUMMARY_MAX_LINES = 12;
const CHECK_SUMMARY_MAX_CHARS = 2000;

/** A title that says more than the name, then the start of the summary. */
function checkRunSummary(raw: GitHubCheckRun): string {
  const title = raw.output?.title?.trim() ?? "";
  const summary = raw.output?.summary?.trim() ?? "";
  return [title === raw.name ? "" : title, summary]
    .filter((part) => part !== "")
    .join("\n")
    .split("\n")
    .slice(0, CHECK_SUMMARY_MAX_LINES)
    .join("\n")
    .slice(0, CHECK_SUMMARY_MAX_CHARS);
}

function externalCheckLogMessage(run: GitHubCheckRun, jobId: string): string {
  const app = run.app?.slug ? ` from ${run.app.slug}` : "";
  const details = run.details_url || run.html_url;
  return `Job ${jobId} is not a GitHub Actions job: it is the check run "${run.name}"${app}, which keeps no log on GitHub. Its summary comes with the check rows; details: ${details}`;
}
