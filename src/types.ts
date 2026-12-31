/**
 * Core contracts for the unified abstract git provider API.
 * Normalizes across GitHub, GitLab, Gitea, and GitBucket APIs.
 */

/**
 * User information
 */
export interface User {
  id: string;
  login: string;
  name: string;
  email: string;
  avatarUrl: string;
  isAdmin: boolean;
  bio: string;
  company: string;
  location: string;
  website: string;
  followers: number;
  following: number;
  createdAt: string;
  url: string;
}

/**
 * Repository owner information
 */
export interface Owner {
  login: string;
  avatarUrl: string;
}

/** A repository's immediate upstream when it is a fork. */
export interface RepositoryParent {
  fullName: string;
  url: string;
}

/** The authenticated viewer's highest repository role, or `null` when the API omits it. */
export type RepositoryPermission = "none" | "read" | "triage" | "write" | "maintain" | "admin";

/** How a repository lands pull requests, and how GitHub words a squash commit. */
export interface RepositoryMergeSettings {
  /** What `pullRequests.merge` takes here, in this order. GitLab never lists `rebase`. */
  methods: MergeMethod[];
  /** The method the platform preselects, or null when it has no default. */
  defaultMethod: MergeMethod | null;
  /** GitHub's `squash_merge_commit_title`, such as `COMMIT_OR_PR_TITLE`. */
  squashTitle: string | null;
  /** GitHub's `squash_merge_commit_message`, such as `COMMIT_MESSAGES`. */
  squashMessage: string | null;
  /** Whether the head branch goes away after a merge, null when unreported. */
  deleteBranchOnMerge: boolean | null;
}

/**
 * Repository information
 */
export interface Repository {
  id: string;
  name: string;
  fullName: string;
  description: string;
  private: boolean;
  archived?: boolean;
  disabled?: boolean;
  /** Whether Issues is enabled, even with an empty backlog. */
  hasIssues?: boolean;
  /** Whether Discussions is enabled, regardless of activity. */
  hasDiscussions?: boolean;
  defaultBranch: string;
  url: string;
  cloneUrl: string;
  isFork: boolean;
  /** Null when the repository has no upstream or the platform hides it. */
  parent: RepositoryParent | null;
  /** Null when the platform omits access metadata for the current viewer. */
  viewerPermission: RepositoryPermission | null;
  /** Null when kept back (GitHub without push, GitLab anonymous) or moot, as on Artifacts. */
  merge: RepositoryMergeSettings | null;
  owner: Owner;
  /** ISO 8601 creation time, absent where the platform leaves it out. */
  createdAt?: string;
  /** Last change the platform reports. GitLab counts any project activity. */
  updatedAt?: string;
  /** Last push, only on platforms that track one. */
  pushedAt?: string;
}

/** Contribution workflow that a repository template belongs to. */
export type ContributionTemplateKind = "issue" | "pull_request";

/**
 * Scope that supplied the effective template. Group and instance are available
 * to providers that expose those origins; use unknown when the API hides them.
 */
export type ContributionTemplateScope = "repository" | "owner" | "group" | "instance" | "unknown";

/**
 * One effective contribution template without its potentially large body.
 * The provider-issued key is opaque and must be passed back unchanged to `get`.
 */
export interface ContributionTemplateSummary {
  kind: ContributionTemplateKind;
  key: string;
  name: string;
  /** Repository-local, owner-level, or another platform inheritance scope. */
  scope: ContributionTemplateScope;
  inherited: boolean;
  /** Repository holding the winning file, or null when the platform hides it. */
  sourceRepository: string | null;
  /** Repository-relative path of the winning file, or null when the platform hides it. */
  sourcePath: string | null;
  /** Ref used to read the winning file, or null when the platform hides it. */
  sourceRef: string | null;
}

/** One effective contribution template with its complete source body. */
export interface ContributionTemplate extends ContributionTemplateSummary {
  content: string;
}

/** Pagination for one contribution-template kind. */
export interface ListContributionTemplatesOptions {
  cursor?: string;
  perPage?: number;
}

/** Provider-independent lifecycle state of a CI run. */
export type CiRunStatus = "queued" | "in_progress" | "waiting" | "completed";

/** Provider-independent terminal outcome, or null while no outcome exists. */
export type CiRunConclusion =
  | "success"
  | "failure"
  | "cancelled"
  | "skipped"
  | "neutral"
  | "timed_out"
  | "action_required"
  | "stale"
  | "startup_failure"
  | null;

/** One GitHub Actions run, GitLab pipeline, or Gitea Actions run. */
export interface CiRun {
  id: string;
  /** Workflow or pipeline name; the workflow file on Gitea and Forgejo. */
  name: string | null;
  /** What started the run, in the platform's words: `push`, `schedule`. */
  event: string | null;
  branch: string;
  revision: string;
  status: CiRunStatus;
  conclusion: CiRunConclusion;
  url: string;
}

/** One step of a CI job. Times are ISO 8601, null when the step never ran. */
export interface CiJobStep {
  number: number;
  name: string;
  status: CiRunStatus;
  conclusion: CiRunConclusion;
  startedAt: string | null;
  completedAt: string | null;
}

/** One job of a CI run. GitLab reports no steps, so its steps are empty. */
export interface CiJob {
  id: string;
  runId: string;
  /** The workflow attempt GitHub reports for this job. */
  attempt?: number;
  name: string;
  status: CiRunStatus;
  conclusion: CiRunConclusion;
  startedAt: string | null;
  completedAt: string | null;
  url: string;
  steps: CiJobStep[];
}

