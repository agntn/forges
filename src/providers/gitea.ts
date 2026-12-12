/**
 * Gitea/Forgejo provider implementation
 * API v1 - similar to GitHub but with key differences:
 * - Base path: /api/v1
 * - Pagination uses `limit` param instead of `per_page`
 * - Some fields may be null where GitHub returns empty strings
 */

import { Buffer } from "node:buffer";
import type { ForgeProvider as Forge } from "forges";
import { forgejo } from "forges/forgejo";
import { gitea } from "forges/gitea";
import { versionAtLeast } from "forges/kit";

import {
  commitTag,
  ForgeBackedProvider,
  type CommitTag,
  type ForgeOptions,
  type KindedIssue,
  type ReviewThreadRef,
  wrongIssueKind,
} from "./forge.ts";
import { issueReferenceSource, type ReferenceSource } from "./forge-model.ts";

import { rawFetch } from "../http.ts";
import { buildPageResult, parseLinkHeader, slicePage } from "../pagination.ts";
import {
  FetchError,
  ForgesError,
  normalizeError,
  normalizeMergeError,
  normalizeMergedReadError,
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
import {
  type ContinuedPage,
  type Numbered,
  type NumberedPage,
  type NumberedSearchPage,
  type Positioned,
  type WithPage,
  type ProviderRawTypes,
  type RepositoryTreeRequest,
  type RepositoryTreeSlice,
} from "../provider.ts";
import { mapBooleanRepositoryPermission } from "../repository-access.ts";
import { knownMergeMethod, mergeSettings } from "../repository-merge.ts";
import { repositoryTimes } from "../repository-times.ts";
import type {
  RepositoryContents,
  RepositoryContentsOptions,
  ProviderConfig,
  RepoRef,
  Repository,
  CiJob,
  CiJobLog,
  CiJobLogOptions,
  CiRun,
  Commit,
  CommitComparison,
  CommitPatch,
  CommitPatchFile,
  CommitPatchOptions,
  CommitSummary,
  CompareCommitsOptions,
  ContributionTemplateKind,
  ContributionTemplateSummary,
  Issue,
  IssueRef,
  PullRequest,
  PullRequestCheck,
  PullRequestReview,
  PullRequestFile,
  PullRequestSearchItem,
  GlobalPullRequestSearchOptions,
  GlobalPullRequestSearchResult,
  GlobalIssueSearchOptions,
  GlobalIssueSearchResult,
  User,
  Owner,
  ListOptions,
  ListCiJobsOptions,
  ListCommentOptions,
  ListCommitOptions,
  ListPullRequestChecksOptions,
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
  Reaction,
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
import { normalizeCiRunState } from "../ci-run.ts";
import { isPullRequestReview, normalizeReviewState } from "../review.ts";
import { normalizeChangedFileStatus } from "../changed-file.ts";
import { changesAssignees, nextAssignees } from "../update-input.ts";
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
  isCommitSha,
  missingTreeDirectory,
  treeEntry,
  unreadableEntry,
} from "../repository-contents.ts";

// -- Raw Gitea API response types --

interface GiteaContent {
  type: string;
  name: string;
  path: string;
  size?: number;
  content?: string;
  encoding?: string;
}

/** One page of `GET …/git/trees/:sha`; `truncated` only says another page follows. */
interface GiteaTree {
  tree: { path: string; type: string; mode?: string; size?: number }[] | null;
  truncated: boolean;
  total_count: number;
}

interface GiteaIssueTemplate {
  name: string;
  file_name: string;
}

interface GiteaCiRun {
  id: number;
  /** Forgejo only. */
  workflow_id?: string | null;
  /** Gitea only, as `<workflow file>@<ref>`. */
  path?: string | null;
  event?: string | null;
  /** Forgejo only; the `on` trigger that Gitea reports as `event`. */
  trigger_event?: string | null;
  head_branch?: string | null;
  head_sha?: string | null;
  ref?: string | null;
  commit_sha?: string | null;
  prettyref?: string | null;
  event_payload?: string | null;
  status: string;
  conclusion?: string | null;
  html_url?: string | null;
  url?: string | null;
}

interface GiteaCiRunsResponse {
  total_count?: number;
  workflow_runs?: GiteaCiRun[];
}

interface GiteaCiJobsResponse {
  total_count?: number;
  jobs?: ActionsJob[];
}

/** A Forgejo job; only the single-job route of Forgejo 17 lists its steps. */
interface ForgejoActionsJob {
  id: number;
  run_id: number;
  name: string;
  status: string;
  /** Zero until a runner takes the job; Gitea has no such field. */
  task_id: number;
  html_url?: string;
  steps?: {
    number: number;
    name: string;
    status: string;
    started: string | null;
    stopped: string | null;
  }[];
}

function mapForgejoActionsJob(raw: ForgejoActionsJob): CiJob {
  const state = normalizeCiRunState(raw.status);
  const steps = (raw.steps ?? []).map((step) => ({
    number: step.number,
    name: step.name,
    ...normalizeCiRunState(step.status),
    startedAt: step.started ?? null,
    completedAt: step.stopped ?? null,
  }));
  return {
    id: String(raw.id),
    runId: String(raw.run_id),
    name: raw.name,
    ...state,
    startedAt: steps.find((step) => step.startedAt !== null)?.startedAt ?? null,
    completedAt: state.status === "completed" ? (steps.at(-1)?.completedAt ?? null) : null,
    url: raw.html_url ?? "",
    steps,
  };
}

function isForgejoActionsJob(raw: ActionsJob | ForgejoActionsJob): raw is ForgejoActionsJob {
  return "task_id" in raw;
}

/** Forgejo runners and old act_runner name the job up front, newer act_runner a few lines in. */
const FORGEJO_TASK_LINE = /^\S+Z .* received task \d+ of job (.+), (?:be )?triggered by event: /u;
const ACT_RUNNER_JOB_LINE = /^\S+Z Job: (.+)$/mu;
/** act_runner drops the flag from the banner and also reports a cancelled job. */
const FORGEJO_JOB_RESULT = /^\S+Z (?:\u{1F3C1} {2})?Job (succeeded|failed|cancelled)$/u;
const FORGEJO_RUN_ERROR = /^\S+Z Job '.+' failed$/u;
const FORGEJO_JOB_OUTCOMES: Readonly<Record<string, string>> = {
  succeeded: "success",
  failed: "failure",
  cancelled: "cancelled",
};

function forgejoJobName(head: string): string {
  return (FORGEJO_TASK_LINE.exec(head) ?? ACT_RUNNER_JOB_LINE.exec(head))?.[1] ?? "";
}

/** The banner ends the log, or sits just above the run error the runner writes last. */
function forgejoJobResult(log: string): string {
  const lines = log.slice(-2000).trimEnd().split(/\r?\n/u);
  const last = lines.at(-1) ?? "";
  const banner = FORGEJO_RUN_ERROR.test(last) ? (lines.at(-2) ?? "") : last;
  return FORGEJO_JOB_RESULT.exec(banner)?.[1] ?? "";
}

/** Forgejo 16 has no route for one job, so the log has to say which job it was and how it ended. */
function jobFromForgejoLog(jobId: string, log: Readonly<{ text: string; head: string }>): CiJob {
  const result = forgejoJobResult(log.text);
  return {
    id: jobId,
    runId: "",
    name: forgejoJobName(log.head),
    ...normalizeCiRunState(FORGEJO_JOB_OUTCOMES[result] ?? "running"),
    startedAt: null,
    completedAt: null,
    url: "",
    steps: [],
  };
}

interface GiteaCommitStatus {
  id: number;
  context?: string | null;
  status: string;
  target_url?: string | null;
  url?: string | null;
}

interface GiteaCombinedStatus {
  statuses: GiteaCommitStatus[];
}

interface GiteaUser {
  id: number;
  login: string;
  full_name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
  is_admin?: boolean;
  description?: string | null;
  location?: string | null;
  website?: string | null;
  followers_count?: number;
  following_count?: number;
  created?: string;
  html_url?: string | null;
}

interface GiteaOwner {
  login: string;
  avatar_url?: string | null;
}

interface GiteaRepositoryParent {
  full_name: string;
  html_url?: string | null;
}

interface GiteaRepository {
  id: number;
  name: string;
  full_name: string;
  description?: string | null;
  private: boolean;
  default_branch?: string | null;
  html_url?: string | null;
  clone_url?: string | null;
  fork: boolean;
  parent?: GiteaRepositoryParent | null;
  permissions?: {
    admin?: boolean;
    push?: boolean;
    pull?: boolean;
  } | null;
  /** All false with pull requests off. `rebase-merge` and `fast-forward-only` stay out. */
  allow_merge_commits?: boolean | null;
  allow_squash_merge?: boolean | null;
  allow_rebase?: boolean | null;
  default_merge_style?: string | null;
  default_delete_branch_after_merge?: boolean | null;
  owner: GiteaOwner;
  created_at?: string | null;
  updated_at?: string | null;
}

interface GiteaLabel {
  id: number;
  name: string;
}

interface GiteaIssue {
  id: number;
  number: number;
  title: string;
  body?: string | null;
  state: string;
  labels?: GiteaLabel[] | null;
  user: GiteaUser;
  assignees?: GiteaUser[] | null;
  created_at: string;
  updated_at: string;
  html_url?: string | null;
  pull_request?: {
    merged?: boolean;
    draft?: boolean;
  } | null;
  repository?: { full_name?: string | null } | null;
}

interface GiteaPullRequest {
  id: number;
  number: number;
  title: string;
  body?: string | null;
  state: string;
  labels?: GiteaLabel[] | null;
  user: GiteaUser;
  assignees?: GiteaUser[] | null;
  created_at: string;
  updated_at: string;
  html_url?: string | null;
  head?: { ref?: string | null; label?: string | null; sha?: string | null } | null;
  base?: { ref?: string | null; label?: string | null } | null;
  merged?: boolean;
  merged_at?: string | null;
  merged_by?: GiteaUser | null;
  draft?: boolean;
  merge_commit_sha?: string | null;
  mergeable?: boolean;
}

interface GiteaPullRequestFile {
  filename: string;
  status: string;
  additions?: number;
  deletions?: number;
  patch?: string;
}

interface GiteaCommitIdentity {
  name: string;
  email: string;
  date: string;
}

interface GiteaCommit {
  sha: string;
  html_url?: string | null;
  commit: {
    message: string;
    author: GiteaCommitIdentity;
    committer: GiteaCommitIdentity;
  };
  parents?: Array<{ sha: string }>;
  files?: GiteaPullRequestFile[];
}

interface GiteaComparison {
  commits: GiteaCommit[];
}

interface GiteaComment {
  id: number;
  body?: string | null;
  user?: GiteaUser | null;
  html_url?: string | null;
  issue_url?: string | null;
  pull_request_url?: string | null;
  created_at: string;
  updated_at: string;
}

interface GiteaReaction {
  user: { login: string } | null;
  content: string;
  created_at: string;
}

/** Gitea keys every comment, review comments too, by repository and id alone. */
function issueCommentPath({ owner, repo }: RepoRef, commentId: string): string {
  return `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues/comments/${encodePathSegment(commentId, "Comment id")}`;
}

function mapReaction(raw: GiteaReaction): Reaction {
  return {
    content: raw.content,
    user: { login: raw.user?.login ?? "" },
    createdAt: raw.created_at,
  };
}

interface GiteaRelease {
  id: number;
  tag_name: string;
  name?: string | null;
  body?: string | null;
  draft: boolean;
  prerelease: boolean;
  author?: GiteaUser | null;
  created_at: string;
  published_at?: string | null;
  html_url?: string | null;
}

interface GiteaRawTypes extends ProviderRawTypes {
  owner: GiteaOwner;
  repository: GiteaRepository;
  issue: GiteaIssue;
  pullRequest: GiteaPullRequest;
  user: GiteaUser;
  thread: GiteaReviewThread;
  comment: GiteaComment;
}

interface GiteaPullReview {
  id: number;
  user?: GiteaUser | null;
  body?: string | null;
  state?: string | null;
  commit_id?: string | null;
  dismissed?: boolean;
  submitted_at?: string | null;
  html_url?: string | null;
  comments_count?: number;
}

interface GiteaPullReviewComment {
  id: number;
  body: string;
  user?: GiteaUser | null;
  html_url?: string | null;
  created_at: string;
  path?: string | null;
  position?: number | null;
  original_position?: number | null;
  resolver?: GiteaUser | null;
}

interface GiteaReviewThread {
  comments: GiteaPullReviewComment[];
}

function branchName(ref: string | null | undefined): string {
  return ref?.replace(/^refs\/heads\//u, "") ?? "";
}

/** The workflow file, named outright by Forgejo and inside `path` by Gitea. */
function workflowFile(workflowId: string | null | undefined, path: string | null | undefined) {
  return workflowId || /^(.+?\.ya?ml)@/u.exec(path ?? "")?.[1] || null;
}

/** Older Forgejo responses keep the branch only inside the webhook payload. */
function eventPayloadBranch(eventPayload: string | null | undefined): string {
  if (!eventPayload) return "";
  try {
    const payload: unknown = JSON.parse(eventPayload);
    if (typeof payload !== "object" || payload === null) return "";
    const record = payload as Record<string, unknown>;
    const pullRequest = record.pull_request;
    if (typeof pullRequest === "object" && pullRequest !== null) {
      const head = (pullRequest as Record<string, unknown>).head;
      if (typeof head === "object" && head !== null) {
        const ref = (head as Record<string, unknown>).ref;
        if (typeof ref === "string") return branchName(ref);
      }
    }
    return typeof record.ref === "string" ? branchName(record.ref) : "";
  } catch {
    return "";
  }
}

/** Forgejo ignores page and limit on jobs, so the page is cut here unless Link says it paged. */
function forgejoJobsPage(
  { rows, headers }: Readonly<{ rows: ForgejoActionsJob[]; headers: Headers }>,
  { page, perPage }: Readonly<{ page: number; perPage: number }>,
): NumberedPage<CiJob> {
  if (headers.has("Link")) return buildPageResult({ items: rows, headers }, mapForgejoActionsJob);
  return slicePage(rows.map(mapForgejoActionsJob), { page, perPage });
}

/**
 * Build query params for Gitea list endpoints.
 * Uses `limit` instead of `per_page` (key Gitea difference).
 */
function buildListQuery(options?: WithPage<ListOptions>): Record<string, string> {
  const query: Record<string, string> = {};
  if (options?.page) query.page = String(options.page);
  if (options?.perPage) query.limit = String(options.perPage);
  if (options?.state) query.state = options.state;
  return query;
}

// -- Provider --

const PLATFORM = "gitea";
const GITEA_LABEL_PAGE_SIZE = 50;
const MAX_GITEA_LABEL_PAGES = 100;
const MAX_GITEA_DIFF_CHARS = 2_000_000;
const GIT_ESCAPED_BYTES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
};

function decodeQuotedGitPath(value: string): string | null {
  if (!value.startsWith('"') || !value.endsWith('"')) return null;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let index = 1; index < value.length - 1; index += 1) {
    const character = value[index]!;
    if (character !== "\\") {
      bytes.push(...encoder.encode(character));
      continue;
    }
    const escape = value[++index];
    if (escape === undefined) return null;
    const escaped = GIT_ESCAPED_BYTES[escape];
    if (escaped !== undefined) {
      bytes.push(escaped);
      continue;
    }
    if (escape === '"' || escape === "\\") {
      bytes.push(escape.charCodeAt(0));
      continue;
    }
    if (/^[0-7]$/u.test(escape)) {
      let octal = escape;
      while (octal.length < 3 && /^[0-7]$/u.test(value[index + 1] ?? "")) {
        octal += value[++index];
      }
      bytes.push(Number.parseInt(octal, 8));
      continue;
    }
    return null;
  }
  return new TextDecoder().decode(Uint8Array.from(bytes));
}

