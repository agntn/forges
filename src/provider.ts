/**
 * Runtime contract shared by all git provider implementations.
 */

import { assertAssignees } from "./assignees.ts";
import { cursorScope, decodeCursor, encodeCursor, type PagePosition } from "./cursor.ts";
import { ForgesError, NotFoundError } from "./errors.ts";
import { assertCommitPatchOptions } from "./commit-patch.ts";
import { assertCiId, assertCiJobLogOptions } from "./ci-job-log.ts";
import {
  assertDismissInput,
  assertIssueUpdate,
  assertMergeInput,
  assertPullRequestUpdate,
  assertReviewInput,
} from "./update-input.ts";
import { assertIssueMetadata, hasIssueMetadata, quoted } from "./issue-fields.ts";
import { searchFile } from "./file-search.ts";
import {
  assertRepositoryContentsOptions,
  isCommitSha,
  normalizeRepositoryPath,
} from "./repository-contents.ts";
import { eventsOfKinds, isThreadEventKind, THREAD_EVENT_KINDS } from "./thread-event.ts";
import type {
  AddSubIssueInput,
  BranchPage,
  BranchRequirements,
  CiJob,
  CiJobLog,
  CiJobLogOptions,
  CiJobRerun,
  RerunCiJobOptions,
  CiRun,
  CiRunResource,
  CodeSearchItem,
  CodeSearchOptions,
  CodeSearchResource,
  Comment,
  Commit,
  CommitComparison,
  CommitPatch,
  CommitPatchOptions,
  ContributionTemplate,
  ContributionTemplateKind,
  ContributionTemplateResource,
  ContributionTemplateSummary,
  CommitResource,
  CommitSummary,
  CommitSearchOptions,
  CommitSearchResult,
  CompareCommitsOptions,
  CreateCommentInput,
  CreateIssueInput,
  CreatePullRequestInput,
  CreateReleaseInput,
  Issue,
  IssueDependency,
  IssueDependencyInput,
  IssueFields,
  IssueRef,
  IssueResource,
  Label,
  RepoRef,
  ListCiJobsOptions,
  ListCiRunsOptions,
  ListCommentOptions,
  ListBranchesOptions,
  ListCommitChecksOptions,
  ListCommitOptions,
  ListContributionTemplatesOptions,
  ListEventOptions,
  ListIssueDependenciesOptions,
  ListLabelsOptions,
  ListOptions,
  ListPullRequestChecksOptions,
  ListPullRequestFilesOptions,
  ListPullRequestReviewsOptions,
  ListReactionOptions,
  ListReleasesOptions,
  ListRepositoryTreeOptions,
  ListTagsOptions,
  ListThreadOptions,
  MergePullRequestInput,
  CreatePullRequestReviewInput,
  DismissPullRequestReviewInput,
  Owner,
  PageResult,
  PullRequest,
  ClosingIssue,
  PullRequestCheck,
  PullRequestFile,
  PullRequestResource,
  PullRequestReview,
  PullRequestSearchItem,
  Reaction,
  GlobalPullRequestSearchOptions,
  GlobalPullRequestSearchResult,
  GlobalIssueSearchOptions,
  GlobalIssueSearchResult,
  Release,
  ReleaseResource,
  ReplyThreadInput,
  Repository,
  RepositoryContents,
  RepositoryContentsOptions,
  RepositoryResource,
  RepositoryTreePage,
  SearchPageResult,
  SubIssue,
  SubIssueInput,
  Tag,
  Thread,
  ThreadComment,
  ThreadEvent,
  ThreadEventKind,
  ThreadResource,
  ThreadState,
  UpdateCommentInput,
  UpdateIssueInput,
  UpdatePullRequestInput,
  UpdateReleaseInput,
  User,
  UserResource,
} from "./types.ts";

/**
 * Provider-specific response types consumed by the mapping contract.
 *
 * Concrete providers supply their raw API response types when extending
 * {@link Provider}.
 */
export interface ProviderRawTypes {
  owner: unknown;
  repository: unknown;
  issue: unknown;
  pullRequest: unknown;
  user: unknown;
  thread: unknown;
  comment: unknown;
}

/** A page as a provider that counts pages returns it; the base class writes its cursor. */
export type Numbered<R extends PageResult<unknown>> = Omit<R, "nextCursor"> & {
  hasNextPage: boolean;
  nextPage?: number;
};

/** One counted page of `T`. */
export type NumberedPage<T> = Numbered<PageResult<T>>;

/** One counted page of search hits. */
export type NumberedSearchPage<T> = Numbered<SearchPageResult<T>>;

/** Options as a provider that counts pages reads them. */
export type WithPage<O> = Omit<O, "cursor"> & { page?: number };

/** Options with the cursor read back; a provider that counts pages reads `page`. */
export type Positioned<O> = Omit<O, "cursor"> & { at?: PagePosition; page?: number };

/** A page that names where the next one starts; the base class writes it as a cursor. */
export type Continued<R extends PageResult<unknown>> = Omit<R, "nextCursor"> & {
  next?: PagePosition;
};

/** One continued page of `T`. */
export type ContinuedPage<T> = Continued<PageResult<T>>;

/** One pagination field: its name, its default and, for a page size, its ceiling. */
interface PaginationField {
  label: string;
  fallback: number;
  maximum?: number;
}

const PAGE: PaginationField = { label: "page", fallback: 1 };
const PER_PAGE: PaginationField = { label: "perPage", fallback: 30, maximum: 100 };
/** Paths are short, so a tree page takes the most a forge serves. */
const TREE_PER_PAGE: PaginationField = { ...PER_PAGE, fallback: 100 };

/** A tree read as a provider gets it: sha and page come from the cursor, past page one. */
export interface RepositoryTreeRequest {
  ref?: string;
  path: string;
  perPage: number;
  sha?: string;
  page?: number;
}

/** One page of a tree as a provider returns it; the base class writes the cursor. */
export type RepositoryTreeSlice = Omit<RepositoryTreePage, "nextCursor"> & {
  hasNextPage: boolean;
};

/** Plain JavaScript can pass a number for a path, which would fail deep inside as a TypeError. */
function assertTreeOptions(options: ListRepositoryTreeOptions): void {
  const { path, ref } = options;
  if (
    !["string", "undefined"].includes(typeof path) ||
    !["string", "undefined"].includes(typeof ref)
  ) {
    throw new TypeError(
      "repos.listTree takes { path?: string, ref?: string } as its second argument",
    );
  }
}

/** A tree cursor pins the commit, so a pushed branch can't mix two trees in one walk. */
function treeResume(
  at: PagePosition | undefined,
  platform: string | undefined,
): { sha: string; page: number } | undefined {
  if (at === undefined) return undefined;
  const parts = "token" in at ? at.token.split(":") : [];
  const [sha = "", page = ""] = parts;
  const number = Number(page);
  if (parts.length !== 2 || !isCommitSha(sha) || !Number.isSafeInteger(number) || number < 2) {
    throw new ForgesError("cursor is not one that repos.listTree returned", {
      status: 400,
      platform,
    });
  }
  return { sha, page: number };
}

function paginationPageValue(
  value: number | undefined,
  field: PaginationField & { platform: string | undefined },
): number {
  const { label, fallback, maximum, platform } = field;
  const resolved = value ?? fallback;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < 1 ||
    (maximum !== undefined && resolved > maximum)
  ) {
    const range = maximum === undefined ? "a positive integer" : `an integer from 1 to ${maximum}`;
    throw new ForgesError(`${label} must be ${range}`, { status: 400, platform });
  }
  return resolved;
}

interface ContributionTemplatePagination {
  page: number;
  perPage: number;
}

/** A listing's name and the request it answers, so its cursors fit no other listing or request. */
interface Listing<O> {
  listing: string;
  subject: readonly unknown[];
  options: O | undefined;
}

/** The fields one argument must carry, each a string or an integer. */
type ArgumentType = "string" | "number";
type ArgumentShape = Readonly<Record<string, ArgumentType | readonly ArgumentType[]>>;

const REPO_REF: ArgumentShape = { owner: "string", repo: "string" };
/** An issue key as Gitee prints it: letters and digits, at least one letter. */
const ISSUE_KEY = /^(?=[^A-Za-z]*[A-Za-z])[A-Za-z0-9]+$/;