/** Pagination for the jobs of one CI run. */
export interface ListCiJobsOptions {
  /** GitHub only. Omit for the latest jobs. */
  attempt?: number;
  cursor?: string;
  perPage?: number;
}

export interface RerunCiJobOptions {
  jobId: string;
  /** Cancellation stops a pending request, not a running workflow. */
  signal?: AbortSignal;
}

/** A receipt, not a passing check. */
export interface CiJobRerun {
  accepted: true;
  /** The original job, not its replacement. */
  jobId: string;
  runId: string;
}

/** Continuation and output bounds for a job log read. */
export interface CiJobLogOptions {
  offset?: number;
  maxChars?: number;
}

/**
 * One bounded slice of a job log. Timestamps and ANSI escapes are removed; on
 * GitHub, Gitea and Forgejo 17 each step is a `--- step N name: conclusion`
 * section, failing steps first, and a long failing step opens with its end and
 * the offset of its start. `started` is false when no runner took the job,
 * so it has no log; Forgejo 16 answers not found for it instead. On GitHub
 * such a finished job can bring `reason`, its annotations' words for why.
 * `logComplete` is false when the log was longer than the read keeps and only
 * its end is here. Continue with jobId and nextOffset.
 */
export interface CiJobLog {
  jobId: string;
  name: string;
  status: CiRunStatus;
  conclusion: CiRunConclusion;
  started: boolean;
  reason?: string[];
  logComplete: boolean;
  content: string;
  offset: number;
  nextOffset: number | null;
  truncated: boolean;
  length: number;
}

/** A check or pipeline on a commit, with or without a pull request. */
export interface PullRequestCheck {
  id: string;
  /** The GitHub App that reported this check run. */
  appId?: string;
  name: string;
  status: CiRunStatus;
  conclusion: CiRunConclusion;
  url: string;
  /** The start of what a GitHub check run says about itself, build link included. */
  summary?: string;
}

/**
 * Issue state
 */
export type IssueState = "open" | "closed";

/** What a forge shows after `#`: a count everywhere but Gitee, whose issues go by text like `I8ZQ2A`. */
export type IssueNumber = number | string;

/**
 * Issue information
 */
export interface Issue {
  id: string;
  number: IssueNumber;
  title: string;
  body: string;
  state: IssueState;
  labels: string[];
  author: {
    login: string;
  };
  assignees: Array<{ login: string }>;
  createdAt: string;
  updatedAt: string;
  url: string;
  /** Name of the issue type, null when it has none. Missing where the forge has no types. */
  type?: string | null;
  /** Field name to value. Missing where the forge has no issue fields. */
  fields?: Record<string, IssueFieldValue>;
  /** Open blockers. A missing count isn't zero. */
  openBlockers?: number;
}

/** Text, a YYYY-MM-DD date or an option name; a number; or a multi-select's option names. */
export type IssueFieldValue = string | number | string[];

/** How an issue field holds its value. */
export type IssueFieldKind = "text" | "number" | "date" | "singleSelect" | "multiSelect";

/** One issue type a repository accepts. */
export interface IssueType {
  name: string;
  description: string;
}

/** One issue field a repository accepts. */
export interface IssueField {
  name: string;
  kind: IssueFieldKind;
  description: string;
  /** The option names a select field takes; empty for the other kinds. */
  options: string[];
}

/** Every issue type and field a repository accepts, for a create or update to name. */
export interface IssueFields {
  types: IssueType[];
  fields: IssueField[];
}

/** A search hit keeps the repository needed to open the issue. */
export interface GlobalIssueSearchItem extends Issue {
  repository: string;
}

/** Native query scope, filters, ordering and pagination for issue search across repositories. */
export interface GlobalIssueSearchOptions extends GlobalPullRequestSearchOptions {
  state?: IssueState | "all";
  /** Label names an issue must all carry. */
  labels?: string[];
}

/** Search can match more issues than the provider exposes. */
export interface GlobalIssueSearchResult extends SearchPageResult<GlobalIssueSearchItem> {
  /** Hits the provider lets callers page through; null when it sets no cap. */
  resultLimit: number | null;
}

/** Pull-request fields available directly from every provider's search response. */
export interface PullRequestSearchItem extends Issue {
  number: number;
  merged: boolean;
  draft: boolean;
}

/** A search hit keeps the repository needed to open the pull request. */
export interface GlobalPullRequestSearchItem extends PullRequestSearchItem {
  repository: string;
}

/** Native query scope, ordering and pagination for search across repositories. */
export interface GlobalPullRequestSearchOptions {
  /** Login of the author; each provider turns it into its own filter. */
  author?: string;
  owner?: string;
  repo?: string;
  cursor?: string;
  perPage?: number;
  sort?: "created" | "updated" | "comments";
  order?: "asc" | "desc";
}

/** Search can match more pull requests than the provider exposes. */
export interface GlobalPullRequestSearchResult extends SearchPageResult<GlobalPullRequestSearchItem> {
  /** Hits the provider lets callers page through; null when it sets no cap. */
  resultLimit: number | null;
}