function diffSectionPath(section: string, candidatePaths: readonly string[]): string | null {
  const headerEnd = section.indexOf("\n");
  const header = section.slice(0, headerEnd === -1 ? section.length : headerEnd);
  const body = header.slice("diff --git ".length);
  if (body.endsWith('"')) {
    const quoteOffsets: number[] = [];
    let escaped = false;
    for (let index = 0; index < body.length; index += 1) {
      const character = body[index]!;
      if (character === '"' && !escaped) quoteOffsets.push(index);
      escaped = character === "\\" && !escaped;
      if (character !== "\\") escaped = false;
    }
    const openingQuote = quoteOffsets.at(-2);
    if (openingQuote === undefined) return null;
    const target = decodeQuotedGitPath(body.slice(openingQuote));
    if (target === null || !target.startsWith("b/")) return null;
    const path = target.slice(2);
    return candidatePaths.includes(path) ? path : null;
  }

  let match: string | null = null;
  for (const path of candidatePaths) {
    if (body.endsWith(` b/${path}`) && (match === null || path.length > match.length)) {
      match = path;
    }
  }
  return match;
}

function splitGitDiff(diff: string, candidatePaths: readonly string[]): Map<string, string> {
  const starts = [...diff.matchAll(/^diff --git /gmu)].map((match) => match.index);
  const sections = new Map<string, string>();
  for (const [index, start] of starts.entries()) {
    const section = diff.slice(start, starts[index + 1] ?? diff.length);
    const path = diffSectionPath(section, candidatePaths);
    if (path !== null && !sections.has(path)) sections.set(path, section);
  }
  return sections;
}