/** The issue calls a key reaches; sub issues compare numbers and pull requests have them. */
const KEYED_CALL = /^issues\.(?!\w*SubIssue)/;

const ISSUE_REF: ArgumentShape = { ...REPO_REF, number: ["number", "string"] };

const ISSUE_FIELDS_UNSUPPORTED = "Issue types and fields are not supported by this provider";
const DEPENDENCIES_UNSUPPORTED = "Issue dependencies are not supported by this provider";

const COMMENT_EDIT: ArgumentShape = { commentId: "string", body: "string" };
const THREAD_COMMENT: ArgumentShape = { threadId: "string", commentId: "string" };

/** An old positional call would go out as `/repos/undefined`, so it's refused with its shape. */
function assertArgument(
  value: unknown,
  about: { call: string; shape: ArgumentShape; position: "first" | "second" },
): void {
  const { call, shape, position } = about;
  const fields =
    typeof value === "object" && value !== null && !ArrayBuffer.isView(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const fits =
    fields !== undefined &&
    Object.entries(shape).every(([key, type]) =>
      (typeof type === "string" ? [type] : type).includes(typeof fields[key] as ArgumentType),
    );
  if (!fits) {
    throw new TypeError(
      `${call} takes { ${Object.keys(shape).join(", ")} } as its ${position} argument`,
    );
  }
}

function assertRepoRef(repo: RepoRef, call: string): void {
  assertArgument(repo, { call, shape: REPO_REF, position: "first" });
}

/** The second argument, which names what the call acts on inside the first. */
function assertInput(input: unknown, about: { call: string; shape: ArgumentShape }): void {
  assertArgument(input, { ...about, position: "second" });
}

function contributionTemplatePagination(
  options: WithPage<ListContributionTemplatesOptions> | undefined,
  platform: string | undefined,
): ContributionTemplatePagination {
  return {
    page: paginationPageValue(options?.page, { ...PAGE, platform }),
    perPage: paginationPageValue(options?.perPage, { ...PER_PAGE, platform }),
  };
}

function paginateContributionTemplates(
  templates: readonly ContributionTemplateSummary[],
  pagination: ContributionTemplatePagination,
): NumberedPage<ContributionTemplateSummary> {
  const { page, perPage } = pagination;
  const start = (page - 1) * perPage;
  const items = templates.slice(start, start + perPage);
  const hasNextPage = start + items.length < templates.length;
  return {
    items,
    totalCount: templates.length,
    hasNextPage,
    nextPage: hasNextPage ? page + 1 : undefined,
  };
}

function assertReleaseTag(tag: string, platform?: string): void {
  if (tag.trim() === "") {
    throw new ForgesError("Release tag must not be empty", { status: 400, platform });
  }
}

/** Checks shared by pull request and issue search across repositories, before any request. */
function assertGlobalSearch(
  noun: "Pull-request" | "Issue",
  search: GlobalIssueSearchOptions & { query: string; platform?: string },
): void {
  const { query, platform, ...options } = search;
  if (options.author !== undefined && !/^[^\s:'"]+$/u.test(options.author)) {
    throw new ForgesError(`${noun} search author must be a single login`, {
      status: 400,
      platform,
    });
  }
  if (options.owner !== undefined && !/^\S+$/u.test(options.owner)) {
    throw new ForgesError(`${noun} search owner must be one name without spaces`, {
      status: 400,
      platform,
    });
  }
  const labelled = noun === "Issue" && (options.labels?.length ?? 0) > 0;
  const scoped = options.author !== undefined || options.owner !== undefined || labelled;
  if (query.trim() === "" && !scoped) {
    throw new ForgesError(
      noun === "Issue"
        ? "Issue search needs a query, an author, a label or an owner"
        : `${noun} search needs a query, an author or an owner`,
      { status: 400, platform },
    );
  }
  if (options.repo !== undefined && options.owner === undefined) {
    throw new ForgesError(`${noun} search repository scope requires an owner`, {
      status: 400,
      platform,
    });
  }
}

/** Gitea and GitLab split labels on commas and GitHub quotes each one. */
function assertGlobalIssueFilters(
  options: GlobalIssueSearchOptions | undefined,
  platform?: string,
): void {
  if (options?.state !== undefined && !["open", "closed", "all"].includes(options.state)) {
    throw new ForgesError("Issue search state must be open, closed or all", {
      status: 400,
      platform,
    });
  }
  if ((options?.labels?.length ?? 0) > 10) {
    throw new ForgesError("Issue search takes at most 10 labels", { status: 400, platform });
  }
  for (const [index, label] of (options?.labels ?? []).entries()) {
    if (label.trim() === "" || /[,"\p{Cc}]/u.test(label)) {
      throw new ForgesError(
        `Issue search label ${index + 1} must be a name without commas or double quotes`,
        { status: 400, platform },
      );
    }
  }
}

/** A blank comment is never what the caller meant, so it fails here without a request. */
function assertCommentBody(body: string, platform?: string): void {
  if (body.trim() === "") {
    throw new ForgesError("Comment body must not be empty", { status: 400, platform });
  }
}

/** Only GitHub filters by since on the server, so the cut lands here for every forge. */
function commentsSince<P extends PageResult<Comment>>(page: P, since: number): P {
  const { totalCount: _total, ...rest } = page;
  const items = page.items.filter((comment) => Date.parse(comment.updatedAt) >= since);
  return { ...rest, items } as P;
}

/**
 * Abstract base for every git provider.
 *
 * Owns the unified resource surface while concrete providers implement the
 * platform-specific mapping and API operations.
 */
export abstract class Provider<Raw extends ProviderRawTypes = ProviderRawTypes> {
  public readonly repos: Required<RepositoryResource>;
  public readonly contributionTemplates: ContributionTemplateResource;
  public readonly code: CodeSearchResource;
  public readonly ciRuns: Required<CiRunResource>;
  public readonly commits: CommitResource;
  public readonly releases: ReleaseResource;
  public readonly issues: Required<IssueResource>;
  public readonly pullRequests: Required<PullRequestResource>;
  public readonly users: UserResource;
  public readonly threads: ThreadResource;
  /** Named on every refusal from the base class, which runs before any platform code. */
  readonly #platform: string | undefined;
  /** Whether issues go by a text key instead of a count, as Gitee's `I8ZQ2A` does. */
  readonly #issueKeys: boolean;

  protected constructor(platform?: string, options: Readonly<{ issueKeys?: boolean }> = {}) {
    this.#platform = platform;
    this.#issueKeys = options.issueKeys === true;
    this.repos = {
      list: (owner, options) =>
        this.#paged({ listing: "repos.list", subject: [owner], options }, (positioned) =>
          this.listRepos(owner, positioned),
        ),
      get: async (ref) => {
        assertRepoRef(ref, "repos.get");
        return this.getRepo(ref);
      },
      readContents: async (ref, request) => {
        assertRepoRef(ref, "repos.readContents");
        assertInput(request, { call: "repos.readContents", shape: { path: "string" } });
        const { path, ...options } = request;
        assertRepositoryContentsOptions(options, this.#platform);
        const normalizedPath = normalizeRepositoryPath(path, this.#platform);
        return this.readRepositoryContents(ref, { ...options, path: normalizedPath });
      },
      searchFile: async (ref, request) => {
        assertRepoRef(ref, "repos.searchFile");
        assertInput(request, {
          call: "repos.searchFile",
          shape: { path: "string", ref: "string", query: "string" },
        });
        return searchFile(request, (options) => this.readRepositoryContents(ref, options));
      },
      listBranches: async (ref, options = {}) => {
        assertRepoRef(ref, "repos.listBranches");
        if (typeof options !== "object" || options === null || Array.isArray(options)) {
          throw new TypeError(
            "repos.listBranches takes { prefix?, cursor?, perPage? } as its second argument",
          );
        }
        if (Object.hasOwn(options, "at"))
          throw this.#refusal("Pass the previous nextCursor as cursor");
        const { prefix, perPage } = options;
        if (prefix !== undefined && (typeof prefix !== "string" || prefix.length === 0)) {
          throw this.#refusal("prefix must be a non-empty string");
        }
        paginationPageValue(perPage, { ...PER_PAGE, platform: this.#platform });
        return this.#paged(
          {
            listing: "repos.listBranches",
            subject: await this.branchSubject(ref),
            options,
          },
          (positioned) => this.listBranches(ref, positioned),
        );
      },
      getBranchRequirements: async (ref, request) => {
        assertRepoRef(ref, "repos.getBranchRequirements");
        assertInput(request, { call: "repos.getBranchRequirements", shape: { branch: "string" } });
        return this.getBranchRequirements(ref, request);
      },
      listTags: async (ref, options) => {
        assertRepoRef(ref, "repos.listTags");
        return this.#paged(
          { listing: "repos.listTags", subject: [ref.owner, ref.repo], options },
          (positioned) => this.listTags(ref, positioned),
        );
      },
      listLabels: async (ref, options) => {
        assertRepoRef(ref, "repos.listLabels");
        return this.#paged(
          { listing: "repos.listLabels", subject: [ref.owner, ref.repo], options },
          (positioned) => this.listLabels(ref, positioned),
        );
      },
      listTree: async (ref, options = {}) => {
        assertRepoRef(ref, "repos.listTree");
        assertTreeOptions(options);
        const { path = "", ...rest } = options;
        if (rest.ref === "") throw this.#refusal("Tree ref must not be empty");
        const request = {
          ...rest,
          path: normalizeRepositoryPath(path, this.#platform),
          perPage: paginationPageValue(rest.perPage, {
            ...TREE_PER_PAGE,
            platform: this.#platform,
          }),
        };
        return this.#paged<typeof request, RepositoryTreePage>(
          { listing: "repos.listTree", subject: [ref.owner, ref.repo], options: request },
          async ({ at, ...positioned }) => {
            const resume = treeResume(at, this.#platform);
            const { hasNextPage, ...page } = await this.listRepositoryTree(ref, {
              ...positioned,
              ...resume,
            });
            const next = { token: `${page.sha}:${(resume?.page ?? 1) + 1}` };
            return hasNextPage ? { ...page, next } : page;
          },
        );
      },
    };
    this.contributionTemplates = {
      list: async (ref, request) => {
        assertRepoRef(ref, "contributionTemplates.list");
        assertInput(request, { call: "contributionTemplates.list", shape: { kind: "string" } });
        const { owner, repo } = ref;
        const { kind, ...options } = request;
        return this.#paged(
          { listing: "contributionTemplates.list", subject: [owner, repo, kind], options },
          async (paged) => {
            const pagination = contributionTemplatePagination(paged, this.#platform);
            const templates = await this.listContributionTemplates(ref, { kind });
            return paginateContributionTemplates(templates, pagination);
          },
        );
      },
      get: async (ref, request) => {
        assertRepoRef(ref, "contributionTemplates.get");
        assertInput(request, {
          call: "contributionTemplates.get",
          shape: { kind: "string", key: "string" },
        });
        const { kind, key } = request;
        if (key.length === 0) {
          throw this.#refusal("Contribution template key must not be empty");
        }
        const templates = await this.listContributionTemplates(ref, { kind });
        const template = templates.find((candidate) => candidate.key === key);
        if (!template) {
          throw new NotFoundError(`Contribution template not found: ${kind}/${key}`, {
            platform: this.#platform,
          });
        }
        const content = await this.readContributionTemplate(ref, template);
        return { ...template, content };
      },
    };
    this.code = {
      search: async (query, options) => {
        if (query.trim() === "") {
          throw this.#refusal("Code search query must not be empty");
        }
        if (options?.repo !== undefined && options.owner === undefined) {
          throw this.#refusal("Code search repository scope requires an owner");
        }
        return this.#paged({ listing: "code.search", subject: [query], options }, (paged) =>
          this.searchCode(query, paged),
        );
      },
    };
    this.ciRuns = {
      list: async (ref, options) => {
        assertRepoRef(ref, "ciRuns.list");
        return this.#paged(
          { listing: "ciRuns.list", subject: [ref.owner, ref.repo], options },
          (positioned) => this.listCiRuns(ref, positioned),
        );
      },
      listJobs: async (ref, request) => {
        assertRepoRef(ref, "ciRuns.listJobs");
        assertInput(request, { call: "ciRuns.listJobs", shape: { runId: "string" } });
        const { owner, repo } = ref;
        const { runId, ...options } = request;
        assertCiId(runId, { kind: "run", platform: this.#platform });
        const { attempt } = options;
        if (attempt !== undefined) this.#assertPositive(attempt, "attempt");
        const perPage = paginationPageValue(options.perPage, {
          ...PER_PAGE,
          platform: this.#platform,
        });
        return this.#paged(
          { listing: "ciRuns.listJobs", subject: [owner, repo, runId], options },
          (positioned) =>
            attempt === undefined
              ? this.listCiJobs(ref, { ...positioned, perPage, runId })
              : this.listCiJobsForAttempt(ref, { ...positioned, perPage, runId, attempt }),
        );
      },
      readJobLog: async (ref, request) => {
        assertRepoRef(ref, "ciRuns.readJobLog");
        assertInput(request, { call: "ciRuns.readJobLog", shape: { jobId: "string" } });
        const { jobId, ...options } = request;
        assertCiId(jobId, { kind: "job", platform: this.#platform });
        assertCiJobLogOptions(options, this.#platform);
        return this.readCiJobLog(ref, { ...options, jobId });
      },
      rerunJob: async (ref, request) => {
        assertRepoRef(ref, "ciRuns.rerunJob");
        assertInput(request, { call: "ciRuns.rerunJob", shape: { jobId: "string" } });
        const { jobId, signal } = request;
        assertCiId(jobId, { kind: "job", platform: this.#platform });
        signal?.throwIfAborted();
        return this.rerunCiJob(ref, { jobId, signal });
      },
    };
    this.commits = {
      search: async (query, options) => {
        if (query.trim() === "") {
          throw this.#refusal("Commit search query must not be empty");
        }
        if (options?.repo !== undefined && options.owner === undefined) {
          throw this.#refusal("Commit search repository scope requires an owner");
        }
        return this.#paged({ listing: "commits.search", subject: [query], options }, (paged) =>
          this.searchCommits(query, paged),
        );
      },
      list: async (ref, options) => {
        assertRepoRef(ref, "commits.list");
        return this.#paged(
          { listing: "commits.list", subject: [ref.owner, ref.repo], options },
          (positioned) => this.listCommits(ref, positioned),
        );
      },
      get: async (ref, commit) => {
        assertRepoRef(ref, "commits.get");
        assertInput(commit, { call: "commits.get", shape: { sha: "string" } });
        return this.getCommit(ref, { sha: commit.sha });
      },
      listChecks: async (ref, request) => {
        assertRepoRef(ref, "commits.listChecks");
        assertInput(request, { call: "commits.listChecks", shape: { ref: "string" } });
        const { owner, repo } = ref;
        const { ref: revision, ...options } = request;
        if (revision.trim() === "") {
          throw this.#refusal("Commit checks need a SHA, branch or tag");
        }
        return this.#paged(
          { listing: "commits.listChecks", subject: [owner, repo, revision], options },
          (paged) => {
            this.#assertCheckPage(paged);
            return this.listCommitChecks(ref, { ...paged, ref: revision });
          },
        );
      },
      compare: async (ref, request) => {
        assertRepoRef(ref, "commits.compare");
        assertInput(request, {
          call: "commits.compare",
          shape: { base: "string", head: "string" },
        });
        const { owner, repo } = ref;
        const { base, head, ...options } = request;
        if (base.trim() === "" || head.trim() === "") {
          throw this.#refusal("Commit comparison needs a base and a head ref");
        }
        return this.#paged(
          { listing: "commits.compare", subject: [owner, repo, base, head], options },
          (paged) =>
            this.compareCommits(ref, {
              base,
              head,
              page: paged.page ?? 1,
              perPage: paginationPageValue(options.perPage, {
                ...PER_PAGE,
                platform: this.#platform,
              }),
            }),
        );
      },
      readPatch: async (ref, request) => {
        assertRepoRef(ref, "commits.readPatch");
        assertInput(request, { call: "commits.readPatch", shape: { sha: "string" } });
        const { sha, ...options } = request;
        assertCommitPatchOptions(options, this.#platform);
        return this.readCommitPatch(ref, { ...options, sha });
      },
    };
    this.releases = {
      list: async (ref, options) => {
        assertRepoRef(ref, "releases.list");
        return this.#paged(
          { listing: "releases.list", subject: [ref.owner, ref.repo], options },
          (positioned) => this.listReleases(ref, positioned),
        );
      },
      get: async (ref, release) => {
        assertRepoRef(ref, "releases.get");
        assertInput(release, { call: "releases.get", shape: { tag: "string" } });
        assertReleaseTag(release.tag, this.#platform);
        return this.getRelease(ref, { tag: release.tag });
      },
      create: async (ref, input) => {
        assertRepoRef(ref, "releases.create");
        assertInput(input, { call: "releases.create", shape: { tag: "string" } });
        assertReleaseTag(input.tag, this.#platform);
        return this.createRelease(ref, input);
      },
      update: async (ref, request) => {
        assertRepoRef(ref, "releases.update");
        assertInput(request, { call: "releases.update", shape: { tag: "string" } });
        const { tag, ...input } = request;
        assertReleaseTag(tag, this.#platform);
        if (Object.values(input).every((value) => value === undefined)) {
          throw this.#refusal("Release update needs at least one field");
        }
        return this.updateRelease(ref, { ...input, tag });
      },
    };
    this.issues = {
      searchGlobal: async (query, options) => {
        assertGlobalSearch("Issue", { ...options, query, platform: this.#platform });
        assertGlobalIssueFilters(options, this.#platform);
        return this.#paged({ listing: "issues.searchGlobal", subject: [query], options }, (paged) =>
          this.searchIssuesGlobal(query, paged),
        );
      },
      list: async (ref, options) => {
        assertRepoRef(ref, "issues.list");
        return this.#paged(
          { listing: "issues.list", subject: [ref.owner, ref.repo], options },
          (positioned) => this.listIssues(ref, positioned),
        );
      },
      search: async (ref, request) => {
        assertRepoRef(ref, "issues.search");
        assertInput(request, { call: "issues.search", shape: { query: "string" } });
        const { owner, repo } = ref;
        const { query, ...options } = request;
        if (query.trim() === "") {
          throw this.#refusal("Issue search query must not be empty");
        }
        return this.#paged(
          { listing: "issues.search", subject: [owner, repo, query], options },
          (paged) => this.searchIssues(ref, { ...paged, query }),
        );
      },
      get: async (issue) => {
        this.#assertIssue(issue, "issues.get");
        return this.getIssue(issue);
      },
      create: async (ref, input) => {
        assertRepoRef(ref, "issues.create");
        assertAssignees(input.assignees, this.#platform);
        assertIssueMetadata(input, this.#platform);
        await this.#assertIssueFieldsSupported(input);
        return this.createIssue(ref, input);
      },
      update: async (issue, input) => {
        this.#assertIssue(issue, "issues.update");
        assertIssueUpdate(input, this.#platform);
        await this.#assertIssueFieldsSupported(input);
        return this.updateIssue(issue, input);
      },
      getFields: async (ref) => {
        assertRepoRef(ref, "issues.getFields");
        return this.getIssueFields(ref);
      },
      listComments: async (issue, options) => {
        this.#assertIssue(issue, "issues.listComments");
        const since = this.#sinceTime(options?.since);
        const { owner, repo, number } = issue;
        const page = await this.#paged<ListCommentOptions, PageResult<Comment>>(
          { listing: "issues.listComments", subject: [owner, repo, number], options },
          (paged) => {
            this.#assertListPage(paged);
            return this.listIssueComments(issue, paged);
          },
        );
        return since === undefined ? page : commentsSince(page, since);
      },
      getComment: async (issue, comment) => {
        this.#assertIssue(issue, "issues.getComment");
        assertInput(comment, { call: "issues.getComment", shape: { commentId: "string" } });
        return this.getIssueComment(issue, { commentId: comment.commentId });
      },
      createComment: async (issue, input) => {
        this.#assertIssue(issue, "issues.createComment");
        assertCommentBody(input.body, this.#platform);
        return this.createIssueComment(issue, input);
      },
      updateComment: async (issue, input) => {
        this.#assertIssue(issue, "issues.updateComment");
        assertInput(input, { call: "issues.updateComment", shape: COMMENT_EDIT });
        assertCommentBody(input.body, this.#platform);
        const { commentId, body } = input;
        await this.readCommentToWrite({ ...issue, kind: "issue" }, { commentId });
        return this.updateIssueComment(issue, { commentId, body });
      },
      deleteComment: async (issue, comment) => {
        this.#assertIssue(issue, "issues.deleteComment");
        assertInput(comment, { call: "issues.deleteComment", shape: { commentId: "string" } });
        const { commentId } = comment;
        await this.readCommentToWrite({ ...issue, kind: "issue" }, { commentId });
        return this.deleteIssueComment(issue, { commentId });
      },
      listReactions: async (issue, options) => {
        this.#assertIssue(issue, "issues.listReactions");
        const { owner, repo, number } = issue;
        return this.#paged(
          { listing: "issues.listReactions", subject: [owner, repo, number], options },
          (paged) => {
            this.#assertListPage(paged);
            return this.listIssueReactions(issue, paged);
          },
        );
      },
      listEvents: async (issue, options) =>
        this.#listEvents(issue, {
          listing: "issues.listEvents",
          options,
          read: (paged) => this.listIssueEvents(issue, paged),
        }),
      listSubIssues: async (issue, options) => {
        this.#assertIssue(issue, "issues.listSubIssues");
        const { owner, repo, number } = issue;
        return this.#paged(
          { listing: "issues.listSubIssues", subject: [owner, repo, number], options },
          (paged) => {
            this.#assertListPage(paged);
            return this.listSubIssues(issue, paged);
          },
        );
      },
      addSubIssue: async (issue, input) => {
        this.#assertSubIssue(issue, { input, call: "addSubIssue" });
        return this.addSubIssue(issue, input);
      },
      removeSubIssue: async (issue, input) => {
        this.#assertSubIssue(issue, { input, call: "removeSubIssue" });

        return this.removeSubIssue(issue, input);
      },
      listDependencies: async (issue, options = {}) => {
        const listing = "issues.listDependencies";
        this.#assertIssue(issue, listing);
        if (typeof options !== "object" || options === null || Array.isArray(options)) {
          throw new TypeError(
            `${listing} takes { direction?, cursor?, perPage? } as its second argument`,
          );
        }
        const { direction = "blocked_by" } = options;
        if (direction !== "blocked_by" && direction !== "blocking") {
          throw this.#refusal("direction must be blocked_by or blocking");
        }
        const { owner, repo, number } = issue;
        return this.#paged(
          { listing, subject: [owner, repo, number], options: { ...options, direction } },
          (paged) => {
            this.#assertListPage(paged);
            return this.listIssueDependencies(issue, paged);
          },
        );
      },
      addDependency: async (issue, blocker) => {
        this.#assertDependency(issue, { blocker, call: "issues.addDependency" });
        return this.addIssueDependency(issue, blocker);
      },
      removeDependency: async (issue, blocker) => {
        this.#assertDependency(issue, { blocker, call: "issues.removeDependency" });
        return this.removeIssueDependency(issue, blocker);
      },
      transfer: async (issue, target) => {
        this.#assertIssue(issue, "issues.transfer");
        assertInput(target, { call: "issues.transfer", shape: REPO_REF });
        if (
          target.owner.toLowerCase() === issue.owner.toLowerCase() &&
          target.repo.toLowerCase() === issue.repo.toLowerCase()
        ) {
          throw this.#refusal(
            `Issue ${issue.number} is already in ${quoted(`${issue.owner}/${issue.repo}`)}`,
          );
        }
        return this.transferIssue(issue, target);
      },
    };
    this.pullRequests = {
      searchGlobal: async (query, options) => {
        assertGlobalSearch("Pull-request", { ...options, query, platform: this.#platform });
        return this.#paged(
          { listing: "pullRequests.searchGlobal", subject: [query], options },
          (paged) => this.searchPullRequestsGlobal(query, paged),
        );
      },
      list: async (ref, options) => {
        assertRepoRef(ref, "pullRequests.list");
        return this.#paged(
          { listing: "pullRequests.list", subject: [ref.owner, ref.repo], options },
          (paged) => this.listPullRequests(ref, paged),
        );
      },
      listFiles: async (pull, options) => {
        this.#assertIssue(pull, "pullRequests.listFiles");
        const { owner, repo, number } = pull;
        return this.#paged(
          { listing: "pullRequests.listFiles", subject: [owner, repo, number], options },
          (paged) => this.listPullRequestFiles(pull, paged),
        );
      },
      listChecks: async (pull, options) => {
        this.#assertIssue(pull, "pullRequests.listChecks");
        const { owner, repo, number } = pull;
        return this.#paged(
          { listing: "pullRequests.listChecks", subject: [owner, repo, number], options },
          (paged) => {
            this.#assertCheckPage(paged);
            return this.listPullRequestChecks(pull, paged);
          },
        );
      },
      listReviews: async (pull, options) => {
        this.#assertIssue(pull, "pullRequests.listReviews");
        const { owner, repo, number } = pull;
        return this.#paged(
          { listing: "pullRequests.listReviews", subject: [owner, repo, number], options },
          (paged) => this.listPullRequestReviews(pull, paged),
        );
      },
      getReview: async (pull, review) => {
        this.#assertIssue(pull, "pullRequests.getReview");
        assertInput(review, { call: "pullRequests.getReview", shape: { reviewId: "string" } });
        return this.getPullRequestReview(pull, { reviewId: review.reviewId });
      },
      createReview: async (pull, input) => {
        this.#assertIssue(pull, "pullRequests.createReview");
        assertInput(input, { call: "pullRequests.createReview", shape: { event: "string" } });
        assertReviewInput(input, this.#platform);
        return this.createPullRequestReview(pull, input);
      },
      dismissReview: async (pull, input) => {
        this.#assertIssue(pull, "pullRequests.dismissReview");
        assertInput(input, {
          call: "pullRequests.dismissReview",
          shape: { reviewId: "string", message: "string" },
        });
        assertDismissInput(input, this.#platform);
        return this.dismissPullRequestReview(pull, {
          reviewId: input.reviewId,
          message: input.message,
        });
      },
      search: async (ref, request) => {
        assertRepoRef(ref, "pullRequests.search");
        assertInput(request, { call: "pullRequests.search", shape: { query: "string" } });
        const { owner, repo } = ref;
        const { query, ...options } = request;
        if (query.trim() === "") {
          throw this.#refusal("Pull-request search query must not be empty");
        }
        return this.#paged(
          { listing: "pullRequests.search", subject: [owner, repo, query], options },
          (paged) => this.searchPullRequests(ref, { ...paged, query }),
        );
      },
      get: async (pull, options) => {
        this.#assertIssue(pull, "pullRequests.get");
        if (options?.closingIssues !== true) return this.getPullRequest(pull);
        const [pullRequest, closingIssues] = await Promise.all([
          this.getPullRequest(pull),
          this.listClosingIssues(pull),
        ]);
        return { ...pullRequest, closingIssues };
      },
      create: async (ref, input) => {
        assertRepoRef(ref, "pullRequests.create");
        assertAssignees(input.assignees, this.#platform);
        return this.createPullRequest(ref, input);
      },
      update: async (pull, input) => {
        this.#assertIssue(pull, "pullRequests.update");
        assertPullRequestUpdate(input, this.#platform);
        return this.updatePullRequest(pull, input);
      },
      markReady: async (pull) => {
        this.#assertIssue(pull, "pullRequests.markReady");
        return this.markPullRequestReady(pull);
      },
      merge: async (pull, input = {}) => {
        this.#assertIssue(pull, "pullRequests.merge");
        assertMergeInput(input, this.#platform);
        return this.mergePullRequest(pull, input);
      },
      listComments: async (pull, options) => {
        this.#assertIssue(pull, "pullRequests.listComments");
        const since = this.#sinceTime(options?.since);
        const { owner, repo, number } = pull;
        const page = await this.#paged<ListCommentOptions, PageResult<Comment>>(
          { listing: "pullRequests.listComments", subject: [owner, repo, number], options },
          (paged) => {
            this.#assertListPage(paged);
            return this.listPullRequestComments(pull, paged);
          },
        );
        return since === undefined ? page : commentsSince(page, since);
      },
      getComment: async (pull, comment) => {
        this.#assertIssue(pull, "pullRequests.getComment");
        assertInput(comment, { call: "pullRequests.getComment", shape: { commentId: "string" } });
        return this.getPullRequestComment(pull, { commentId: comment.commentId });
      },
      createComment: async (pull, input) => {
        this.#assertIssue(pull, "pullRequests.createComment");
        assertCommentBody(input.body, this.#platform);
        return this.createPullRequestComment(pull, input);
      },
      updateComment: async (pull, input) => {
        this.#assertIssue(pull, "pullRequests.updateComment");
        assertInput(input, { call: "pullRequests.updateComment", shape: COMMENT_EDIT });
        assertCommentBody(input.body, this.#platform);
        const { commentId, body } = input;
        await this.readCommentToWrite({ ...pull, kind: "pull_request" }, { commentId });
        return this.updatePullRequestComment(pull, { commentId, body });
      },
      deleteComment: async (pull, comment) => {
        this.#assertIssue(pull, "pullRequests.deleteComment");
        assertInput(comment, {
          call: "pullRequests.deleteComment",
          shape: { commentId: "string" },
        });
        const { commentId } = comment;
        await this.readCommentToWrite({ ...pull, kind: "pull_request" }, { commentId });
        return this.deletePullRequestComment(pull, { commentId });
      },
      listReactions: async (pull, options) => {
        this.#assertIssue(pull, "pullRequests.listReactions");
        const { owner, repo, number } = pull;
        return this.#paged(
          { listing: "pullRequests.listReactions", subject: [owner, repo, number], options },
          (paged) => {
            this.#assertListPage(paged);
            return this.listPullRequestReactions(pull, paged);
          },
        );
      },
      listEvents: async (pull, options) =>
        this.#listEvents(pull, {
          listing: "pullRequests.listEvents",
          options,
          read: (paged) => this.listPullRequestEvents(pull, paged),
        }),
    };
    this.users = {
      get: (username) => this.getUser(username),
      authenticated: () => this.getAuthenticatedUser(),
    };
    this.threads = {
      list: async (pull, options) => {
        this.#assertIssue(pull, "threads.list");
        const { owner, repo, number } = pull;
        return this.#paged(
          { listing: "threads.list", subject: [owner, repo, number], options },
          (paged) => this.listThreads(pull, paged),
        );
      },
      get: async (pull, thread) => {
        this.#assertIssue(pull, "threads.get");
        assertInput(thread, { call: "threads.get", shape: { threadId: "string" } });
        return this.getThread(pull, { threadId: thread.threadId });
      },
      reply: async (pull, request) => {
        this.#assertIssue(pull, "threads.reply");
        assertInput(request, { call: "threads.reply", shape: { threadId: "string" } });
        return this.replyToThread(pull, request);
      },
      resolve: async (pull, thread) => {
        this.#assertIssue(pull, "threads.resolve");
        assertInput(thread, { call: "threads.resolve", shape: { threadId: "string" } });
        return this.resolveThread(pull, { threadId: thread.threadId });
      },
      unresolve: async (pull, thread) => {
        this.#assertIssue(pull, "threads.unresolve");
        assertInput(thread, { call: "threads.unresolve", shape: { threadId: "string" } });
        return this.unresolveThread(pull, { threadId: thread.threadId });
      },
      updateComment: async (pull, input) => {
        this.#assertIssue(pull, "threads.updateComment");
        assertInput(input, {
          call: "threads.updateComment",
          shape: { ...THREAD_COMMENT, body: "string" },
        });
        assertCommentBody(input.body, this.#platform);
        const { threadId, commentId, body } = input;
        await this.#assertThreadComment(pull, { threadId, commentId });
        return this.updateThreadComment(pull, { threadId, commentId, body });
      },
      deleteComment: async (pull, comment) => {
        this.#assertIssue(pull, "threads.deleteComment");
        assertInput(comment, { call: "threads.deleteComment", shape: THREAD_COMMENT });
        const { threadId, commentId } = comment;
        await this.#assertThreadComment(pull, { threadId, commentId });
        return this.deleteThreadComment(pull, { threadId, commentId });
      },
    };
  }

  /** Several forges address a review comment by id alone, so the thread vouches for it before any write. */
  async #assertThreadComment(
    pull: IssueRef,
    { threadId, commentId }: Readonly<{ threadId: string; commentId: string }>,
  ): Promise<void> {
    const thread = await this.getThread(pull, { threadId });
    if (!thread.comments.some((comment) => comment.id === commentId)) {
      throw new NotFoundError(`Comment not found: ${commentId}`, { platform: this.#platform });
    }
  }

  /** Reads the page a cursor names and writes the next; URLs stay on {@link cursorOrigin}. */
  async #paged<O extends { cursor?: string }, R extends PageResult<unknown>>(
    source: Listing<O>,
    read: (positioned: Positioned<O>) => Promise<Continued<R> | Numbered<R>>,
  ): Promise<R> {
    const { listing, subject, options } = source;
    if (options !== undefined && Object.hasOwn(options, "page")) {
      throw this.#refusal("page is gone: pass the nextCursor of the previous page as cursor");
    }
    const { cursor, ...rest } = options ?? ({} as O);
    const scope = cursorScope([...subject, rest]);
    const at =
      cursor === undefined
        ? undefined
        : decodeCursor(cursor, {
            listing,
            origin: this.cursorOrigin(),
            platform: this.#platform,
            scope,
            key: this.cursorKey(),
          });
    const page = at !== undefined && "page" in at ? at.page : undefined;
    const positioned = {
      ...rest,
      ...(at ? { at } : {}),
      ...(page ? { page } : {}),
    } as Positioned<O>;
    const answer = (await read(positioned)) as Continued<R> & Partial<Numbered<R>>;
    const { next, hasNextPage, nextPage, ...result } = answer;
    const position: PagePosition | undefined =
      next ?? (hasNextPage ? { page: nextPage ?? (page ?? 1) + 1 } : undefined);
    if (position === undefined) return result as unknown as R;
    const nextCursor = encodeCursor(position, { listing, scope, key: this.cursorKey() });
    return { ...result, nextCursor } as unknown as R;
  }

  /** The key that signs URL cursors; none leaves them unsigned, fine when no token rides along. */
  protected cursorKey(): Uint8Array | undefined {
    return undefined;
  }

  /** The origin a next-page URL in a cursor must keep; none refuses URL cursors. */
  protected cursorOrigin(): string | undefined {
    return undefined;
  }

  #assertIssue(issue: IssueRef, call: string): void {
    assertArgument(issue, { call, shape: ISSUE_REF, position: "first" });
    this.#assertIssueNumber(issue, call);
  }

  /** A number can still be `NaN` or `1.5`. */
  #assertIssueNumber(issue: IssueRef, call: string): void {
    if (typeof issue.number === "string" && this.#issueKeys && KEYED_CALL.test(call)) {
      if (!ISSUE_KEY.test(issue.number)) {
        throw this.#refusal("Number must be a positive integer or an issue key such as I8ZQ2A");
      }
      return;
    }
    this.#assertPositive(issue.number as number, "Number");
  }

  #assertPositive(value: number, field: string): void {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw this.#refusal(`${field} must be a positive integer`);
    }
  }

  #refusal(message: string): ForgesError {
    return new ForgesError(message, { status: 400, platform: this.#platform });
  }

  #sinceTime(since: string | undefined): number | undefined {
    if (since === undefined) return undefined;
    const time = Date.parse(since);
    if (Number.isNaN(time)) throw this.#refusal("since must be an ISO 8601 date");
    return time;
  }

  #assertCheckPage(options: WithPage<ListPullRequestChecksOptions> | undefined): void {
    const page = paginationPageValue(options?.page, { ...PAGE, platform: this.#platform });
    const perPage = paginationPageValue(options?.perPage, {
      ...PER_PAGE,
      platform: this.#platform,
    });
    if (!Number.isSafeInteger(page * perPage + 1)) {
      throw this.#refusal("Check pagination exceeds the safe integer range");
    }
  }

  /** Gitea cuts discussions and comment reactions locally, where a zero page never ends. */
  #assertListPage(options: WithPage<ListCommentOptions> | undefined): void {
    paginationPageValue(options?.page, { ...PAGE, platform: this.#platform });
    paginationPageValue(options?.perPage, { ...PER_PAGE, platform: this.#platform });
  }

  /** Kinds join the cursor scope, so a cursor keeps its filter. */
  async #listEvents(
    issue: IssueRef,
    source: Readonly<{
      listing: "issues.listEvents" | "pullRequests.listEvents";
      options: ListEventOptions | undefined;
      read: (paged: Positioned<ListEventOptions>) => Promise<ContinuedPage<ThreadEvent>>;
    }>,
  ): Promise<PageResult<ThreadEvent>> {
    this.#assertIssue(issue, source.listing);
    const kinds = this.#eventKinds(source.options?.kinds);
    const { owner, repo, number } = issue;
    const page = await this.#paged<ListEventOptions, PageResult<ThreadEvent>>(
      { listing: source.listing, subject: [owner, repo, number], options: source.options },
      (paged) => {
        this.#assertListPage(paged);
        return source.read(paged);
      },
    );
    return kinds === undefined ? page : eventsOfKinds(page, kinds);
  }

  /** An empty list could mean every kind or none, so it's refused. */
  #eventKinds(kinds: unknown): ReadonlySet<ThreadEventKind> | undefined {
    if (kinds === undefined) return undefined;
    const known = THREAD_EVENT_KINDS.join(", ");
    if (!Array.isArray(kinds) || kinds.length === 0) {
      throw this.#refusal(`kinds must list at least one of ${known}`);
    }
    const stray = kinds.findIndex((kind) => !isThreadEventKind(kind));
    if (stray !== -1) {
      throw this.#refusal(
        `Unknown event kind ${quoted(String(kinds[stray]))}; kinds takes ${known}`,
      );
    }
    return new Set(kinds as ThreadEventKind[]);
  }

  /** An issue can't be its own child, so that call never needs the network to fail. */
  #assertSubIssue(
    issue: IssueRef,
    { input, call }: Readonly<{ input: SubIssueInput; call: string }>,
  ): void {
    this.#assertIssue(issue, `issues.${call}`);
    assertInput(input, { call: `issues.${call}`, shape: { subIssue: "number" } });
    this.#assertPositive(input.subIssue, "Sub-issue");
    if (input.subIssue === issue.number) {
      throw this.#refusal(`Issue ${issue.number} cannot be a sub-issue of itself`);
    }
  }

  #assertDependency(
    issue: IssueRef,
    { blocker, call }: Readonly<{ blocker: IssueDependencyInput; call: string }>,
  ): void {
    this.#assertIssue(issue, call);
    assertInput(blocker, { call, shape: ISSUE_REF });
    this.#assertIssueNumber(blocker, call);
    if (
      blocker.number === issue.number &&
      blocker.owner.toLowerCase() === issue.owner.toLowerCase() &&
      blocker.repo.toLowerCase() === issue.repo.toLowerCase()
    ) {
      throw this.#refusal(`Issue ${issue.number} cannot block itself`);
    }
    blocker.signal?.throwIfAborted();
  }

  /** A forge without types or fields would drop them without a word, so the write never starts. */
  async #assertIssueFieldsSupported(input: UpdateIssueInput): Promise<void> {
    if (!this.supportsIssueFields() && hasIssueMetadata(input)) {
      await this.#unsupported(ISSUE_FIELDS_UNSUPPORTED);
    }
  }

  #unsupported(message: string): Promise<never> {
    return Promise.reject(new ForgesError(message, { status: 501, platform: this.#platform }));
  }

  protected abstract mapOwner(raw: Raw["owner"]): Owner;
  protected abstract mapRepository(raw: Raw["repository"]): Repository;
  protected abstract mapIssue(raw: Raw["issue"]): Issue;
  protected abstract mapPullRequest(raw: Raw["pullRequest"]): PullRequest;
  protected abstract mapUser(raw: Raw["user"]): User;
  protected abstract mapThread(raw: Raw["thread"]): Thread;
  protected abstract mapComment(raw: Raw["comment"]): Comment;

  protected abstract listRepos(
    owner: string,
    options?: Positioned<ListOptions>,
  ): Promise<ContinuedPage<Repository>>;
  protected abstract getRepo(repo: RepoRef): Promise<Repository>;
  protected listContributionTemplates(
    _repo: RepoRef,
    _templates: { kind: ContributionTemplateKind },
  ): Promise<ContributionTemplateSummary[]> {
    return this.#unsupported("Contribution template discovery is not supported by this provider");
  }
  protected readRepositoryContents(
    _repo: RepoRef,
    _request: RepositoryContentsOptions & { path: string },
  ): Promise<RepositoryContents> {
    return this.#unsupported("Repository contents reads are not supported by this provider");
  }
  /** A host alone can't tell two installations or accounts apart. */
  protected branchSubject({
    owner,
    repo,
  }: RepoRef): readonly unknown[] | Promise<readonly unknown[]> {
    return [this.#platform, this.cursorOrigin(), owner, repo];
  }
  protected listBranches(
    _repo: RepoRef,
    _options?: Positioned<ListBranchesOptions>,
  ): Promise<Continued<BranchPage>> {
    return this.#unsupported("Branch listing is not supported by this provider");
  }
  protected getBranchRequirements(
    _repo: RepoRef,
    _request: Readonly<{ branch: string }>,
  ): Promise<BranchRequirements> {
    return this.#unsupported("Branch requirements are not supported by this provider");
  }
  protected listTags(
    _repo: RepoRef,
    _options?: Positioned<ListTagsOptions>,
  ): Promise<ContinuedPage<Tag>> {
    return this.#unsupported("Tag listing is not supported by this provider");
  }
  protected listLabels(
    _repo: RepoRef,
    _options?: Positioned<ListLabelsOptions>,
  ): Promise<ContinuedPage<Label>> {
    return this.#unsupported("Label listing is not supported by this provider");
  }
  protected listRepositoryTree(
    _repo: RepoRef,
    _request: RepositoryTreeRequest,
  ): Promise<RepositoryTreeSlice> {
    return this.#unsupported("Repository tree listing is not supported by this provider");
  }
  protected readContributionTemplate(
    _repo: RepoRef,
    _template: ContributionTemplateSummary,
  ): Promise<ContributionTemplate["content"]> {
    return this.#unsupported("Contribution template reads are not supported by this provider");
  }
  protected searchCode(
    _query: string,
    _options?: Positioned<CodeSearchOptions>,
  ): Promise<NumberedSearchPage<CodeSearchItem> | Continued<SearchPageResult<CodeSearchItem>>> {
    return this.#unsupported("Code search is not supported by this provider");
  }
  protected listCiRuns(
    _repo: RepoRef,
    _options?: Positioned<ListCiRunsOptions>,
  ): Promise<ContinuedPage<CiRun> | NumberedPage<CiRun>> {
    return this.#unsupported("CI-run listing is not supported by this provider");
  }
  protected listCiJobs(
    _repo: RepoRef,
    _request: Positioned<ListCiJobsOptions> & { runId: string },
  ): Promise<ContinuedPage<CiJob>> {
    return this.#unsupported("CI-job listing is not supported by this provider");
  }
  protected listCiJobsForAttempt(
    _repo: RepoRef,
    _request: WithPage<Required<ListCiJobsOptions>> & { runId: string },
  ): Promise<NumberedPage<CiJob>> {
    return this.#unsupported("This provider cannot list jobs by attempt");
  }
  protected rerunCiJob(_repo: RepoRef, _request: RerunCiJobOptions): Promise<CiJobRerun> {
    return this.#unsupported("This provider cannot rerun CI jobs");
  }
  protected readCiJobLog(
    _repo: RepoRef,
    _request: CiJobLogOptions & { jobId: string },
  ): Promise<CiJobLog> {
    return this.#unsupported("CI-job log reads are not supported by this provider");
  }
  protected searchPullRequestsGlobal(
    _query: string,
    _options?: WithPage<GlobalPullRequestSearchOptions>,
  ): Promise<Numbered<GlobalPullRequestSearchResult>> {
    return this.#unsupported("Global pull-request search is not supported by this provider");
  }
  protected searchIssuesGlobal(
    _query: string,
    _options?: WithPage<GlobalIssueSearchOptions>,
  ): Promise<Numbered<GlobalIssueSearchResult>> {
    return this.#unsupported("Global issue search is not supported by this provider");
  }
  protected searchCommits(
    _query: string,
    _options?: WithPage<CommitSearchOptions>,
  ): Promise<Numbered<CommitSearchResult>> {
    return this.#unsupported("Commit search is not supported by this provider");
  }
  protected listCommits(
    _repo: RepoRef,
    _options?: Positioned<ListCommitOptions>,
  ): Promise<ContinuedPage<CommitSummary>> {
    return this.#unsupported("Commit listing is not supported by this provider");
  }
  protected abstract getCommit(repo: RepoRef, commit: { sha: string }): Promise<Commit>;
  protected listCommitChecks(
    _repo: RepoRef,
    _request: WithPage<ListCommitChecksOptions> & { ref: string },
  ): Promise<NumberedPage<PullRequestCheck>> {
    return this.#unsupported("Commit checks are not supported by this provider");
  }
  protected compareCommits(
    _repo: RepoRef,
    _request: WithPage<CompareCommitsOptions> & { base: string; head: string },
  ): Promise<Numbered<CommitComparison>> {
    return this.#unsupported("Commit comparison is not supported by this provider");
  }
  protected readCommitPatch(
    _repo: RepoRef,
    _request: CommitPatchOptions & { sha: string },
  ): Promise<CommitPatch> {
    return this.#unsupported("Commit patch reads are not supported by this provider");
  }
  protected listReleases(
    _repo: RepoRef,
    _options?: Positioned<ListReleasesOptions>,
  ): Promise<ContinuedPage<Release>> {
    return this.#unsupported("Releases are not supported by this provider");
  }
  protected getRelease(_repo: RepoRef, _release: { tag: string }): Promise<Release> {
    return this.#unsupported("Releases are not supported by this provider");
  }
  protected createRelease(_repo: RepoRef, _input: CreateReleaseInput): Promise<Release> {
    return this.#unsupported("Release creation is not supported by this provider");
  }
  protected updateRelease(
    _repo: RepoRef,
    _input: UpdateReleaseInput & { tag: string },
  ): Promise<Release> {
    return this.#unsupported("Release updates are not supported by this provider");
  }
  protected abstract listIssues(
    repo: RepoRef,
    options?: Positioned<ListOptions>,
  ): Promise<ContinuedPage<Issue>>;
  protected searchIssues(
    _repo: RepoRef,
    _request: WithPage<ListOptions> & { query: string },
  ): Promise<NumberedSearchPage<Issue>> {
    return this.#unsupported("Issue search is not supported by this provider");
  }
  protected abstract getIssue(issue: IssueRef): Promise<Issue>;
  protected abstract createIssue(repo: RepoRef, input: CreateIssueInput): Promise<Issue>;
  protected updateIssue(_issue: IssueRef, _input: UpdateIssueInput): Promise<Issue> {
    return this.#unsupported("Issue updates are not supported by this provider");
  }
  /** Whether `createIssue` and `updateIssue` set the type and fields they are given. */
  protected supportsIssueFields(): boolean {
    return false;
  }
  protected getIssueFields(_repo: RepoRef): Promise<IssueFields> {
    return this.#unsupported(ISSUE_FIELDS_UNSUPPORTED);
  }
  /** A provider that counts pages reads `page`; one that follows the forge's own cursor reads `at`. */
  protected abstract listPullRequests(
    repo: RepoRef,
    options?: Positioned<ListOptions>,
  ): Promise<NumberedPage<PullRequest> | ContinuedPage<PullRequest>>;
  protected listPullRequestFiles(
    _pull: IssueRef,
    _options?: Positioned<ListPullRequestFilesOptions>,
  ): Promise<ContinuedPage<PullRequestFile>> {
    return this.#unsupported("Pull request file listing is not supported by this provider");
  }
  protected listPullRequestChecks(
    _pull: IssueRef,
    _options?: WithPage<ListPullRequestChecksOptions>,
  ): Promise<NumberedPage<PullRequestCheck>> {
    return this.#unsupported("Pull request checks are not supported by this provider");
  }
  protected listPullRequestReviews(
    _pull: IssueRef,
    _options?: WithPage<ListPullRequestReviewsOptions>,
  ): Promise<NumberedPage<PullRequestReview>> {
    return this.#unsupported("Pull request reviews are not supported by this provider");
  }
  protected getPullRequestReview(
    _pull: IssueRef,
    _review: { reviewId: string },
  ): Promise<PullRequestReview> {
    return this.#unsupported("Individual pull request reviews are not supported by this provider");
  }
  protected createPullRequestReview(
    _pull: IssueRef,
    _input: CreatePullRequestReviewInput,
  ): Promise<PullRequestReview> {
    return this.#unsupported("Submitting pull request reviews is not supported by this provider");
  }
  protected dismissPullRequestReview(
    _pull: IssueRef,
    _input: DismissPullRequestReviewInput,
  ): Promise<PullRequestReview> {
    return this.#unsupported("Dismissing pull request reviews is not supported by this provider");
  }
  protected searchPullRequests(
    _repo: RepoRef,
    _request: WithPage<ListOptions> & { query: string },
  ): Promise<NumberedSearchPage<PullRequestSearchItem>> {
    return this.#unsupported("Pull-request search is not supported by this provider");
  }
  protected abstract getPullRequest(pull: IssueRef): Promise<PullRequest>;
  /** Null means the provider cannot tell which issues a pull request closes. */
  protected listClosingIssues(_pull: IssueRef): Promise<ClosingIssue[] | null> {
    return Promise.resolve(null);
  }
  protected abstract createPullRequest(
    repo: RepoRef,
    input: CreatePullRequestInput,
  ): Promise<PullRequest>;
  protected updatePullRequest(
    _pull: IssueRef,
    _input: UpdatePullRequestInput,
  ): Promise<PullRequest> {
    return this.#unsupported("Pull request updates are not supported by this provider");
  }
  protected markPullRequestReady(_pull: IssueRef): Promise<PullRequest> {
    return this.#unsupported("Marking a draft ready for review is not supported by this provider");
  }
  protected mergePullRequest(_pull: IssueRef, _input: MergePullRequestInput): Promise<PullRequest> {
    return this.#unsupported("Pull request merges are not supported by this provider");
  }
  protected abstract listIssueComments(
    issue: IssueRef,
    options?: Positioned<ListCommentOptions>,
  ): Promise<ContinuedPage<Comment>>;
  protected abstract listPullRequestComments(
    pull: IssueRef,
    options?: Positioned<ListCommentOptions>,
  ): Promise<ContinuedPage<Comment>>;
  protected abstract getIssueComment(
    issue: IssueRef,
    comment: { commentId: string },
  ): Promise<Comment>;
  protected abstract getPullRequestComment(
    pull: IssueRef,
    comment: { commentId: string },
  ): Promise<Comment>;
  protected createIssueComment(_issue: IssueRef, _input: CreateCommentInput): Promise<Comment> {
    return this.#unsupported("Issue comments are not supported by this provider");
  }
  protected createPullRequestComment(
    _pull: IssueRef,
    _input: CreateCommentInput,
  ): Promise<Comment> {
    return this.#unsupported("Pull request comments are not supported by this provider");
  }
  /** The read every comment write starts with. It has to prove the comment sits on `home`. */
  protected readCommentToWrite(
    home: Readonly<IssueRef & { kind: "issue" | "pull_request" }>,
    comment: { commentId: string },
  ): Promise<Comment> {
    return home.kind === "issue"
      ? this.getIssueComment(home, comment)
      : this.getPullRequestComment(home, comment);
  }
  protected updateIssueComment(
    _issue: IssueRef,
    _input: UpdateCommentInput & { commentId: string },
  ): Promise<Comment> {
    return this.#unsupported("Editing issue comments is not supported by this provider");
  }
  protected deleteIssueComment(_issue: IssueRef, _comment: { commentId: string }): Promise<void> {
    return this.#unsupported("Deleting issue comments is not supported by this provider");
  }
  protected updatePullRequestComment(
    _pull: IssueRef,
    _input: UpdateCommentInput & { commentId: string },
  ): Promise<Comment> {
    return this.#unsupported("Editing pull request comments is not supported by this provider");
  }
  protected deletePullRequestComment(
    _pull: IssueRef,
    _comment: { commentId: string },
  ): Promise<void> {
    return this.#unsupported("Deleting pull request comments is not supported by this provider");
  }
  protected updateThreadComment(
    _pull: IssueRef,
    _input: UpdateCommentInput & { threadId: string; commentId: string },
  ): Promise<ThreadComment> {
    return this.#unsupported("Editing review thread comments is not supported by this provider");
  }
  protected deleteThreadComment(
    _pull: IssueRef,
    _comment: { threadId: string; commentId: string },
  ): Promise<void> {
    return this.#unsupported("Deleting review thread comments is not supported by this provider");
  }
  protected listIssueReactions(
    _issue: IssueRef,
    _options?: WithPage<ListReactionOptions>,
  ): Promise<NumberedPage<Reaction>> {
    return this.#unsupported("Issue reactions are not supported by this provider");
  }
  protected listIssueEvents(
    _issue: IssueRef,
    _options?: Positioned<ListEventOptions>,
  ): Promise<ContinuedPage<ThreadEvent>> {
    return this.#unsupported("Issue events are not supported by this provider");
  }
  protected listPullRequestEvents(
    _pull: IssueRef,
    _options?: Positioned<ListEventOptions>,
  ): Promise<ContinuedPage<ThreadEvent>> {
    return this.#unsupported("Pull request events are not supported by this provider");
  }
  protected listSubIssues(
    _issue: IssueRef,
    _options?: WithPage<ListCommentOptions>,
  ): Promise<NumberedPage<SubIssue>> {
    return this.#unsupported("Sub-issues are not supported by this provider");
  }
  protected addSubIssue(_issue: IssueRef, _input: AddSubIssueInput): Promise<Issue> {
    return this.#unsupported("Sub-issues are not supported by this provider");
  }
  protected removeSubIssue(_issue: IssueRef, _input: SubIssueInput): Promise<Issue> {
    return this.#unsupported("Sub-issues are not supported by this provider");
  }
  protected listIssueDependencies(
    _issue: IssueRef,
    _options?: WithPage<ListIssueDependenciesOptions>,
  ): Promise<NumberedPage<IssueDependency>> {
    return this.#unsupported(DEPENDENCIES_UNSUPPORTED);
  }
  protected addIssueDependency(_issue: IssueRef, _blocker: IssueDependencyInput): Promise<Issue> {
    return this.#unsupported(DEPENDENCIES_UNSUPPORTED);
  }
  protected removeIssueDependency(
    _issue: IssueRef,
    _blocker: IssueDependencyInput,
  ): Promise<Issue> {
    return this.#unsupported(DEPENDENCIES_UNSUPPORTED);
  }
  protected transferIssue(_issue: IssueRef, _target: RepoRef): Promise<Issue> {
    return this.#unsupported("Transferring issues is not supported by this provider");
  }
  protected listPullRequestReactions(
    _pull: IssueRef,
    _options?: WithPage<ListReactionOptions>,
  ): Promise<NumberedPage<Reaction>> {
    return this.#unsupported("Pull request reactions are not supported by this provider");
  }
  protected abstract getUser(username: string): Promise<User>;
  protected abstract getAuthenticatedUser(): Promise<User>;
  protected abstract listThreads(
    pull: IssueRef,
    options?: WithPage<ListThreadOptions>,
  ): Promise<NumberedPage<Thread>>;
  protected abstract getThread(pull: IssueRef, thread: { threadId: string }): Promise<Thread>;
  protected abstract replyToThread(
    pull: IssueRef,
    input: ReplyThreadInput & { threadId: string },
  ): Promise<ThreadComment>;
  protected abstract resolveThread(pull: IssueRef, thread: { threadId: string }): Promise<Thread>;
  protected abstract unresolveThread(pull: IssueRef, thread: { threadId: string }): Promise<Thread>;

  protected filterThreadsByState(threads: Thread[], state?: ThreadState): Thread[] {
    if (state === undefined || state === "all") {
      return threads;
    }
    const resolved = state === "resolved";
    return threads.filter((thread) => thread.isResolved === resolved);
  }
}