/** Pull request information. */
export interface PullRequest extends PullRequestSearchItem {
  sourceBranch: string;
  targetBranch: string;
  mergeCommitSha: string;
  /** When the pull request was merged; null until it is. */
  mergedAt: string | null;
  /** Who merged it; null until merged, or when the provider's response leaves it out. */
  mergedBy: { login: string } | null;
  headSha: string;
  /** GitHub's source repository, null if unavailable. */
  headRepository?: string | null;
  /** Maintainer edits on an open GitHub fork. Missing isn't false. */
  maintainerCanModify?: boolean;
  /** Users GitHub still lists for review, not draft reviews. */
  requestedReviewers?: Array<{ login: string }>;
  /** Teams GitHub still lists for review. Missing isn't an empty list. */
  requestedTeams?: Array<{ slug: string; name: string }>;
  mergeable: boolean | null;
  mergeStatus: string;
  /**
   * Issues the pull request closes when merged. Present only when the read asks for
   * it with `closingIssues`; null when the provider cannot report them, so unknown
   * never reads as none.
   */
  closingIssues?: ClosingIssue[] | null;
  /** Why assignees asked for on `create` didn't land. Only a create that lost some has it. */
  assignmentError?: string;
}

/** An issue a pull request closes on merge; it may live in another repository. */
export interface ClosingIssue {
  number: number;
  title: string;
  state: IssueState;
  url: string;
}

/** Extra data a single pull-request read may fetch. */
export interface GetPullRequestOptions {
  /** Also fetch the issues the pull request closes, at the cost of one more request. */
  closingIssues?: boolean;
}

/** Normalized status of one changed file. */
export type ChangedFileStatus = "added" | "modified" | "removed" | "renamed" | "copied" | "unknown";

/** One changed file. Counts are null when the provider does not report them. */
export interface ChangedFile {
  path: string;
  status: ChangedFileStatus;
  additions: number | null;
  deletions: number | null;
}

/** Changed-file status exposed by pull-request reads. */
export type PullRequestFileStatus = ChangedFileStatus;

/** Changed file exposed by pull-request reads. */
export interface PullRequestFile extends ChangedFile {}

/** Verdict of one pull-request review. */
export type PullRequestReviewState =
  | "approved"
  | "changes_requested"
  | "commented"
  | "dismissed"
  | "pending";

/** One review on a pull request. On GitLab one reviewer's stance, its id that user's id. */
export interface PullRequestReview {
  id: string;
  state: PullRequestReviewState;
  body: string;
  author: {
    login: string;
  };
  /** Commit the review was given against, or empty when the platform records none. */
  revision: string;
  /** When the review was given, or empty when the platform records no time. */
  submittedAt: string;
  url: string;
}

/** What a submitted review does to the pull request. */
export type PullRequestReviewEvent = "approve" | "request_changes" | "comment";

/** One inline comment sent with a new review, on a line of the diff. */
export interface PullRequestReviewCommentInput {
  path: string;
  /** Line in the file on `side`; the last line of a range. */
  line: number;
  /** `right`, the default, is the new file; `left` the old one. */
  side?: "left" | "right";
  /** First line of a multi-line comment, on the same side. */
  startLine?: number;
  body: string;
}

/** Input for submitting a pull request review. */
export interface CreatePullRequestReviewInput {
  event: PullRequestReviewEvent;
  /** Only an approval can go without a summary, even with inline comments. */
  body?: string;
  comments?: PullRequestReviewCommentInput[];
}

/** Input for dismissing a pull request review. */
export interface DismissPullRequestReviewInput {
  /** Review id from `listReviews`, not an inline comment id. */
  reviewId: string;
  /** Why it no longer applies, shown beside the review. */
  message: string;
}

/** One commit author or committer identity from git metadata. */
export interface CommitIdentity {
  name: string;
  email: string;
  date: string;
}

/** One commit summary without changed-file rows. */
export interface CommitSummary {
  sha: string;
  message: string;
  author: CommitIdentity;
  committer: CommitIdentity;
  parents: string[];
  url: string;
}

/** A commit search hit identifies its repository so it can be opened with commits.get. */
export interface CommitSearchItem extends CommitSummary {
  repository: string;
}

/** Native commit query scope and pagination. Date qualifiers stay in the query. */
export interface CommitSearchOptions {
  owner?: string;
  repo?: string;
  cursor?: string;
  perPage?: number;
}

/** Search may match more commits than the provider allows callers to retrieve. */
export interface CommitSearchResult extends SearchPageResult<CommitSearchItem> {
  /** Hits the provider lets callers page through; null when it sets no cap. */
  resultLimit: number | null;
}

/** One commit with normalized metadata and changed-file rows. filesComplete is null when provider or safety limits prevent certainty. */
export interface Commit extends CommitSummary {
  files: ChangedFile[];
  filesComplete: boolean | null;
}

/** Availability of one provider patch. */
export type CommitPatchState = "included" | "binary" | "unavailable";

/** Provider patch material before it is rendered into a bounded stream. */
export interface CommitPatchFile {
  path: string;
  previousPath: string | null;
  status: ChangedFileStatus;
  state: CommitPatchState;
  patch: string;
}

/** Selection and continuation options for a commit patch read. */
export interface CommitPatchOptions {
  path?: string;
  offset?: number;
  maxChars?: number;
}

/** One bounded slice. Continue with sha, nextOffset, and the same non-null path. */
export interface CommitPatch {
  sha: string;
  path: string | null;
  content: string;
  offset: number;
  nextOffset: number | null;
  truncated: boolean;
  filesComplete: boolean | null;
  states: Record<CommitPatchState, number>;
}

/** How head relates to base in a comparison. */
export type CommitComparisonStatus = "identical" | "ahead" | "behind" | "diverged";

/** Paging for the commits of a comparison. */
export interface CompareCommitsOptions {
  cursor?: string;
  perPage?: number;
}