async function readBoundedGiteaDiff(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let length = 0;
  let complete = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      length += chunk.length;
      if (length > MAX_GITEA_DIFF_CHARS) {
        throw new ForgesError(
          `Gitea commit diff exceeds the ${MAX_GITEA_DIFF_CHARS} character input limit`,
          { status: 413 },
        );
      }
      chunks.push(chunk);
    }
    const finalChunk = decoder.decode();
    length += finalChunk.length;
    if (length > MAX_GITEA_DIFF_CHARS) {
      throw new ForgesError(
        `Gitea commit diff exceeds the ${MAX_GITEA_DIFF_CHARS} character input limit`,
        { status: 413 },
      );
    }
    chunks.push(finalChunk);
    complete = true;
    return chunks.join("");
  } finally {
    if (!complete) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
/** Gitea reads templates from the repository only, with no owner-level inheritance as on GitHub. */
const GITEA_PULL_REQUEST_TEMPLATE_CANDIDATES = [
  "PULL_REQUEST_TEMPLATE.md",
  "PULL_REQUEST_TEMPLATE.yaml",
  "PULL_REQUEST_TEMPLATE.yml",
  "pull_request_template.md",
  "pull_request_template.yaml",
  "pull_request_template.yml",
  ".gitea/PULL_REQUEST_TEMPLATE.md",
  ".gitea/PULL_REQUEST_TEMPLATE.yaml",
  ".gitea/PULL_REQUEST_TEMPLATE.yml",
  ".gitea/pull_request_template.md",
  ".gitea/pull_request_template.yaml",
  ".gitea/pull_request_template.yml",
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/PULL_REQUEST_TEMPLATE.yaml",
  ".github/PULL_REQUEST_TEMPLATE.yml",
  ".github/pull_request_template.md",
  ".github/pull_request_template.yaml",
  ".github/pull_request_template.yml",
] as const;

/** Forgejo reports `<forgejo>+gitea-<base>`, with the Gitea version it forked from after the plus. */
function isForgejoVersion(version: string | undefined): boolean {
  const normalized = version?.toLowerCase() ?? "";
  return normalized.includes("forgejo") || normalized.includes("+gitea-");
}

/** Gitea ignores `limit` when `path` is set. Forgejo paginates that filter. */
function versionPagesCommitPathFilter(version: string | undefined): boolean {
  return isForgejoVersion(version);
}

/** Gitea 1.27 lists one workflow's runs on its own route; Forgejo 15 filters the run list by it. */
function workflowRunsRoute(version: string | undefined): "path" | "query" | null {
  if (isForgejoVersion(version)) return versionAtLeast(version, "15.0") ? "query" : null;
  return versionAtLeast(version, "1.27") ? "path" : null;
}

/**
 * Gitea/Forgejo provider implementation.
 */
export class GiteaProvider extends ForgeBackedProvider<GiteaRawTypes> {
  private readonly apiBaseURL: string;
  private pagedCommitPathFilter: boolean | undefined;
  #version: Promise<string | undefined> | undefined;
  #responseItemLimit: number | null | undefined;

  /**
   * Create a Gitea/Forgejo provider.
   *
   * @param config Provider configuration. `baseURL` defaults to `https://gitea.com/api/v1`.
   */

  constructor(config: ProviderConfig) {
    assertProviderConfig(config, PLATFORM);
    const baseURL = normalizeApiBaseURL(config.baseURL, {
      fallbackBaseURL: "https://gitea.com/api/v1",
      apiPath: "/api/v1",
    });
    super(PLATFORM, { apiBaseURL: baseURL, token: config.token, fetch: config.fetch });
    this.apiBaseURL = baseURL;
  }

  /** Codeberg runs Forgejo; any other host starts as Gitea until its version says otherwise. */
  protected override createForge(options: ForgeOptions): Forge {
    return (
      new URL(options.baseUrl).hostname === "codeberg.org" ? forgejo(options) : gitea(options)
    ) as Forge;
  }

  /** The mappers here read Gitea's own payload. */
  protected override forgePayload(item: Readonly<{ raw: unknown }>): unknown {
    return item.raw;
  }

  /** An `issue_ref` or `pull_ref` entry names the mentioning thread in `ref_issue`. */
  protected override referenceSource(payload: unknown): ReferenceSource | undefined {
    return issueReferenceSource((payload as { ref_issue?: unknown } | null)?.ref_issue);
  }

  protected override mapTag(raw: CommitTag): Tag {
    return commitTag(raw);
  }

  protected override mapOwner(raw: GiteaOwner): Owner {
    return {
      login: raw.login,
      avatarUrl: raw.avatar_url ?? "",
    };
  }

  protected override mapRepository(raw: GiteaRepository): Repository {
    return {
      id: String(raw.id),
      name: raw.name,
      fullName: raw.full_name,
      description: raw.description ?? "",
      private: raw.private,
      defaultBranch: raw.default_branch ?? "main",
      url: raw.html_url ?? "",
      cloneUrl: raw.clone_url ?? "",
      isFork: raw.fork,
      parent: raw.parent
        ? { fullName: raw.parent.full_name, url: raw.parent.html_url ?? "" }
        : null,
      viewerPermission: mapBooleanRepositoryPermission(raw.permissions),
      merge: mergeSettings(
        {
          merge: raw.allow_merge_commits,
          squash: raw.allow_squash_merge,
          rebase: raw.allow_rebase,
        },
        {
          defaultMethod: knownMergeMethod(raw.default_merge_style),
          squashTitle: null,
          squashMessage: null,
          deleteBranchOnMerge: raw.default_delete_branch_after_merge ?? null,
        },
      ),
      owner: this.mapOwner(raw.owner),
      ...repositoryTimes({ createdAt: raw.created_at, updatedAt: raw.updated_at }),
    };
  }

  protected override mapCiRun(raw: GiteaCiRun): CiRun {
    const prettyBranch = raw.prettyref?.startsWith("#") ? "" : branchName(raw.prettyref);
    return {
      id: String(raw.id),
      name: workflowFile(raw.workflow_id, raw.path),
      event: raw.trigger_event || raw.event || null,
      branch:
        branchName(raw.head_branch) ||
        branchName(raw.ref) ||
        prettyBranch ||
        eventPayloadBranch(raw.event_payload),
      revision: raw.head_sha ?? raw.commit_sha ?? "",
      ...normalizeCiRunState(raw.status, raw.conclusion),
      url: raw.html_url ?? raw.url ?? "",
    };
  }

  protected override mapCommitSummary(raw: GiteaCommit): CommitSummary {
    return {
      sha: raw.sha,
      message: raw.commit.message,
      author: raw.commit.author,
      committer: raw.commit.committer,
      parents: (raw.parents ?? []).map((parent) => parent.sha),
      url: raw.html_url ?? "",
    };
  }

  private mapPullRequestCheck(raw: GiteaCommitStatus): PullRequestCheck {
    let url = raw.target_url ?? raw.url ?? "";
    if (url.startsWith("/")) {
      try {
        url = new URL(url, this.apiBaseURL).toString();
      } catch {
        // Preserve an unusual provider value rather than dropping the check.
      }
    }
    return {
      id: String(raw.id),
      name: raw.context || "status",
      ...normalizeCiRunState(raw.status),
      url,
    };
  }

  private mapPullRequestReview(raw: GiteaPullReview): PullRequestReview | null {
    const state = normalizeReviewState(raw.state ?? "", raw.dismissed === true);
    if (state === null) return null;
    return {
      id: String(raw.id),
      state,
      body: raw.body ?? "",
      author: { login: raw.user?.login ?? "" },
      revision: raw.commit_id ?? "",
      submittedAt: raw.submitted_at ?? "",
      url: raw.html_url ?? "",
    };
  }

  protected override mapRelease(raw: GiteaRelease): Release {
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
      url: raw.html_url ?? "",
    };
  }

  private mapPullRequestFile(raw: GiteaPullRequestFile): PullRequestFile {
    return {
      path: raw.filename,
      status: normalizeChangedFileStatus(raw.status),
      additions: raw.additions ?? null,
      deletions: raw.deletions ?? null,
    };
  }

  protected override mapIssue(raw: GiteaIssue): Issue {
    return {
      id: String(raw.id),
      number: raw.number,
      title: raw.title,
      body: raw.body ?? "",
      state: raw.state === "open" ? "open" : "closed",
      labels: raw.labels?.map((label) => label.name) ?? [],
      author: { login: raw.user.login },
      assignees: raw.assignees?.map(({ login }) => ({ login })) ?? [],
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
      url: raw.html_url ?? "",
    };
  }

  private mapPullRequestSearchItem(raw: GiteaIssue): PullRequestSearchItem {
    return {
      ...this.mapIssue(raw),
      number: raw.number,
      merged: raw.pull_request?.merged ?? false,
      draft: raw.pull_request?.draft ?? false,
    };
  }

  protected override mapPullRequest(raw: GiteaPullRequest): PullRequest {
    const merged = raw.merged ?? false;
    return {
      ...this.mapPullRequestSearchItem({
        ...raw,
        pull_request: { merged, draft: raw.draft },
      }),
      sourceBranch: raw.head?.ref ?? "",
      targetBranch: raw.base?.ref ?? "",
      merged,
      draft: raw.draft ?? false,
      mergeCommitSha: merged ? (raw.merge_commit_sha ?? "") : "",
      mergedAt: merged ? (raw.merged_at ?? null) : null,
      mergedBy: merged && raw.merged_by ? { login: raw.merged_by.login } : null,
      headSha: raw.head?.sha ?? "",
      mergeable: raw.mergeable ?? null,
      mergeStatus: "",
    };
  }

  /**
   * Gitea has no company field on its user, so `company` is always empty.
   */
  protected override mapUser(raw: GiteaUser): User {
    return {
      id: String(raw.id),
      login: raw.login,
      name: raw.full_name ?? "",
      email: raw.email ?? "",
      avatarUrl: raw.avatar_url ?? "",
      isAdmin: raw.is_admin ?? false,
      bio: raw.description ?? "",
      company: "",
      location: raw.location ?? "",
      website: raw.website ?? "",
      followers: raw.followers_count ?? 0,
      following: raw.following_count ?? 0,
      createdAt: raw.created ?? "",
      url: raw.html_url ?? "",
    };
  }

  protected override mapComment(raw: GiteaComment): Comment {
    return {
      id: String(raw.id),
      body: raw.body ?? "",
      author: { login: raw.user?.login ?? "" },
      url: raw.html_url ?? "",
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  protected override mapThread(raw: GiteaReviewThread): Thread {
    const first = raw.comments[0];
    // Gitea fills exactly one side: `position` is the new-file line,
    // `original_position` the old-file line, and the unused one serializes as 0.
    // Its internal `Invalidated` flag is not part of the API, so an outdated
    // comment is indistinguishable from a current one here.
    const position = first?.position ?? 0;
    const originalPosition = first?.original_position ?? 0;
    const line = position > 0 ? position : originalPosition;
    return {
      id: first === undefined ? "" : String(first.id),
      isResolved: raw.comments.some((comment) => comment.resolver != null),
      isOutdated: false,
      path: first?.path ?? "",
      line: line > 0 ? line : null,
      startLine: null,
      comments: raw.comments.map((comment) => ({
        id: String(comment.id),
        body: comment.body,
        author: { login: comment.user?.login ?? "" },
        url: comment.html_url ?? "",
        createdAt: comment.created_at,
      })),
    };
  }

  protected override async readRepositoryContents(
    { owner, repo }: RepoRef,
    { path, ...options }: RepositoryContentsOptions & { path: string },
  ): Promise<RepositoryContents> {
    try {
      const route = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`;
      const sha = isCommitSha(options?.ref)
        ? options.ref
        : (
            await this.client<GiteaCommit>(
              `${route}/git/commits/${encodeRevisionPathSegment(options?.ref ?? "HEAD", "Ref")}`,
              { query: { stat: "false", files: "false", verification: "false" } },
            )
          ).sha;
      assertContinuationRef(options, sha);
      const contents = await this.client<GiteaContent[] | GiteaContent>(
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
          entriesComplete: true,
        };
      }
      if (contents.type !== "file") throw unreadableEntry(path, contents.type);
      assertFileSize(path, contents.size ?? 0);
      if (contents.encoding !== "base64" || contents.content === undefined) {
        throw new ForgesError(`Gitea returned no content for ${path}`, {
          status: 502,
          platform: PLATFORM,
        });
      }
      return buildRepositoryFile({ path, sha, base64: contents.content }, options);
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** Gitea pages the tree itself, so a page costs one request after the first. */
  protected override async listRepositoryTree(
    { owner, repo }: RepoRef,
    { ref, path, perPage, sha: pinned, page = 1 }: RepositoryTreeRequest,
  ): Promise<RepositoryTreeSlice> {
    try {
      const route = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`;
      const sha = pinned ?? (await this.#resolveTreeCommit(route, ref));
      const target = path === "" ? sha : `${sha}:${encodeURIComponent(path)}`;
      const tree = await this.client<GiteaTree>(`${route}/git/trees/${target}`, {
        query: { recursive: "true", page, per_page: perPage },
      }).catch((error: unknown) => {
        throw missingTreeDirectory(normalizeError(error, PLATFORM), { path, status: 400 });
      });
      return {
        items: (tree.tree ?? []).map((entry) => treeEntry(path, entry)),
        totalCount: tree.total_count,
        hasNextPage: tree.truncated,
        sha,
        path,
        truncated: false,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  async #resolveTreeCommit(route: string, ref: string | undefined): Promise<string> {
    if (isCommitSha(ref)) return ref;
    const commit = await this.client<GiteaCommit>(
      `${route}/git/commits/${encodeRevisionPathSegment(ref ?? "HEAD", "Ref")}`,
      { query: { stat: "false", files: "false", verification: "false" } },
    );
    return commit.sha;
  }

  private contributionTemplateContentsRoute({ owner, repo }: RepoRef, path: string): string {
    const encodedPath = path.split("/").map(encodeApiResponsePathSegment).join("/");
    return `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/contents/${encodedPath}`;
  }

  private async tryContributionTemplateFile(
    repository: RepoRef,
    { path, ref }: Readonly<{ path: string; ref: string }>,
  ): Promise<GiteaContent | null> {
    try {
      const file = await this.client<GiteaContent>(
        this.contributionTemplateContentsRoute(repository, path),
        { query: { ref } },
      );
      return file.type === "file" ? file : null;
    } catch (error) {
      const normalized = normalizeError(error, PLATFORM);
      if (normalized.status === 404) return null;
      throw normalized;
    }
  }

  private giteaTemplateSummary(
    repository: GiteaRepository,
    { kind, key, name }: Readonly<{ kind: ContributionTemplateKind; key: string; name: string }>,
  ): ContributionTemplateSummary {
    return {
      kind,
      key,
      name,
      scope: "repository",
      inherited: false,
      sourceRepository: repository.full_name,
      sourcePath: key,
      sourceRef: repository.default_branch ?? "main",
    };
  }

  protected override async listContributionTemplates(
    { owner, repo }: RepoRef,
    { kind }: { kind: ContributionTemplateKind },
  ): Promise<ContributionTemplateSummary[]> {
    try {
      const repository = await this.client<GiteaRepository>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`,
      );
      if (kind === "issue") {
        const rows = await this.client<GiteaIssueTemplate[]>(
          `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issue_templates`,
        );
        const seen = new Set<string>();
        return rows.flatMap((row): ContributionTemplateSummary[] => {
          if (seen.has(row.file_name)) return [];
          seen.add(row.file_name);
          const fallbackName =
            row.file_name
              .split("/")
              .at(-1)
              ?.replace(/\.[^.]+$/u, "") ?? "";
          return [
            this.giteaTemplateSummary(repository, {
              kind,
              key: row.file_name,
              name: row.name || fallbackName,
            }),
          ];
        });
      }

      const sourceRef = repository.default_branch ?? "main";
      for (const candidate of GITEA_PULL_REQUEST_TEMPLATE_CANDIDATES) {
        const file = await this.tryContributionTemplateFile(
          { owner, repo },
          { path: candidate, ref: sourceRef },
        );
        if (file === null) continue;
        const name = file.name.replace(/\.[^.]+$/u, "");
        return [this.giteaTemplateSummary(repository, { kind, key: file.path, name: name })];
      }
      return [];
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async readContributionTemplate(
    { owner, repo }: RepoRef,
    template: ContributionTemplateSummary,
  ): Promise<string> {
    try {
      if (template.sourcePath === null || template.sourceRef === null) {
        throw new ForgesError("Gitea template source metadata is incomplete", {
          status: 502,
          platform: PLATFORM,
        });
      }
      const file = await this.client<GiteaContent>(
        this.contributionTemplateContentsRoute({ owner, repo }, template.sourcePath),
        { query: { ref: template.sourceRef } },
      );
      if (file.type !== "file" || file.encoding !== "base64" || file.content === undefined) {
        throw new ForgesError("Gitea did not return decodable template content", {
          status: 502,
          platform: PLATFORM,
        });
      }
      return Buffer.from(file.content.replaceAll("\n", ""), "base64").toString("utf8");
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override mapCiJob(raw: ActionsJob): CiJob {
    return mapActionsJob(raw);
  }

  /** Forgejo ignores page and limit on jobs, so this listing cuts the page itself. */
  protected override async listCiJobs(
    { owner, repo }: RepoRef,
    { runId, ...options }: WithPage<ListCiJobsOptions> & { runId: string },
  ): Promise<NumberedPage<CiJob>> {
    try {
      const page = options?.page ?? 1;
      const perPage = options?.perPage ?? 30;
      const { data, headers } = await rawFetch<GiteaCiJobsResponse | ForgejoActionsJob[]>(
        this.client,
        {
          url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/actions/runs/${runId}/jobs`,
          query: { page: String(page), limit: String(perPage) },
        },
      );
      if (Array.isArray(data)) return forgejoJobsPage({ rows: data, headers }, { page, perPage });
      const totalCount = data?.total_count;
      const result = buildPageResult({ items: data?.jobs ?? [], headers }, mapActionsJob);
      const hasNextPage =
        result.hasNextPage ||
        (!headers.has("Link") &&
          (await this.#countedNextPage(
            { page, perPage },
            { served: result.items.length, total: totalCount ?? Number.NaN },
          )));
      return {
        ...result,
        totalCount,
        hasNextPage,
        nextPage: hasNextPage ? (result.nextPage ?? page + 1) : undefined,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async readCiJobLog(
    { owner, repo }: RepoRef,
    { jobId, ...options }: CiJobLogOptions & { jobId: string },
  ): Promise<CiJobLog> {
    try {
      const route = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/actions/jobs/${jobId}`;
      const raw = await this.#tryActionsJob(route);
      if (raw === null) {
        const log = await this.#readActionsJobLog(route);
        return buildCiJobLog({ job: jobFromForgejoLog(jobId, log), log }, options);
      }
      if (isForgejoActionsJob(raw)) return await this.#readForgejoJobLog({ route, raw }, options);
      const job = mapActionsJob(raw);
      if (!jobStarted(job, true)) return buildCiJobLog({ job, log: null }, options);
      return buildCiJobLog({ job, log: await this.#readActionsJobLog(route) }, options);
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** Forgejo 16 answers 404 for every job, so only a missing log proves the job is gone. */
  async #tryActionsJob(route: string): Promise<ActionsJob | ForgejoActionsJob | null> {
    try {
      return await this.client<ActionsJob | ForgejoActionsJob>(route);
    } catch (error) {
      const normalized = normalizeError(error, PLATFORM);
      if (normalized.status === 404) return null;
      throw normalized;
    }
  }

  /** A job with a task has started, so a log it hasn't written yet reads empty. */
  async #readForgejoJobLog(
    { route, raw }: Readonly<{ route: string; raw: ForgejoActionsJob }>,
    options?: CiJobLogOptions,
  ): Promise<CiJobLog> {
    const job = mapForgejoActionsJob(raw);
    if (raw.task_id === 0) return buildCiJobLog({ job, log: null }, options);
    try {
      return buildCiJobLog({ job, log: await this.#readActionsJobLog(route) }, options);
    } catch (error) {
      const normalized = normalizeError(error, PLATFORM);
      if (normalized.status !== 404 || job.status === "completed") throw normalized;
      return buildCiJobLog({ job, log: { text: "", complete: true, timestamped: false } }, options);
    }
  }

  async #readActionsJobLog(route: string) {
    const stream = await this.client<unknown, "stream">(`${route}/logs`, {
      responseType: "stream",
    });
    return { ...(await readJobLogText(stream)), timestamped: true };
  }

  /** Gitea clamps `limit`, so a short page goes by the real page size, or keeps paging blind. */
  async #countedNextPage(
    { page, perPage }: Readonly<{ page: number; perPage: number }>,
    { served, total }: Readonly<{ served: number; total: number }>,
  ): Promise<boolean> {
    if (served === 0 || !Number.isFinite(total)) return false;
    if (served >= perPage) return page * perPage < total;
    const pageSize = Math.min(perPage, (await this.#maxResponseItems()) ?? served);
    return page * pageSize < total;
  }

  async #maxResponseItems(): Promise<number | null> {
    if (this.#responseItemLimit !== undefined) return this.#responseItemLimit;
    try {
      const settings = await this.client<{ max_response_items?: number }>("/settings/api");
      const limit = settings?.max_response_items;
      this.#responseItemLimit =
        Number.isSafeInteger(limit) && limit !== undefined && limit > 0 ? limit : null;
    } catch {
      this.#responseItemLimit = null;
    }
    return this.#responseItemLimit;
  }

  /** The server version, read once; a failed read answers undefined and is tried again next time. */
  #serverVersion(): Promise<string | undefined> {
    this.#version ??= this.client<{ version?: string }>("/version").then(
      (info) => info?.version,
      () => {
        this.#version = undefined;
        return undefined;
      },
    );
    return this.#version;
  }

  private async commitPathFilterIsPaged(): Promise<boolean> {
    if (this.pagedCommitPathFilter !== undefined) {
      return this.pagedCommitPathFilter;
    }
    const version = await this.#serverVersion();
    if (version === undefined) return false;
    this.pagedCommitPathFilter = versionPagesCommitPathFilter(version);
    return this.pagedCommitPathFilter;
  }

  /** `forges` has no workflow filter, and Gitea and Forgejo each spell it their own way. */
  protected override async listCiRuns(
    repo: RepoRef,
    options?: Positioned<ListCiRunsOptions>,
  ): Promise<ContinuedPage<CiRun> | NumberedPage<CiRun>> {
    if (!options?.workflow) return super.listCiRuns(repo, options);
    try {
      const version = await this.#serverVersion();
      const route = workflowRunsRoute(version);
      if (route === null) {
        throw new ForgesError(
          `Filtering CI runs by workflow needs Gitea 1.27 or Forgejo 15; this server reports ${version ?? "no version"}`,
          { status: 501, platform: PLATFORM },
        );
      }
      const page = options.page ?? 1;
      const perPage = options.perPage ?? 30;
      const base = `/repos/${encodePathSegment(repo.owner, "Owner")}/${encodePathSegment(repo.repo, "Repository name")}/actions`;
      const workflow = encodePathSegment(options.workflow, "Workflow");
      const query: Record<string, string> = { page: String(page), limit: String(perPage) };
      if (route === "query") query.workflow_id = options.workflow;
      if (options.branch) {
        if (route === "query") query.ref = `refs/heads/${options.branch}`;
        else query.branch = options.branch;
      }
      const { data, headers } = await rawFetch<GiteaCiRunsResponse>(this.client, {
        url: route === "path" ? `${base}/workflows/${workflow}/runs` : `${base}/runs`,
        query,
      });
      const result = buildPageResult({ items: data?.workflow_runs ?? [], headers }, (raw) =>
        this.mapCiRun(raw),
      );
      const totalCount = data?.total_count;
      const hasNextPage =
        result.hasNextPage ||
        (!headers.has("Link") &&
          (await this.#countedNextPage(
            { page, perPage },
            { served: result.items.length, total: totalCount ?? Number.NaN },
          )));
      return {
        ...result,
        totalCount,
        hasNextPage,
        nextPage: hasNextPage ? (result.nextPage ?? page + 1) : undefined,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** Gitea is told to leave stats, files and signatures out here, which `forges` doesn't do. */
  protected override async listCommits(
    { owner, repo }: RepoRef,
    options?: WithPage<ListCommitOptions>,
  ): Promise<NumberedPage<CommitSummary>> {
    try {
      if (options?.path && !(await this.commitPathFilterIsPaged())) {
        throw new ForgesError(
          "Path-filtered commit listing is not supported by Gitea because its API ignores pagination limits",
          { status: 501, platform: PLATFORM },
        );
      }

      const page = options?.page ?? 1;
      const query: Record<string, string> = {
        stat: "false",
        verification: "false",
        files: "false",
        page: String(page),
        limit: String(options?.perPage ?? 30),
      };
      if (options?.ref) query.sha = options.ref;
      if (options?.path) query.path = options.path;
      if (options?.since) query.since = options.since;
      if (options?.until) query.until = options.until;

      const { data, headers } = await rawFetch<GiteaCommit[]>(this.client, {
        url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/commits`,
        query,
      });
      const result = buildPageResult({ items: data ?? [], headers }, (raw) =>
        this.mapCommitSummary(raw),
      );
      const totalHeader = headers.get("x-total-count");
      const totalCount = totalHeader === null ? undefined : Number.parseInt(totalHeader, 10);
      const hasNextPage = result.hasNextPage || headers.get("x-hasmore") === "true";
      return {
        ...result,
        totalCount: Number.isInteger(totalCount) ? totalCount : undefined,
        hasNextPage,
        nextPage: hasNextPage ? (result.nextPage ?? page + 1) : undefined,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async getCommit(
    { owner, repo }: RepoRef,
    { sha }: { sha: string },
  ): Promise<Commit> {
    try {
      const commit = await this.client<GiteaCommit>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/git/commits/${encodePathSegment(sha, "Commit SHA")}`,
      );
      return {
        ...this.mapCommitSummary(commit),
        files: (commit.files ?? []).map((file) => this.mapPullRequestFile(file)),
        filesComplete: null,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /**
   * The compare route answers with every commit at once, newest first, and has no changed-file
   * list for the range or count of what base has that head lacks.
   */
  protected override async compareCommits(
    { owner, repo }: RepoRef,
    { base, head, ...options }: WithPage<CompareCommitsOptions> & { base: string; head: string },
  ): Promise<Numbered<CommitComparison>> {
    try {
      const comparison = await this.client<GiteaComparison>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/compare/${encodeRevisionPathSegment(base, "Base")}...${encodeRevisionPathSegment(head, "Head")}`,
        { query: { files: "false", verification: "false" } },
      );
      const commits = comparison.commits.map((raw) => this.mapCommitSummary(raw)).toReversed();
      return {
        ...slicePage(commits, { page: options?.page, perPage: options?.perPage }),
        totalCount: commits.length,
        status: null,
        aheadBy: commits.length,
        behindBy: null,
        mergeBaseSha: null,
        files: null,
        filesComplete: null,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async readCommitPatch(
    { owner, repo }: RepoRef,
    { sha, ...options }: CommitPatchOptions & { sha: string },
  ): Promise<CommitPatch> {
    try {
      const commit = await this.client<GiteaCommit>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/git/commits/${encodeRevisionPathSegment(sha, "Commit SHA")}`,
      );
      if ((options?.offset ?? 0) > 0 && sha !== commit.sha) {
        throw new ForgesError("Continue commit patches with the resolved SHA from the first page", {
          status: 409,
        });
      }
      const diffStream = await this.client<unknown, "stream">(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/git/commits/${encodePathSegment(commit.sha)}.diff`,
        { responseType: "stream" },
      );
      const commitFiles = commit.files ?? [];
      const sections = splitGitDiff(
        await readBoundedGiteaDiff(diffStream),
        commitFiles.map((file) => file.filename),
      );
      const files: CommitPatchFile[] = commitFiles.map((file) => {
        const patch = sections.get(file.filename);
        const binary =
          patch !== undefined && /^(?:Binary files .+ differ|GIT binary patch)$/mu.test(patch);
        return {
          path: file.filename,
          previousPath: null,
          status: normalizeChangedFileStatus(file.status),
          state: patch === undefined ? "unavailable" : binary ? "binary" : "included",
          patch: patch === undefined || binary ? "" : patch,
        };
      });
      return buildCommitPatch({ sha: commit.sha, files, filesComplete: null }, options);
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }
  // --- Releases ---

  protected override async searchIssues(
    { owner, repo }: RepoRef,
    { query: searchQuery, ...options }: WithPage<ListOptions> & { query: string },
  ): Promise<NumberedSearchPage<Issue>> {
    try {
      const query = buildListQuery(options);
      query.q = searchQuery;
      // Gitea lists open items by default; GitHub and GitLab search every state.
      query.state = options?.state ?? "all";
      query.type = "issues";
      const { data, headers } = await rawFetch<GiteaIssue[]>(this.client, {
        url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues`,
        query,
      });
      return {
        ...buildPageResult({ items: data ?? [], headers }, (raw) => this.mapIssue(raw)),
        incomplete: false,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async getIssue({ owner, repo, number }: IssueRef): Promise<Issue> {
    try {
      const issue = await this.client<GiteaIssue>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues/${encodePathSegment(number, "Number")}`,
      );
      if (issue.pull_request != null) {
        throw wrongIssueKind({ number, pullRequest: false }, PLATFORM);
      }
      return this.mapIssue(issue);
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async createIssue(
    { owner, repo }: RepoRef,
    input: CreateIssueInput,
  ): Promise<Issue> {
    try {
      const body: Record<string, unknown> = {
        title: input.title,
        body: input.body,
      };
      if (input.assignees?.length) {
        body.assignees = input.assignees;
      }
      if (input.labels?.length) {
        body.labels = await this.resolveIssueLabelIds({ owner, repo }, input.labels);
      }
      return this.mapIssue(
        await this.client<GiteaIssue>(
          `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues`,
          {
            method: "POST",
            body,
          },
        ),
      );
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  private async resolveIssueLabelIds(
    { owner, repo }: RepoRef,
    names: readonly string[],
  ): Promise<number[]> {
    const ids = new Map<string, number>();
    const pending = new Set(names);
    await this.collectIssueLabelIds(
      `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/labels`,
      { pending, ids },
    );

    if (pending.size > 0) {
      try {
        await this.collectIssueLabelIds(`/orgs/${encodePathSegment(owner, "Owner")}/labels`, {
          pending,
          ids,
        });
      } catch (error) {
        const normalized = normalizeError(error, PLATFORM);
        if (normalized.status !== 404) throw normalized;
      }
    }

    if (pending.size > 0) {
      throw new NotFoundError(`Labels not found: ${[...pending].join(", ")}`, {
        platform: PLATFORM,
      });
    }
    return names.map((name) => {
      const id = ids.get(name);
      if (id === undefined) {
        throw new NotFoundError(`Label not found: ${name}`, { platform: PLATFORM });
      }
      return id;
    });
  }

  private async collectIssueLabelIds(
    path: string,
    { pending, ids }: Readonly<{ pending: Set<string>; ids: Map<string, number> }>,
  ): Promise<void> {
    let page = 1;
    while (pending.size > 0 && page <= MAX_GITEA_LABEL_PAGES) {
      const { data, headers } = await rawFetch<GiteaLabel[]>(this.client, {
        url: path,
        query: { page: String(page), limit: String(GITEA_LABEL_PAGE_SIZE) },
      });
      const labels = data ?? [];
      for (const label of labels) {
        if (pending.delete(label.name)) ids.set(label.name, label.id);
      }

      const totalHeader = headers.get("x-total-count");
      const total = totalHeader === null ? undefined : Number(totalHeader);
      const hasNextPage =
        parseLinkHeader(headers.get("Link")).next !== undefined ||
        headers.get("x-hasmore") === "true" ||
        (Number.isSafeInteger(total) && total !== undefined && total >= 0
          ? page * GITEA_LABEL_PAGE_SIZE < total
          : labels.length === GITEA_LABEL_PAGE_SIZE);
      if (!hasNextPage) break;
      if (page === MAX_GITEA_LABEL_PAGES) {
        throw new ForgesError("Gitea label lookup exceeded its pagination limit", {
          status: 502,
          platform: PLATFORM,
        });
      }
      page += 1;
    }
  }

  protected override async listPullRequests(
    { owner, repo }: RepoRef,
    options?: WithPage<ListOptions>,
  ): Promise<NumberedPage<PullRequest>> {
    try {
      const query = buildListQuery(options);
      const { data, headers } = await rawFetch<GiteaPullRequest[]>(this.client, {
        url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls`,
        query,
      });
      return buildPageResult({ items: data ?? [], headers }, (raw) => this.mapPullRequest(raw));
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async listPullRequestChecks(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListPullRequestChecksOptions>,
  ): Promise<NumberedPage<PullRequestCheck>> {
    try {
      const pullRequest = await this.getPullRequest({ owner, repo, number });
      return await this.#readRevisionChecks(
        { owner, repo },
        { ...options, ref: pullRequest.headSha },
      );
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** Forgejo answers an unknown ref with an empty status, so an empty page checks the ref. */
  protected override async listCommitChecks(
    { owner, repo }: RepoRef,
    { ref, ...options }: WithPage<ListCommitChecksOptions> & { ref: string },
  ): Promise<NumberedPage<PullRequestCheck>> {
    try {
      const checks = await this.#readRevisionChecks({ owner, repo }, { ...options, ref: ref });
      if (checks.items.length === 0) {
        await this.client(
          `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/git/commits/${encodeRefPathSegment(ref, "Ref")}`,
          { query: { stat: "false", files: "false", verification: "false" } },
        );
      }
      return checks;
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** Forgejo pages combined statuses without Link, so only a full page probes the next. */
  async #readRevisionChecks(
    { owner, repo }: RepoRef,
    { ref, ...options }: WithPage<ListCommitChecksOptions> & { ref: string },
  ): Promise<NumberedPage<PullRequestCheck>> {
    const page = options.page ?? 1;
    const perPage = options.perPage ?? 30;
    const path = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/commits/${encodeRefPathSegment(ref, "Ref")}/status`;
    const { data, headers } = await rawFetch<GiteaCombinedStatus>(this.client, {
      url: path,
      query: { page: String(page), limit: String(perPage) },
    });
    const statuses = data?.statuses ?? [];
    let hasNextPage = !!parseLinkHeader(headers.get("Link")).next;
    if (!hasNextPage && statuses.length === perPage) {
      const next = await rawFetch<GiteaCombinedStatus>(this.client, {
        url: path,
        query: { page: String(page + 1), limit: String(perPage) },
      });
      hasNextPage = (next.data?.statuses.length ?? 0) > 0;
    }

    return {
      items: statuses.map((raw) => this.mapPullRequestCheck(raw)),
      hasNextPage,
      nextPage: hasNextPage ? page + 1 : undefined,
    };
  }

  protected override async getPullRequestReview(
    { owner, repo, number }: IssueRef,
    { reviewId }: { reviewId: string },
  ): Promise<PullRequestReview> {
    try {
      const raw = await this.client<GiteaPullReview>(
        this.#reviewPath({ owner, repo, number }, reviewId),
      );
      return this.#requireReview(raw);
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** Gitea submits the caller's pending comments along with the new ones. */
  async #assertNoPendingReview(url: string): Promise<void> {
    let viewer: GiteaUser | undefined;
    const limit = 50;
    for (let page = 1; ; page++) {
      const { data, headers } = await rawFetch<GiteaPullReview[]>(this.client, {
        url,
        query: { page: String(page), limit: String(limit) },
      });
      if (!data) {
        throw new ForgesError("Gitea did not return the reviews needed to check for drafts", {
          platform: PLATFORM,
        });
      }
      for (const review of data) {
        if (review.state?.toLowerCase() !== "pending") continue;
        viewer ??= await this.client<GiteaUser>("/user");
        if (!review.user || review.user.id === viewer.id) {
          throw new ForgesError("Submit or discard your pending review in Gitea first", {
            status: 409,
            platform: PLATFORM,
          });
        }
      }
      if (!(await this.#moreReviewPages({ page, limit, headers, served: data.length }))) return;
    }
  }

  /** Hidden drafts still count toward the page size, even on an empty page. */
  async #moreReviewPages({
    page,
    limit,
    headers,
    served,
  }: {
    page: number;
    limit: number;
    headers: Headers;
    served: number;
  }): Promise<boolean> {
    const total = Number(headers.get("x-total-count") ?? Number.NaN);
    if (total === served) return false;
    const size = served === limit ? limit : await this.#maxResponseItems();
    if (!Number.isSafeInteger(total) || total < served || size === null) {
      throw new ForgesError("Cannot check all pages for a pending Gitea review", {
        status: 501,
        platform: PLATFORM,
      });
    }
    return page * Math.min(limit, size) < total;
  }

  protected override async createPullRequestReview(
    pull: IssueRef,
    { event, body, comments }: CreatePullRequestReviewInput,
  ): Promise<PullRequestReview> {
    if (comments?.some((comment) => comment.startLine !== undefined)) {
      throw new ForgesError("Gitea takes a single line per review comment, not a range", {
        status: 501,
        platform: PLATFORM,
      });
    }
    try {
      const url = this.#reviewPath(pull);
      await this.#assertNoPendingReview(url);
      const raw = await this.client<GiteaPullReview>(url, {
        method: "POST",
        body: {
          event: event === "approve" ? "APPROVED" : event.toUpperCase(),
          body,
          comments: comments?.map(({ path, body, line, side }) => ({
            path,
            body,
            [side === "left" ? "old_position" : "new_position"]: line,
          })),
        },
      });
      return this.#requireReview(raw);
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** Gitea keeps the old verdict on a dismissed review; its `dismissed` flag wins. */
  protected override async dismissPullRequestReview(
    pull: IssueRef,
    { reviewId, message }: DismissPullRequestReviewInput,
  ): Promise<PullRequestReview> {
    try {
      const raw = await this.client<GiteaPullReview>(
        `${this.#reviewPath(pull, reviewId)}/dismissals`,
        { method: "POST", body: { message } },
      );
      return this.#requireReview(raw);
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  #reviewPath({ owner, repo, number }: IssueRef, reviewId?: string): string {
    const path = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/${encodePathSegment(number, "Number")}/reviews`;
    return reviewId === undefined ? path : `${path}/${encodePathSegment(reviewId, "Review id")}`;
  }

  #requireReview(raw: GiteaPullReview): PullRequestReview {
    const review = this.mapPullRequestReview(raw);
    if (review === null) {
      throw new ForgesError("This review state cannot be represented as a pull request review", {
        status: 501,
        platform: PLATFORM,
      });
    }
    return review;
  }

  /**
   * Gitea and Forgejo count this list in `x-total-count` and send no Link for it. The count
   * includes the review requests this list drops, so it is not reported as totalCount.
   */
  protected override async listPullRequestReviews(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListPullRequestReviewsOptions>,
  ): Promise<NumberedPage<PullRequestReview>> {
    try {
      const page = options?.page ?? 1;
      const perPage = options?.perPage ?? 30;
      const { data, headers } = await rawFetch<GiteaPullReview[]>(this.client, {
        url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/${encodePathSegment(number, "Number")}/reviews`,
        query: { page: String(page), limit: String(perPage) },
      });
      const rows = data ?? [];
      const total = Number.parseInt(headers.get("x-total-count") ?? "", 10);
      const hasNextPage =
        !!parseLinkHeader(headers.get("Link")).next ||
        (await this.#countedNextPage({ page, perPage }, { served: rows.length, total }));
      return {
        items: rows.map((raw) => this.mapPullRequestReview(raw)).filter(isPullRequestReview),
        hasNextPage,
        nextPage: hasNextPage ? page + 1 : undefined,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async searchPullRequests(
    { owner, repo }: RepoRef,
    { query: searchQuery, ...options }: WithPage<ListOptions> & { query: string },
  ): Promise<NumberedSearchPage<PullRequestSearchItem>> {
    try {
      const query = buildListQuery(options);
      query.q = searchQuery;
      // Gitea lists open items by default; GitHub and GitLab search every state.
      query.state = options?.state ?? "all";
      query.type = "pulls";
      const { data, headers } = await rawFetch<GiteaIssue[]>(this.client, {
        url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues`,
        query,
      });
      return {
        ...buildPageResult({ items: data ?? [], headers }, (raw) =>
          this.mapPullRequestSearchItem(raw),
        ),
        incomplete: false,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async searchPullRequestsGlobal(
    searchQuery: string,
    options?: WithPage<GlobalPullRequestSearchOptions>,
  ): Promise<Numbered<GlobalPullRequestSearchResult>> {
    return this.searchAcrossRepositories(searchQuery, {
      kind: "pull-request",
      options,
      map: (raw) => (raw.pull_request ? this.mapPullRequestSearchItem(raw) : undefined),
    });
  }

  protected override async searchIssuesGlobal(
    searchQuery: string,
    options?: WithPage<GlobalIssueSearchOptions>,
  ): Promise<Numbered<GlobalIssueSearchResult>> {
    return this.searchAcrossRepositories(searchQuery, {
      kind: "issue",
      options,
      map: (raw) => (raw.pull_request ? undefined : this.mapIssue(raw)),
    });
  }

  /**
   * Gitea matches keywords, answers newest first and caps nothing. Its search route has
   * no repository filter, so a repository scope goes to that repository's issue list.
   * Forgejo ignores `created_by` there, so rows by anyone else mean the filter was dropped.
   * Both also drop an unknown label name, and the search route matches any of several labels.
   */
  private async searchAcrossRepositories<T extends Issue>(
    searchQuery: string,
    {
      kind,
      options,
      map,
    }: Readonly<{
      kind: "pull-request" | "issue";
      options: WithPage<GlobalIssueSearchOptions> | undefined;
      map: (raw: GiteaIssue) => T | undefined;
    }>,
  ): Promise<NumberedSearchPage<T & { repository: string }> & { resultLimit: null }> {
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
          platform: PLATFORM,
        });
      }
      if ((options?.sort ?? "created") !== "created" || (options?.order ?? "desc") !== "desc") {
        throw new ForgesError(`Gitea ${kind} search only returns the newest first`, {
          status: 501,
          platform: PLATFORM,
        });
      }
      const filters = kind === "issue" ? options : undefined;
      const labels = filters?.labels ?? [];
      const query: Record<string, string> = {
        ...(searchQuery.trim() === "" ? {} : { q: searchQuery }),
        ...(options?.author === undefined ? {} : { created_by: options.author }),
        ...(labels.length === 0 ? {} : { labels: labels.join(",") }),
        type: kind === "issue" ? "issues" : "pulls",
        state: filters?.state ?? "all",
        page: String(page),
        limit: String(perPage),
      };
      let path = "/repos/issues/search";
      if (options?.owner !== undefined && options.repo !== undefined) {
        path = `/repos/${encodePathSegment(options.owner, "Owner")}/${encodePathSegment(options.repo, "Repository name")}/issues`;
      } else if (options?.owner !== undefined) {
        query.owner = options.owner;
      }
      const scopedToRepository = path !== "/repos/issues/search";
      const { data, headers } = await rawFetch<GiteaIssue[]>(this.client, { url: path, query });
      const rawItems = data ?? [];
      const author = options?.author?.toLowerCase();
      if (
        author !== undefined &&
        rawItems.some((raw) => raw.user?.login?.toLowerCase() !== author)
      ) {
        throw new ForgesError(`This Gitea host ignores the author filter on ${kind} search`, {
          status: 501,
          platform: PLATFORM,
        });
      }
      // Gitea and Forgejo drop an unknown label name and answer unfiltered, so a row
      // without the labels asked for means the filter never ran.
      const wanted = labels.map((label) => label.toLowerCase());
      const missing = (raw: GiteaIssue) => {
        const carried = new Set((raw.labels ?? []).map((label) => label.name.toLowerCase()));
        return wanted.filter((label) => !carried.has(label)).length;
      };
      const unfiltered = (raw: GiteaIssue) =>
        scopedToRepository ? missing(raw) > 0 : missing(raw) === wanted.length;
      if (wanted.length > 0 && rawItems.some(unfiltered)) {
        return {
          items: [],
          totalCount: 0,
          hasNextPage: false,
          incomplete: false,
          resultLimit: null,
        };
      }
      const items: Array<T & { repository: string }> = [];
      for (const raw of rawItems) {
        const repository = raw.repository?.full_name;
        const mapped = map(raw);
        if (!mapped || !repository || missing(raw) > 0) continue;
        items.push({ ...mapped, repository });
      }
      const total = Number.parseInt(headers.get("x-total-count") ?? "", 10);
      const exactTotal = Number.isFinite(total) && (scopedToRepository || wanted.length < 2);
      return {
        ...buildPageResult({ items, headers }, (item) => item),
        totalCount: exactTotal ? total : undefined,
        incomplete: items.length !== rawItems.length,
        resultLimit: null,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async getPullRequest({ owner, repo, number }: IssueRef): Promise<PullRequest> {
    try {
      return this.mapPullRequest(
        await this.client<GiteaPullRequest>(
          `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/${encodePathSegment(number, "Number")}`,
        ),
      );
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async createPullRequest(
    { owner, repo }: RepoRef,
    input: CreatePullRequestInput,
  ): Promise<PullRequest> {
    try {
      const body: Record<string, unknown> = {
        title: input.title,
        body: input.body,
        head: input.sourceBranch,
        base: input.targetBranch,
      };
      if (input.assignees?.length) {
        body.assignees = input.assignees;
      }
      if (input.draft !== undefined) {
        body.draft = input.draft;
      }
      return this.mapPullRequest(
        await this.client<GiteaPullRequest>(
          `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls`,
          {
            method: "POST",
            body,
          },
        ),
      );
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /**
   * Labels change through the issue endpoints, which add and remove by id and
   * leave the rest alone; the edit route would need the whole list and reads an
   * empty one as no change. Assignees go out as the whole list with the rest, so
   * the pull request is read first, which also keeps an issue number from getting
   * its labels changed by mistake.
   */
  protected override async updatePullRequest(
    { owner, repo, number }: IssueRef,
    input: UpdatePullRequestInput,
  ): Promise<PullRequest> {
    try {
      const repository = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}`;
      const pullPath = `${repository}/pulls/${encodePathSegment(number, "Number")}`;
      const issuePath = `${repository}/issues/${encodePathSegment(number, "Number")}`;
      const labelWrites = Boolean(input.addLabels?.length || input.removeLabels?.length);
      const current =
        labelWrites || changesAssignees(input)
          ? await this.client<GiteaPullRequest>(pullPath)
          : undefined;

      await this.writeIssueLabels({ owner, repo, issuePath, current: current?.labels }, input);
      const body = this.editFields(input, current);

      return this.mapPullRequest(
        Object.keys(body).length > 0
          ? await this.client<GiteaPullRequest>(pullPath, { method: "PATCH", body })
          : await this.client<GiteaPullRequest>(pullPath),
      );
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** Gitea answers a merge with an empty body, so the pull request is read again. */
  protected override async mergePullRequest(
    { owner, repo, number }: IssueRef,
    input: MergePullRequestInput,
  ): Promise<PullRequest> {
    let pullPath: string;
    try {
      pullPath = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/${encodePathSegment(number, "Number")}`;
      await this.client(`${pullPath}/merge`, {
        method: "POST",
        body: {
          Do: input.method ?? "merge",
          head_commit_id: input.headSha,
          MergeTitleField: input.title,
          MergeMessageField: input.message,
        },
      });
    } catch (error) {
      throw normalizeMergeError(error, {
        platform: PLATFORM,
        pinnedHead: input.headSha !== undefined,
      });
    }
    try {
      return this.mapPullRequest(await this.client<GiteaPullRequest>(pullPath));
    } catch (error) {
      throw normalizeMergedReadError(error, PLATFORM);
    }
  }

  /**
   * The same split as a pull request update. The issue is read first in any case,
   * because this route answers for a pull request number too.
   */
  protected override async updateIssue(
    { owner, repo, number }: IssueRef,
    input: UpdateIssueInput,
  ): Promise<Issue> {
    try {
      const issuePath = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues/${encodePathSegment(number, "Number")}`;
      const current = await this.client<GiteaIssue>(issuePath);
      if (current.pull_request != null) {
        throw wrongIssueKind({ number, pullRequest: false }, PLATFORM);
      }

      await this.writeIssueLabels({ owner, repo, issuePath, current: current.labels }, input);
      const body = this.editFields(input, current);

      return this.mapIssue(
        Object.keys(body).length > 0
          ? await this.client<GiteaIssue>(issuePath, { method: "PATCH", body })
          : await this.client<GiteaIssue>(issuePath),
      );
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** Adds labels by id and removes the ones the item carries; the rest stay. */
  private async writeIssueLabels(
    {
      issuePath,
      current,
      ...repository
    }: Readonly<RepoRef & { issuePath: string; current: readonly GiteaLabel[] | null | undefined }>,
    input: UpdateIssueInput,
  ): Promise<void> {
    if (input.addLabels?.length) {
      const ids = await this.resolveIssueLabelIds(repository, input.addLabels);
      await this.client(`${issuePath}/labels`, { method: "POST", body: { labels: ids } });
    }
    const removed = new Set(input.removeLabels);
    for (const label of current ?? []) {
      if (!removed.has(label.name)) continue;
      await this.client(`${issuePath}/labels/${encodePathSegment(label.id)}`, {
        method: "DELETE",
      });
    }
  }

  /** The edit route body; assignees go only as the whole list, built from the current one. */
  private editFields(
    input: UpdateIssueInput,
    current: Pick<GiteaIssue, "assignees"> | undefined,
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    if (input.title !== undefined) body.title = input.title;
    if (input.body !== undefined) body.body = input.body;
    if (input.state !== undefined) body.state = input.state;
    if (current && changesAssignees(input)) {
      body.assignees = nextAssignees(
        (current.assignees ?? []).map(({ login }) => login),
        input,
      );
    }
    return body;
  }

  // --- Comments ---

  /**
   * The issue-comments route ignores page and limit and answers with the whole
   * discussion, so the requested page is cut locally after an id sort that
   * pins the documented oldest-first order. The paging params still go out and
   * the Link header is still read, so a host that does paginate this route
   * stays correct and is only walked one comment past the requested slice
   * instead of to the end; a pending next link then answers hasNextPage.
   */
  protected override async listIssueComments(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListCommentOptions>,
  ): Promise<NumberedPage<Comment>> {
    try {
      const perPage = options?.perPage ?? 30;
      const page = options?.page ?? 1;
      const start = (page - 1) * perPage;
      const comments: GiteaComment[] = [];
      let remotePage = 1;
      let hasMore = true;
      while (hasMore && comments.length <= start + perPage) {
        const { data, headers } = await rawFetch<GiteaComment[]>(this.client, {
          url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues/${encodePathSegment(number, "Number")}/comments`,
          query: { page: String(remotePage), limit: "50" },
        });
        const batch = data ?? [];
        if (batch.length === 0) {
          hasMore = false;
          break;
        }
        comments.push(...batch);
        hasMore = !!parseLinkHeader(headers.get("Link")).next;
        remotePage += 1;
      }
      comments.sort((left, right) => left.id - right.id);

      const items = comments.slice(start, start + perPage).map((raw) => this.mapComment(raw));
      const hasNextPage = hasMore || start + items.length < comments.length;
      return {
        items,
        hasNextPage,
        nextPage: hasNextPage ? page + 1 : undefined,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** Gitea indexes pull requests as issues, so their discussion shares this route. */
  protected override async listPullRequestComments(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListCommentOptions>,
  ): Promise<NumberedPage<Comment>> {
    return this.listIssueComments({ owner, repo, number }, options);
  }

  /**
   * Gitea keys discussion comments by id alone, so the endpoint cannot scope
   * the read. The comment names its issue or pull request by URL and issues
   * share the index space with pulls, so either one matching the requested
   * number passes; anything else answers 404 like it does on GitLab. A
   * payload carrying neither URL skips the check, because rejecting it would
   * fail every read against a server that omits the association. A review
   * comment comes back as 204 with no body and answers 404 too.
   */
  protected override async getIssueComment(
    issue: IssueRef,
    { commentId }: { commentId: string },
  ): Promise<Comment> {
    return this.mapComment(await this.#fetchIssueComment(issue, commentId));
  }

  /** Without either URL the read proves nothing, so a write falls back to the issue's own list. */
  protected override async readCommentToWrite(
    home: Readonly<IssueRef & { kind: "issue" | "pull_request" }>,
    comment: { commentId: string },
  ): Promise<Comment> {
    const data = await this.#fetchIssueComment(home, comment.commentId);
    return data.issue_url || data.pull_request_url
      ? this.mapComment(data)
      : super.readCommentToWrite(home, comment);
  }

  async #fetchIssueComment(
    { owner, repo, number }: IssueRef,
    commentId: string,
  ): Promise<GiteaComment> {
    try {
      const data = await this.client<GiteaComment | undefined>(
        issueCommentPath({ owner, repo }, commentId),
      );
      if (data === undefined || data === null) {
        throw new NotFoundError(`Comment not found: ${commentId}`, { platform: PLATFORM });
      }
      const association = data.issue_url || data.pull_request_url;
      if (
        association &&
        !association.endsWith(`/issues/${number}`) &&
        !association.endsWith(`/pulls/${number}`)
      ) {
        throw new NotFoundError(`Comment not found: ${commentId}`, { platform: PLATFORM });
      }
      return data;
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** Pull-request discussion comments live on the issues endpoint too. */
  protected override async getPullRequestComment(
    { owner, repo, number }: IssueRef,
    { commentId }: { commentId: string },
  ): Promise<Comment> {
    return this.getIssueComment({ owner, repo, number }, { commentId });
  }

  protected override async createIssueComment(
    { owner, repo, number }: IssueRef,
    input: CreateCommentInput,
  ): Promise<Comment> {
    try {
      return this.mapComment(
        await this.client<GiteaComment>(
          `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues/${encodePathSegment(number, "Number")}/comments`,
          { method: "POST", body: { body: input.body } },
        ),
      );
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** Pulls share the issue index, so their conversation comments go through it. */
  protected override async createPullRequestComment(
    { owner, repo, number }: IssueRef,
    input: CreateCommentInput,
  ): Promise<Comment> {
    return this.createIssueComment({ owner, repo, number }, input);
  }

  protected override async listIssueReactions(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListReactionOptions>,
  ): Promise<NumberedPage<Reaction>> {
    return this.listReactions({ owner, repo, number, pullRequest: false }, options);
  }

  /** Gitea indexes pull requests as issues, so their reactions share these routes. */
  protected override async listPullRequestReactions(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListReactionOptions>,
  ): Promise<NumberedPage<Reaction>> {
    return this.listReactions({ owner, repo, number, pullRequest: true }, options);
  }

  /** Item reactions page by count like tags; a comment's come whole and ignore the issue. */
  private async listReactions(
    { owner, repo, number, pullRequest }: KindedIssue,
    options?: WithPage<ListReactionOptions>,
  ): Promise<NumberedPage<Reaction>> {
    try {
      const page = options?.page ?? 1;
      const perPage = options?.perPage ?? 30;
      const base = `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues`;
      const commentId = options?.commentId;
      if (commentId !== undefined) {
        const [reactions] = await Promise.all([
          this.client<GiteaReaction[] | null>(
            `${base}/comments/${encodePathSegment(commentId, "Comment id")}/reactions`,
          ),
          this.assertIssueKind({ owner, repo, number, pullRequest }),
          this.getIssueComment({ owner, repo, number }, { commentId }),
        ]);
        return slicePage((reactions ?? []).map(mapReaction), { page, perPage });
      }

      const [{ data, headers }] = await Promise.all([
        rawFetch<GiteaReaction[] | null>(this.client, {
          url: `${base}/${encodePathSegment(number, "Number")}/reactions`,
          query: { page: String(page), limit: String(perPage) },
        }),
        this.assertIssueKind({ owner, repo, number, pullRequest }),
      ]);
      const total = Number.parseInt(headers.get("x-total-count") ?? "", 10);
      const result = buildPageResult({ items: data ?? [], headers }, mapReaction);
      const hasNextPage =
        result.hasNextPage ||
        (await this.#countedNextPage({ page, perPage }, { served: result.items.length, total }));
      return {
        ...result,
        totalCount: Number.isFinite(total) ? total : undefined,
        hasNextPage,
        nextPage: hasNextPage ? (result.nextPage ?? page + 1) : undefined,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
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

  /** An issue read refuses the wrong kind and wins over the 500 Gitea gives a missing one. */
  private async kindedTimeline(
    target: KindedIssue,
    read: Promise<ContinuedPage<ThreadEvent>>,
  ): Promise<ContinuedPage<ThreadEvent>> {
    const [page, kind] = await Promise.allSettled([read, this.assertIssueKind(target)]);
    if (kind.status === "rejected") throw normalizeError(kind.reason, PLATFORM);
    if (page.status === "rejected") throw normalizeError(page.reason, PLATFORM);
    return page.value;
  }

  /** An issue read tells the kinds apart, so the wrong one is a 404 as on GitLab. */
  private async assertIssueKind({ owner, repo, number, pullRequest }: KindedIssue): Promise<void> {
    const issue = await this.client<GiteaIssue>(
      `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/issues/${encodePathSegment(number, "Number")}`,
    );
    if ((issue.pull_request != null) !== pullRequest) {
      throw wrongIssueKind({ number, pullRequest }, PLATFORM);
    }
  }

  // --- Threads ---

  protected override async listThreads(
    { owner, repo, number }: IssueRef,
    options?: WithPage<ListThreadOptions>,
  ): Promise<NumberedPage<Thread>> {
    try {
      const threads = this.filterThreadsByState(
        (await this.groupedReviewThreads({ owner, repo, number })).map((thread) =>
          this.mapThread(thread),
        ),
        options?.state,
      );
      const perPage = options?.perPage ?? 30;
      const page = options?.page ?? 1;
      const start = (page - 1) * perPage;
      const items = threads.slice(start, start + perPage);
      const hasNextPage = start + items.length < threads.length;
      return {
        items,
        hasNextPage,
        nextPage: hasNextPage ? page + 1 : undefined,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async getThread(
    { owner, repo, number }: IssueRef,
    { threadId }: { threadId: string },
  ): Promise<Thread> {
    try {
      return this.mapThread(await this.findReviewThread({ owner, repo, number, threadId }));
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /**
   * Gitea has no parent id on review comments, so every comment is its own
   * thread and the thread id is that comment id. Mutations address the comment
   * directly instead of rescanning every review on the pull request.
   */
  protected override async replyToThread(
    { owner, repo, number }: IssueRef,
    { threadId, ...input }: ReplyThreadInput & { threadId: string },
  ): Promise<ThreadComment> {
    try {
      const comment = await this.client<GiteaPullReviewComment>(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/${encodePathSegment(number, "Number")}/comments/${encodePathSegment(threadId, "Thread id")}/replies`,
        {
          method: "POST",
          body: { body: input.body },
        },
      );
      return {
        id: String(comment.id),
        body: comment.body,
        author: { login: comment.user?.login ?? "" },
        url: comment.html_url ?? "",
        createdAt: comment.created_at,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** A review comment is an issue comment to Gitea, so the issues route edits it. */
  protected override async updateThreadComment(
    { owner, repo }: IssueRef,
    { commentId, body }: UpdateCommentInput & { threadId: string; commentId: string },
  ): Promise<ThreadComment> {
    try {
      const comment = await this.client<GiteaComment>(
        issueCommentPath({ owner, repo }, commentId),
        {
          method: "PATCH",
          body: { body },
        },
      );
      return {
        id: String(comment.id),
        body: comment.body ?? "",
        author: { login: comment.user?.login ?? "" },
        url: comment.html_url ?? "",
        createdAt: comment.created_at,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  /** Gitea before 1.25 answers 204 to a review comment delete and keeps it, so only a 404 counts as gone. */
  protected override async deleteThreadComment(
    { owner, repo }: IssueRef,
    { commentId }: { threadId: string; commentId: string },
  ): Promise<void> {
    const path = issueCommentPath({ owner, repo }, commentId);
    try {
      await this.client(path, { method: "DELETE" });
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
    try {
      await this.client(path);
    } catch (error) {
      if (error instanceof FetchError && error.status === 404) return;
      throw normalizeError(error, PLATFORM);
    }
    throw new ForgesError(
      `Gitea kept review comment ${commentId} after deleting it. Gitea 1.25 or later deletes review comments`,
      { status: 501, platform: PLATFORM },
    );
  }

  protected override async resolveThread(
    { owner, repo, number }: IssueRef,
    { threadId }: { threadId: string },
  ): Promise<Thread> {
    return this.setReviewThreadResolved({ owner, repo, number, threadId }, true);
  }

  protected override async unresolveThread(
    { owner, repo, number }: IssueRef,
    { threadId }: { threadId: string },
  ): Promise<Thread> {
    return this.setReviewThreadResolved({ owner, repo, number, threadId }, false);
  }

  private async setReviewThreadResolved(
    { owner, repo, number, threadId }: ReviewThreadRef,
    resolved: boolean,
  ): Promise<Thread> {
    try {
      // Unlike the reply endpoint, resolve/unresolve is scoped only by repository
      // and comment id, so the comment must be confirmed to sit on this pull
      // request before it is mutated.
      const thread = await this.findReviewThread({ owner, repo, number, threadId });
      const action = resolved ? "resolve" : "unresolve";
      await this.client(
        `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/comments/${encodePathSegment(threadId, "Thread id")}/${action}`,
        { method: "POST" },
      );
      return { ...this.mapThread(thread), isResolved: resolved };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  private async findReviewThread({
    owner,
    repo,
    number,
    threadId,
  }: ReviewThreadRef): Promise<GiteaReviewThread> {
    const thread = (await this.groupedReviewThreads({ owner, repo, number })).find(
      (candidate) => String(candidate.comments[0]?.id) === threadId,
    );
    if (!thread) {
      throw new NotFoundError(
        `Resource not found: thread ${threadId} on ${owner}/${repo}#${number}`,
        { platform: PLATFORM },
      );
    }
    return thread;
  }

  private async reviewComments(
    { owner, repo, number }: IssueRef,
    reviewId: number,
  ): Promise<GiteaPullReviewComment[]> {
    const comments: GiteaPullReviewComment[] = [];
    let page = 1;
    let hasNextPage = true;
    while (hasNextPage) {
      const { data, headers } = await rawFetch<GiteaPullReviewComment[]>(this.client, {
        url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/${encodePathSegment(number, "Number")}/reviews/${encodePathSegment(reviewId, "Review id")}/comments`,
        query: { page: String(page), limit: "50" },
      });
      const batch = data ?? [];
      if (batch.length === 0) {
        break;
      }
      comments.push(...batch);
      hasNextPage = !!parseLinkHeader(headers.get("Link")).next;
      page += 1;
    }
    return comments;
  }

  /** The reviews route sends no Link, so the walk ends when `x-total-count` reviews were read. */
  private async groupedReviewThreads({
    owner,
    repo,
    number,
  }: IssueRef): Promise<GiteaReviewThread[]> {
    const comments: GiteaPullReviewComment[] = [];
    let page = 1;
    let seen = 0;
    let hasNextPage = true;
    while (hasNextPage) {
      const { data, headers } = await rawFetch<GiteaPullReview[]>(this.client, {
        url: `/repos/${encodePathSegment(owner, "Owner")}/${encodePathSegment(repo, "Repository name")}/pulls/${encodePathSegment(number, "Number")}/reviews`,
        query: { page: String(page), limit: "50" },
      });
      const reviews = data ?? [];
      if (reviews.length === 0) {
        break;
      }
      for (const review of reviews) {
        if (review.comments_count === 0) {
          continue;
        }
        comments.push(...(await this.reviewComments({ owner, repo, number }, review.id)));
      }
      seen += reviews.length;
      const total = Number.parseInt(headers.get("x-total-count") ?? "", 10);
      hasNextPage =
        !!parseLinkHeader(headers.get("Link")).next || (Number.isFinite(total) && seen < total);
      page += 1;
    }

    return comments
      .slice()
      .sort((left, right) => left.id - right.id)
      .map((comment) => ({ comments: [comment] }));
  }
}