/**
 * Commits reachable from head but not from base, as `git log base..head` lists them, oldest
 * first. totalCount is the whole range. Only GitHub reports the commits head lacks, so status,
 * behindBy and mergeBaseSha are null elsewhere. files is the net change from the merge base to
 * head on the first page, null on later pages and on Gitea, which returns no such list.
 */
export interface CommitComparison extends PageResult<CommitSummary> {
  totalCount: number;
  status: CommitComparisonStatus | null;
  aheadBy: number;
  behindBy: number | null;
  mergeBaseSha: string | null;
  files: ChangedFile[] | null;
  filesComplete: boolean | null;
}

/** Kind of one entry in a repository tree. */
export type RepositoryEntryType = "file" | "directory" | "symlink" | "submodule";

/** One entry of a repository directory. size is null when the platform leaves it out. */
export interface RepositoryEntry {
  name: string;
  path: string;
  type: RepositoryEntryType;
  size: number | null;
}

/** Revision and continuation options for a repository contents read. */
export interface RepositoryContentsOptions {
  /** Branch, tag or commit. Defaults to the default branch. */
  ref?: string;
  offset?: number;
  maxChars?: number;
}

/** Find a literal on a single line at a branch, tag or commit. */
export interface RepositoryFileSearchOptions {
  path: string;
  ref: string;
  query: string;
  context?: number;
  offset?: number;
}

/** One hit per matching line, with up to 100 characters on either side. */
export interface RepositoryFileMatch {
  line: number;
  before: string;
  match: string;
  after: string;
}

/** Only a complete search can rule out a match. */
export interface RepositoryFileSearch {
  path: string;
  sha: string;
  matches: RepositoryFileMatch[];
  complete: boolean;
  nextOffset: number | null;
  skipped: "binary" | "directory" | "oversized" | "unreadable" | null;
}

/** One bounded slice of a file. Continue with sha and nextOffset. */
export interface RepositoryFileContents {
  type: "file";
  path: string;
  /** Commit the read resolved ref to. */
  sha: string;
  /** Size in bytes. */
  size: number;
  /** True when the bytes are not UTF-8 text; content is then empty. */
  binary: boolean;
  content: string;
  offset: number;
  nextOffset: number | null;
  truncated: boolean;
}

/** One directory listing. entriesComplete is null when the platform caps the listing. */
export interface RepositoryDirectoryContents {
  type: "directory";
  path: string;
  /** Commit the read resolved ref to. */
  sha: string;
  entries: RepositoryEntry[];
  entriesComplete: boolean | null;
}

/** What one path of a repository holds at a commit. */
export type RepositoryContents = RepositoryFileContents | RepositoryDirectoryContents;

/** One path of a recursive tree listing. size is null unless the forge reports a file's bytes. */
export interface RepositoryTreeEntry {
  /** From the repository root, without a leading slash. */
  path: string;
  type: RepositoryEntryType;
  size: number | null;
}

/** Options for a recursive tree listing. */
export interface ListRepositoryTreeOptions {
  /** Branch, tag or commit. Defaults to the default branch. */
  ref?: string;
  /** Directory to list below. Defaults to the repository root. */
  path?: string;
  cursor?: string;
  /** Paths per page, 1 to 100. Defaults to 100. */
  perPage?: number;
}

/** One page of every path below a directory, all from one commit. */
export interface RepositoryTreePage extends PageResult<RepositoryTreeEntry> {
  /** Commit the first page resolved ref to. Every later page reads the same one. */
  sha: string;
  path: string;
  /** True when the forge cut the tree short; list a narrower path for the rest. */
  truncated: boolean;
}

/** One release: a tag with notes. Keyed by tag everywhere, because GitLab releases have no id. */
export interface Release {
  /** Platform id, or the tag name on GitLab. */
  id: string;
  tag: string;
  name: string;
  body: string;
  /** GitLab has no drafts, so always false there. */
  draft: boolean;
  /** GitLab has no pre-releases, so always false there. */
  prerelease: boolean;
  author: {
    login: string;
  };
  createdAt: string;
  /** Empty for a GitHub draft, which has no publication yet. */
  publishedAt: string;
  url: string;
}

/** List options for repository releases. */
export interface ListReleasesOptions {
  cursor?: string;
  perPage?: number;
}

/** A branch head. An unknown flag isn't false. */
export interface Branch {
  name: string;
  sha: string | null;
  isDefault: boolean | null;
  isProtected: boolean | null;
}

/** Prefixes match the branch name, case included. */
export interface ListBranchesOptions {
  prefix?: string;
  cursor?: string;
  perPage?: number;
}

export interface BranchPage extends PageResult<Branch> {
  /** More refs to read, or the forge cut the listing short. */
  incomplete: boolean;
}

/** Requirements visible to the caller, including checks that never ran. */
export interface BranchRequirements {
  branch: string;
  /** A null appId lets any app report that name. */
  requiredChecks: { name: string; appId: string | null }[];
  /** A workflow file identifies what must run, not the names of its checks. */
  requiredWorkflows: {
    repositoryId: string;
    path: string;
    ref: string | null;
    sha: string | null;
  }[];
  /** The highest visible minimum, or null when no count can be confirmed. */
  requiredApprovals: number | null;
  /** An incomplete source can hide stricter requirements. */
  unavailable: ("branchProtection" | "rulesets")[];
}

/** One Git tag of a repository. */
export interface Tag {
  name: string;
  /** The commit, peeled past an annotated tag. Null when the tag points at a tree or blob. */
  sha: string | null;
}

/** List options for repository tags. */
export interface ListTagsOptions {
  cursor?: string;
  perPage?: number;
}

/** One label a repository's issues can carry. */
export interface Label {
  name: string;
  /** Six hex digits without the leading `#`, or null when the forge sends none. */
  color: string | null;
  /** Empty when the label has none. */
  description: string;
}

/** List options for repository labels. */
export interface ListLabelsOptions {
  cursor?: string;
  perPage?: number;
}

/** Input for creating a release. */
export interface CreateReleaseInput {
  tag: string;
  name?: string;
  body?: string;
  /** Branch or commit to tag when the tag does not exist yet. */
  ref?: string;
  /** GitLab has no drafts and rejects true. */
  draft?: boolean;
  /** GitLab has no pre-releases and rejects true. */
  prerelease?: boolean;
}

/** Input for updating a release. Omitted fields keep their value. */
export interface UpdateReleaseInput {
  name?: string;
  body?: string;
  /** GitLab has no drafts and rejects true. */
  draft?: boolean;
  /** GitLab has no pre-releases and rejects true. */
  prerelease?: boolean;
}

/** One page of a listing; pass `nextCursor` back as `cursor`, it's absent on the last page. */
export interface PageResult<T> {
  items: T[];
  totalCount?: number;
  nextCursor?: string;
}

/** Paginated search results, including whether the response is known to be partial. */
export interface SearchPageResult<T> extends PageResult<T> {
  incomplete: boolean;
}

/** One normalized file match from repository code search. */
export interface CodeSearchItem {
  repository: string;
  path: string;
  url: string;
}

/** Pagination and optional repository scope for code search. */
export interface CodeSearchOptions {
  owner?: string;
  repo?: string;
  cursor?: string;
  perPage?: number;
}

/**
 * List operation options
 */
export interface ListOptions {
  cursor?: string;
  perPage?: number;
  state?: IssueState | "all";
}

/** List options for repository CI runs. */
export interface ListCiRunsOptions {
  cursor?: string;
  perPage?: number;
  branch?: string;
  /** The workflow file (`test.yml`) or, on GitHub, its id; the pipeline name on GitLab. */
  workflow?: string;
}

/** List options for repository commits. */
export interface ListCommitOptions {
  cursor?: string;
  perPage?: number;
  ref?: string;
  path?: string;
  since?: string;
  until?: string;
}

/**
 * Input for creating an issue
 */
export interface CreateIssueInput {
  title: string;
  body: string;
  labels?: string[];
  /** Assignee logins. GitLab Free accepts only one. */
  assignees?: string[];
  /** Issue type name, one of `issues.getFields`. GitHub only. */
  type?: string;
  /** Field name to value, names from `issues.getFields`. GitHub organizations only. */
  fields?: Record<string, IssueFieldValue>;
}

/**
 * Input for creating a pull request
 */
export interface CreatePullRequestInput {
  title: string;
  body: string;
  sourceBranch: string;
  targetBranch: string;
  draft?: boolean;
  /** Assignee logins. GitLab Free accepts only one. */
  assignees?: string[];
}

/**
 * Input for updating an issue. Omitted fields keep their value, and the
 * assignee and label lists change by the logins and names given, so the ones
 * already there stay unless they are removed.
 */
export interface UpdateIssueInput extends UpdateDiscussionInput {
  /** Issue type name to set, one of `issues.getFields`. GitHub only. */
  type?: string;
  /** Drops the issue type. */
  clearType?: boolean;
  /** Field name to value; fields not named keep theirs. GitHub organizations only. */
  fields?: Record<string, IssueFieldValue>;
  /** Field names to empty. */
  clearFields?: string[];
}

/** What an issue and a pull request update share. */
export interface UpdateDiscussionInput {
  title?: string;
  body?: string;
  /** Closes or reopens it. */
  state?: IssueState;
  /** GitLab Free keeps one assignee. */
  addAssignees?: string[];
  removeAssignees?: string[];
  /** Gitea rejects a label that neither the repository nor its organization has. */
  addLabels?: string[];
  removeLabels?: string[];
}

/**
 * Input for updating a pull request, with the same rules as an issue update.
 * `draft` stays out: none of the three REST edit routes takes it.
 */
export interface UpdatePullRequestInput extends UpdateDiscussionInput {
  /** Closes or reopens it. A merged pull request stays merged. */
  state?: IssueState;
}

/** How a merge lands the pull request's commits on the target branch. */
export type MergeMethod = "merge" | "squash" | "rebase";

/**
 * Input for merging a pull request. Omitted fields leave the choice to the
 * platform.
 */
export interface MergePullRequestInput {
  /**
   * A merge commit, one squashed commit, or the commits rebased without a merge
   * commit. Omitted, GitHub and Gitea make a merge commit and GitLab follows the
   * project's merge method and squash setting. GitLab rejects `rebase`: the
   * project, not the request, decides whether it rebases.
   */
  method?: MergeMethod;
  /**
   * Merges only while this is still the head commit, so a push after the last
   * review or check run fails the merge instead of landing unseen.
   */
  headSha?: string;
  /** Subject of the merge or squash commit. */
  title?: string;
  /** Body of the merge or squash commit. GitLab takes it only with a title. */
  message?: string;
}

/**
 * One comment in an issue or pull-request discussion
 */
export interface Comment {
  id: string;
  body: string;
  author: {
    login: string;
  };
  url: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * List operation options for discussion comments
 */
export interface ListCommentOptions {
  cursor?: string;
  perPage?: number;
  /** Only comments created or edited at or after this ISO 8601 time, sticky edits included. */
  since?: string;
}

/**
 * Input for a new comment in an issue or pull-request discussion
 */
export interface CreateCommentInput {
  body: string;
}

/** The new body of a comment that already exists. It replaces the old one whole. */
export interface UpdateCommentInput {
  body: string;
}

/** One repository by its owner and name, the first argument of every repository call. */
export interface RepoRef {
  owner: string;
  repo: string;
}

/** One issue or pull request by its repository and number. */
export interface IssueRef extends RepoRef {
  number: IssueNumber;
}

/** A linked issue, even after it closes. */
export interface IssueDependency extends Issue {
  /** The linked issue's own `owner/name`. */
  repository: string;
}

/** Cancellation stops the lookups, not a write already sent. */
export interface IssueDependencyInput extends IssueRef {
  signal?: AbortSignal;
}

/** Which side of the link to read. */
export interface ListIssueDependenciesOptions {
  /** Defaults to `blocked_by`: what's holding this issue up? */
  direction?: "blocked_by" | "blocking";
  cursor?: string;
  perPage?: number;
}

/** A child of a parent issue, which may live in another repository of the same owner. */
export interface SubIssue extends Issue {
  /** `owner/name` of the repository the child lives in. */
  repository: string;
}

/** Which issue of the parent's repository to hang under it or take off it. */
export interface SubIssueInput {
  /** The child's number, never the platform's internal id. */
  subIssue: number;
}

/** Hanging a child under a parent. */
export interface AddSubIssueInput extends SubIssueInput {
  /** Move a child that already has another parent instead of refusing it. */
  replaceParent?: boolean;
}

/** One emoji reaction on an issue, a pull request or one of their discussion comments. */
export interface Reaction {
  /** GitHub's name, `+1` to `eyes`. An emoji GitHub can't react with keeps the forge's own. */
  content: string;
  user: {
    login: string;
  };
  createdAt: string;
}

/** List options for reactions. Without `commentId` they are the reactions on the item itself. */
export interface ListReactionOptions {
  /** A discussion comment under the issue or pull request, by the id the comment reads return. */
  commentId?: string;
  cursor?: string;
  perPage?: number;
}

/** What a timeline event is about. `other` covers whatever the forge names some other way. */
export type ThreadEventKind =
  | "comment"
  | "review"
  | "review_comment"
  | "commit"
  | "label"
  | "state_change"
  | "assignment"
  | "mention"
  | "referenced"
  | "reaction"
  | "issue_type"
  | "other";

/** The issue, pull request or commit that mentioned the thread an event sits on. */
export interface EventReference {
  /** `owner/name`, often a different repository from the thread's own. */
  repository: string;
  kind: "issue" | "pull_request" | "discussion" | "commit";
  /** Null for a commit, and where the forge leaves the number out. */
  number: IssueNumber | null;
  /** Null for an issue or pull request. */
  sha: string | null;
  /** Null where the forge names only the number, as GitLab does. */
  title: string | null;
  /** `open`, `closed` or `merged`, null where the forge leaves it out. */
  state: "open" | "closed" | "merged" | null;
  url: string | null;
}

/** One entry on the timeline of an issue or pull request. */
export interface ThreadEvent {
  id: string;
  kind: ThreadEventKind;
  /** The verb, such as `closed` or `labelled`, else `other`. */
  action: string;
  /** One line in the forge's words, ready for a list row. */
  summary: string;
  actor: { login: string } | null;
  /** Null when the forge gave the event no time. */
  createdAt: string | null;
  /** Who mentioned this thread, on a `referenced` event whose source the forge names. */
  reference: EventReference | null;
}

/** List options for timeline events, oldest first. */
export interface ListEventOptions {
  /** Kinds to keep, filtered per page, so a page can come back short. */
  kinds?: ThreadEventKind[];
  cursor?: string;
  perPage?: number;
}

/** List operation options for pull-request files. */
export interface ListPullRequestFilesOptions {
  cursor?: string;
  perPage?: number;
}

/** List operation options for pull-request checks. */
export interface ListPullRequestChecksOptions {
  cursor?: string;
  perPage?: number;
}

/** List operation options for the checks of one commit. */
export interface ListCommitChecksOptions {
  cursor?: string;
  perPage?: number;
}

/** List operation options for pull-request reviews. */
export interface ListPullRequestReviewsOptions {
  cursor?: string;
  perPage?: number;
}

/**
 * Review-thread state filter
 */
export type ThreadState = "unresolved" | "resolved" | "all";

/**
 * One comment inside a review thread
 */
export interface ThreadComment {
  id: string;
  body: string;
  author: {
    login: string;
  };
  url: string;
  createdAt: string;
}

/**
 * Pull-request review thread
 */
export interface Thread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  startLine: number | null;
  comments: ThreadComment[];
}

/**
 * List operation options for review threads
 */
export interface ListThreadOptions {
  cursor?: string;
  perPage?: number;
  state?: ThreadState;
}

/**
 * Input for replying inside an existing review thread
 */
export interface ReplyThreadInput {
  body: string;
}

/**
 * Provider configuration. A key not listed here is refused.
 */
export interface ProviderConfig {
  baseURL?: string;
  /** Renew the token, not the account or its permissions. */
  token?: string | (() => string | Promise<string>);
  /** Receives the signed request, including its abort signal. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Email a Bitbucket API token logs in with. Only `bitbucket` reads it. */
  username?: string;
  /** Cloudflare account that owns the Artifacts namespaces. Only `artifacts` reads it. */
  accountId?: string;
  cache?: {
    enabled?: boolean;
    ttl?: number;
    prefix?: string;
  };
  gitlab?: {
    projectIdCacheMax?: number;
    projectIdCacheTtl?: number;
  };
}

/**
 * Resource accessor for repositories
 */
export interface RepositoryResource {
  list(owner: string, options?: ListOptions): Promise<PageResult<Repository>>;
  get(repo: RepoRef): Promise<Repository>;
  readContents(
    repo: RepoRef,
    options: RepositoryContentsOptions & { path: string },
  ): Promise<RepositoryContents>;
  searchFile(repo: RepoRef, options: RepositoryFileSearchOptions): Promise<RepositoryFileSearch>;
  /** Optional for standalone resources. Every Provider supplies it. */
  listBranches?(repo: RepoRef, options?: ListBranchesOptions): Promise<BranchPage>;
  getBranchRequirements?(repo: RepoRef, request: { branch: string }): Promise<BranchRequirements>;
  listTags(repo: RepoRef, options?: ListTagsOptions): Promise<PageResult<Tag>>;
  listLabels(repo: RepoRef, options?: ListLabelsOptions): Promise<PageResult<Label>>;
  listTree(repo: RepoRef, options?: ListRepositoryTreeOptions): Promise<RepositoryTreePage>;
}

/** Resource accessor for effective repository contribution templates. */
export interface ContributionTemplateResource {
  list(
    repo: RepoRef,
    options: ListContributionTemplatesOptions & { kind: ContributionTemplateKind },
  ): Promise<PageResult<ContributionTemplateSummary>>;
  get(
    repo: RepoRef,
    template: { kind: ContributionTemplateKind; key: string },
  ): Promise<ContributionTemplate>;
}

/** Resource accessor for repository code search. */
export interface CodeSearchResource {
  search(query: string, options?: CodeSearchOptions): Promise<SearchPageResult<CodeSearchItem>>;
}

/** Resource accessor for repository CI runs. */
export interface CiRunResource {
  list(repo: RepoRef, options?: ListCiRunsOptions): Promise<PageResult<CiRun>>;
  listJobs(
    repo: RepoRef,
    options: ListCiJobsOptions & { runId: string },
  ): Promise<PageResult<CiJob>>;
  readJobLog(repo: RepoRef, options: CiJobLogOptions & { jobId: string }): Promise<CiJobLog>;
  /** GitHub reruns dependent jobs too. */
  rerunJob?(repo: RepoRef, job: RerunCiJobOptions): Promise<CiJobRerun>;
}

/** Resource accessor for commits. */
export interface CommitResource {
  search(query: string, options?: CommitSearchOptions): Promise<CommitSearchResult>;
  list(repo: RepoRef, options?: ListCommitOptions): Promise<PageResult<CommitSummary>>;
  get(repo: RepoRef, commit: { sha: string }): Promise<Commit>;
  /** Checks for a SHA, branch or tag, in the rows pullRequests.listChecks returns. */
  listChecks(
    repo: RepoRef,
    options: ListCommitChecksOptions & { ref: string },
  ): Promise<PageResult<PullRequestCheck>>;
  compare(
    repo: RepoRef,
    options: CompareCommitsOptions & { base: string; head: string },
  ): Promise<CommitComparison>;
  readPatch(repo: RepoRef, options: CommitPatchOptions & { sha: string }): Promise<CommitPatch>;
}

/** Resource accessor for releases. */
export interface ReleaseResource {
  list(repo: RepoRef, options?: ListReleasesOptions): Promise<PageResult<Release>>;
  get(repo: RepoRef, release: { tag: string }): Promise<Release>;
  create(repo: RepoRef, input: CreateReleaseInput): Promise<Release>;
  update(repo: RepoRef, input: UpdateReleaseInput & { tag: string }): Promise<Release>;
}

/**
 * Resource accessor for issues
 */
export interface IssueResource {
  searchGlobal(query: string, options?: GlobalIssueSearchOptions): Promise<GlobalIssueSearchResult>;
  list(repo: RepoRef, options?: ListOptions): Promise<PageResult<Issue>>;
  search(repo: RepoRef, options: ListOptions & { query: string }): Promise<SearchPageResult<Issue>>;
  get(issue: IssueRef): Promise<Issue>;
  create(repo: RepoRef, input: CreateIssueInput): Promise<Issue>;
  update(issue: IssueRef, input: UpdateIssueInput): Promise<Issue>;
  /** The issue types and fields `create` and `update` can set in this repository. */
  getFields(repo: RepoRef): Promise<IssueFields>;
  listComments(issue: IssueRef, options?: ListCommentOptions): Promise<PageResult<Comment>>;
  getComment(issue: IssueRef, comment: { commentId: string }): Promise<Comment>;
  createComment(issue: IssueRef, input: CreateCommentInput): Promise<Comment>;
  /** Rewrites a comment of this issue, read first, so an id from another issue is not found. */
  updateComment(
    issue: IssueRef,
    input: UpdateCommentInput & { commentId: string },
  ): Promise<Comment>;
  /** Deletes a comment of this issue, read first like `updateComment`. There is no undo. */
  deleteComment(issue: IssueRef, comment: { commentId: string }): Promise<void>;
  listReactions(issue: IssueRef, options?: ListReactionOptions): Promise<PageResult<Reaction>>;
  /** The issue's timeline, oldest first: labels, state changes, references and the rest. */
  listEvents(issue: IssueRef, options?: ListEventOptions): Promise<PageResult<ThreadEvent>>;
  /** The children of one issue, in the parent's order. */
  listSubIssues(issue: IssueRef, options?: ListCommentOptions): Promise<PageResult<SubIssue>>;
  /** Hangs an issue of the same repository under `issue` and returns the parent. */
  addSubIssue(issue: IssueRef, input: AddSubIssueInput): Promise<Issue>;
  /** Takes a child off `issue`, leaving it an ordinary issue, and returns the parent. */
  removeSubIssue(issue: IssueRef, input: SubIssueInput): Promise<Issue>;
  /** Lists blockers or the issues waiting on this one. */
  listDependencies?(
    issue: IssueRef,
    options?: ListIssueDependenciesOptions,
  ): Promise<PageResult<IssueDependency>>;
  /** Marks `issue` as blocked by `blocker`, even across repositories. */
  addDependency?(issue: IssueRef, blocker: IssueDependencyInput): Promise<Issue>;
  /** Drops the link without closing either issue. */
  removeDependency?(issue: IssueRef, blocker: IssueDependencyInput): Promise<Issue>;
  /** Moves the issue to `target` and returns it there, under its new number. */
  transfer(issue: IssueRef, target: RepoRef): Promise<Issue>;
}

/**
 * Resource accessor for pull requests
 */
export interface PullRequestResource {
  searchGlobal(
    query: string,
    options?: GlobalPullRequestSearchOptions,
  ): Promise<GlobalPullRequestSearchResult>;
  list(repo: RepoRef, options?: ListOptions): Promise<PageResult<PullRequest>>;
  listFiles(
    pullRequest: IssueRef,
    options?: ListPullRequestFilesOptions,
  ): Promise<PageResult<PullRequestFile>>;
  listChecks(
    pullRequest: IssueRef,
    options?: ListPullRequestChecksOptions,
  ): Promise<PageResult<PullRequestCheck>>;
  listReviews(
    pullRequest: IssueRef,
    options?: ListPullRequestReviewsOptions,
  ): Promise<PageResult<PullRequestReview>>;
  getReview(pullRequest: IssueRef, review: { reviewId: string }): Promise<PullRequestReview>;
  /** Submits a review that approves, requests changes or only comments. */
  createReview(
    pullRequest: IssueRef,
    input: CreatePullRequestReviewInput,
  ): Promise<PullRequestReview>;
  /** Dismisses one review so its verdict stops counting. */
  dismissReview(
    pullRequest: IssueRef,
    input: DismissPullRequestReviewInput,
  ): Promise<PullRequestReview>;
  search(
    repo: RepoRef,
    options: ListOptions & { query: string },
  ): Promise<SearchPageResult<PullRequestSearchItem>>;
  get(pullRequest: IssueRef, options?: GetPullRequestOptions): Promise<PullRequest>;
  create(repo: RepoRef, input: CreatePullRequestInput): Promise<PullRequest>;
  update(pullRequest: IssueRef, input: UpdatePullRequestInput): Promise<PullRequest>;
  /** Takes a GitHub pull request out of draft without merging it. */
  markReady?(pullRequest: IssueRef): Promise<PullRequest>;
  /** Merges an open pull request and returns it as it is after the merge. */
  merge(pullRequest: IssueRef, input?: MergePullRequestInput): Promise<PullRequest>;
  listComments(pullRequest: IssueRef, options?: ListCommentOptions): Promise<PageResult<Comment>>;
  getComment(pullRequest: IssueRef, comment: { commentId: string }): Promise<Comment>;
  createComment(pullRequest: IssueRef, input: CreateCommentInput): Promise<Comment>;
  /** Rewrites a conversation comment of this pull request, never a review thread comment. */
  updateComment(
    pullRequest: IssueRef,
    input: UpdateCommentInput & { commentId: string },
  ): Promise<Comment>;
  /** Deletes a conversation comment of this pull request. There is no undo. */
  deleteComment(pullRequest: IssueRef, comment: { commentId: string }): Promise<void>;
  listReactions(
    pullRequest: IssueRef,
    options?: ListReactionOptions,
  ): Promise<PageResult<Reaction>>;
  /** The pull request's timeline, oldest first, the same way `issues.listEvents` reads an issue. */
  listEvents(pullRequest: IssueRef, options?: ListEventOptions): Promise<PageResult<ThreadEvent>>;
}

/**
 * Resource accessor for users
 */
export interface UserResource {
  get(username: string): Promise<User>;
  authenticated(): Promise<User>;
}

/**
 * Resource accessor for pull-request review threads
 */
export interface ThreadResource {
  list(pullRequest: IssueRef, options?: ListThreadOptions): Promise<PageResult<Thread>>;
  get(pullRequest: IssueRef, thread: { threadId: string }): Promise<Thread>;
  reply(
    pullRequest: IssueRef,
    input: ReplyThreadInput & { threadId: string },
  ): Promise<ThreadComment>;
  resolve(pullRequest: IssueRef, thread: { threadId: string }): Promise<Thread>;
  unresolve(pullRequest: IssueRef, thread: { threadId: string }): Promise<Thread>;
  /** Rewrites one comment of the thread. A comment outside it is not found. */
  updateComment(
    pullRequest: IssueRef,
    input: UpdateCommentInput & { threadId: string; commentId: string },
  ): Promise<ThreadComment>;
  /** Deletes one comment of the thread. There is no undo. */
  deleteComment(
    pullRequest: IssueRef,
    comment: { threadId: string; commentId: string },
  ): Promise<void>;
}
