import { defineTool, lazy, ToolInputError, Type, type ToolDefinition } from "@agntn/tools";

import {
  toolEffects,
  type ForgesToolName,
  type ToolEffect,
} from "../extensions/shared/tool-effects.ts";
import { forgeToolTitle } from "../extensions/shared/tui.ts";
import { MAX_BATCH_ITEMS } from "./batch.ts";
import { EMPTY_CHECK_GRACE_SECONDS } from "./check-wait.ts";
import { forgesToolOutputs } from "./tool-outputs.ts";
import { forgesToolSchemas } from "./tool-schemas.ts";
import { DEFAULT_WINDOW_CHARS, MAX_BODY_PREVIEW_CHARS, MAX_WINDOW_CHARS } from "./text-window.ts";

type Operations = typeof import("./tool-operations.ts");

/** The executors and the provider graph, loaded on the first call rather than at import. */
const loadOperations = /* @__PURE__ */ lazy(() => import("./tool-operations.ts"));

/** How each forges effect reads to a host: MCP hints, the OMP approval tier, the CLI. */
const hostEffects = {
  hostedRead: { effect: "read", openWorld: true },
  localRead: { effect: "read" },
  remoteCreate: { effect: "write", idempotent: false, openWorld: true },
  remoteUpdate: { effect: "destructive", idempotent: true, openWorld: true },
  remoteState: { effect: "write", idempotent: true, openWorld: true },
  remoteDelete: { effect: "destructive", idempotent: true, openWorld: true },
  credentialReload: { effect: "write", idempotent: false, openWorld: true },
} as const satisfies Record<
  ToolEffect,
  Pick<ToolDefinition, "effect" | "idempotent" | "openWorld">
>;

function effect(name: ForgesToolName): (typeof hostEffects)[ToolEffect] {
  return hostEffects[toolEffects[name]];
}

/** Runs one executor; a failure from outside a provider loses its endpoint on the way out. */
async function call<T>(
  signal: AbortSignal | undefined,
  run: (operations: Operations) => Promise<T>,
): Promise<T> {
  const operations = await loadOperations(signal);
  try {
    return await run(operations);
  } catch (error) {
    throw operations.toolFailure(error);
  }
}

let tools: readonly ToolDefinition[] | undefined;

/** Every tool for every surface, built on the first call so an import parses nothing. */
export function forgesTools(): readonly ToolDefinition[] {
  tools ??= withOutputs(defineTools().map(withLimit));
  return tools;
}

/** Text clients can hide the formatted answer when MCP also sends structured content. */
export function forgesMcpTools(): readonly ToolDefinition[] {
  return forgesTools().map(({ output: _output, ...tool }) => tool);
}

/** Gives each tool its `output`, so Pi codemode stops handing scripts a string. */
function withOutputs(definitions: readonly ToolDefinition[]): ToolDefinition[] {
  const outputs = forgesToolOutputs();
  return definitions.map((tool) =>
    defineTool({ ...tool, output: outputs[tool.name as ForgesToolName] }),
  );
}

/** The page size every other agntn tool server calls `limit`. */
const limit = Type.Optional(
  Type.Integer({ description: "Same as perPage", minimum: 1, maximum: 100 }),
);

/** A paged tool that answers to `limit` as well. */
function withLimit(tool: ToolDefinition): ToolDefinition {
  const { properties } = tool.input;
  if (!Object.hasOwn(properties, "perPage")) return tool;
  const paired = Object.entries(properties).flatMap((entry) =>
    entry[0] === "perPage" ? [entry, ["limit", limit] as const] : [entry],
  );
  return defineTool({
    ...tool,
    input: { ...tool.input, properties: Object.fromEntries(paired) },
    execute: (args, context) => tool.execute(asPerPage(args, tool.name), context),
  });
}

/**
 * Folds `limit` into `perPage`; two different sizes get refused.
 *
 * @param args - Arguments that already passed the schema.
 * @param name - Tool name for the refusal.
 * @returns {Record<string, unknown>} The arguments with `perPage` only.
 */
function asPerPage(args: Readonly<Record<string, unknown>>, name: string): Record<string, unknown> {
  const { limit: size, ...rest } = args;
  if (size === undefined) return rest;
  if (rest.perPage !== undefined && rest.perPage !== size) {
    throw new ToolInputError(
      [
        `Invalid arguments: limit ${String(size)} and perPage ${String(rest.perPage)} disagree; pass one`,
      ],
      [],
      name,
    );
  }
  return { ...rest, perPage: size };
}

function defineTools(): ToolDefinition[] {
  const schemas = forgesToolSchemas();
  return [
    defineTool({
      name: "forges_repos_list",
      title: forgeToolTitle("forges_repos_list", "List Repositories"),
      description:
        "List repositories for a user or organization on GitHub, GitLab, Gitea or Forgejo, or in a Cloudflare Artifacts namespace. Rows omit the owner if it matches the one you asked for. Use forges_repos_get for merge settings. Rows keep createdAt, updatedAt and pushedAt where available. GitHub can report archived, disabled, hasIssues and hasDiscussions. A missing flag doesn't mean false. Pass nextCursor back as cursor for the next page.",
      snippet:
        "List repositories through GitHub, GitLab, Gitea, Bitbucket, or Cloudflare Artifacts.",
      ...effect("forges_repos_list"),
      input: schemas.listRepositoriesParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.listRepositories(args)),
    }),
    defineTool({
      name: "forges_repos_get",
      title: forgeToolTitle("forges_repos_get", "Get Repository"),
      description:
        "Get one repository by owner and name, including visibility, default branch, fork parent, viewerPermission, merge settings, URLs, owner and timestamps. GitHub can report archived, disabled, hasIssues and hasDiscussions. A missing flag doesn't mean false. On GitHub, pass the same account as on the planned write to check that login's access without switching the default. A null viewerPermission means the platform omitted access metadata. A null merge means the platform kept its settings back, as GitHub does without push access and GitLab without a token, or has no pull requests to merge, as Cloudflare Artifacts. It never means no method works.",
      snippet:
        "Get one repository by owner and name. Cursor Origin requires a local login or CURSOR_AUTH_TOKEN.",
      guidelines: [
        "Prefer forges_* tools over gh api, curl, and raw URLs.",
        "For repository tools, use repo as owner/name or pass owner and repo separately. Platform defaults to github. On artifacts, owner is the namespace.",
        "Read merge from forges_repos_get before opening a pull request: with squash and squashTitle COMMIT_OR_PR_TITLE, a lone commit's subject becomes the merged title.",
      ],
      ...effect("forges_repos_get"),
      input: schemas.repositoryParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.getRepository(args)),
    }),
    defineTool({
      name: "forges_repos_contents",
      title: forgeToolTitle("forges_repos_contents", "Read Repository Contents"),
      description:
        "Read a file slice or list a directory at ref (default branch if omitted). Pass query and ref to search one file instead: up to 50 matching lines with context, case sensitive. An empty page rules out a hit only when complete is true. Continue either mode with sha as ref and nextOffset as offset. Binary files and files over 1 MiB are skipped in searches; reads label binary files and refuse oversized ones.",
      snippet: "Read or search a file at a revision, or list a directory.",
      ...effect("forges_repos_contents"),
      input: schemas.repositoryContentsParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.readRepositoryContents(args)),
    }),
    defineTool({
      name: "forges_repos_branches",
      title: forgeToolTitle("forges_repos_branches", "List Repository Branches"),
      description:
        "List branch names and head SHAs, optionally by prefix. isDefault and isProtected are null when unknown. Follow nextCursor as cursor with the same options even on an empty page. If incomplete is true without a cursor, the forge cut the list short. Omit perPage on SourceHut.",
      snippet: "Find a branch and its head commit without guessing the ref.",
      ...effect("forges_repos_branches"),
      input: schemas.listBranchesParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.listBranches(args)),
    }),
    defineTool({
      name: "forges_repos_branch_requirements",
      title: forgeToolTitle("forges_repos_branch_requirements", "Get Branch Requirements"),
      description:
        "Which checks, workflows and approvals does a GitHub branch require? Read classic protection and matching rulesets, including checks that never started. Workflow files are separate from check names. If unavailable names either source, the approval count is a lower bound or null if unknown.",
      snippet: "Find required GitHub checks, workflows and approvals before CI starts.",
      ...effect("forges_repos_branch_requirements"),
      input: schemas.branchRequirementsParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.getBranchRequirements(args)),
    }),
    defineTool({
      name: "forges_repos_tags",
      title: forgeToolTitle("forges_repos_tags", "List Repository Tags"),
      description:
        "List the Git tags of one repository, each with the commit it points at. An annotated tag is peeled to its commit, not its tag object, and sha is null when the forge names no commit. GitLab is asked for version order, newest first. GitHub and Gitea promise no order, so compare names instead of trusting the first row. A tag needs no release, so this also finds the ones forges_releases_list never shows. Results are paged: pass nextCursor back as cursor instead of assuming the first page is everything.",
      snippet: "List repository tags from GitHub, GitLab, Gitea, or Bitbucket.",
      ...effect("forges_repos_tags"),
      input: schemas.listTagsParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.listTags(args)),
    }),
    defineTool({
      name: "forges_repos_tree",
      title: forgeToolTitle("forges_repos_tree", "List Repository Tree"),
      description:
        "List every path below one directory of a repository, recursively, at a branch, tag or commit; ref defaults to the default branch. Each row has path, type and size, the byte count of a file where the forge sends one. The answer names the commit sha it read, and nextCursor keeps the whole walk on that commit even if the branch moves. truncated: true means the forge itself cut the tree short, as GitHub does on huge repositories; list a narrower path for the rest. GitHub, GitLab and Gitea only; others answer 501.",
      snippet: "List every path in a remote repository without cloning it.",
      guidelines: [
        "Use forges_repos_tree to find a file by path, then forges_repos_contents to read it.",
      ],
      ...effect("forges_repos_tree"),
      input: schemas.listTreeParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.listRepositoryTree(args)),
    }),
    defineTool({
      name: "forges_repos_labels",
      title: forgeToolTitle("forges_repos_labels", "List Repository Labels"),
      description:
        "List the labels one repository offers its issues and pull requests, each with name, color (six hex digits, null when the forge sends none) and description. These are the names forges_issues_create, forges_issues_update and forges_pull_requests_update take, so check here before guessing one. Gitea lists only the repository's own labels, not the ones its organization adds; GitLab answers only with a token. Results are paged: pass nextCursor back as cursor instead of assuming the first page is everything.",
      snippet: "List the labels a repository offers, before setting one on an issue.",
      ...effect("forges_repos_labels"),
      input: schemas.listLabelsParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.listLabels(args)),
    }),
    defineTool({
      name: "forges_contribution_templates_list",
      title: forgeToolTitle("forges_contribution_templates_list", "List Contribution Templates"),
      description:
        "List paged metadata for the effective issue or pull-request templates of one repository. Results identify local versus inherited files and their source when the platform exposes it. Bodies are omitted; pass the returned kind and key unchanged to forges_contribution_templates_get.",
      snippet: "Discover the contribution templates that apply to a repository.",
      guidelines: [
        "Use forges_contribution_templates_list before drafting an issue or pull request; pass one returned kind and key to forges_contribution_templates_get when its full body is needed.",
      ],
      ...effect("forges_contribution_templates_list"),
      input: schemas.listContributionTemplatesParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.listContributionTemplates(args)),
    }),
    defineTool({
      name: "forges_contribution_templates_get",
      title: forgeToolTitle("forges_contribution_templates_get", "Get Contribution Template"),
      description:
        "Get the full source body of one effective issue or pull-request template. Use the exact kind and provider key returned by forges_contribution_templates_list.",
      snippet: "Read one issue or pull-request template in full.",
      ...effect("forges_contribution_templates_get"),
      input: schemas.contributionTemplateParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.getContributionTemplate(args)),
    }),
    defineTool({
      name: "forges_code_search",
      title: forgeToolTitle("forges_code_search", "Search Repository Code"),
      description:
        "Search code across repositories, optionally scoped to an owner or one repository. SourceHut needs a token and a single ~owner/repo. Results contain normalized repository names, paths, and web URLs. Results are paged, and incomplete says whether the search is known to be partial. GitLab requires authentication, and its global or group code search requires Premium or Ultimate with advanced or exact code search. Gitea, Forgejo, and GitHub-compatible hosts without the endpoint return an explicit unsupported error.",
      snippet: "Search repository code on GitHub, GitLab or SourceHut.",
      ...effect("forges_code_search"),
      input: schemas.codeSearchParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.searchCode(args)),
    }),
    defineTool({
      name: "forges_ci_runs_list",
      title: forgeToolTitle("forges_ci_runs_list", "List CI Runs"),
      description:
        "List paged repository CI runs, normalized from GitHub Actions, GitLab pipelines, and Gitea Actions. Each run includes its workflow or pipeline name (the workflow file on Gitea and Forgejo), trigger event, branch, revision SHA, lifecycle status, terminal conclusion, and web URL. Filter by branch when checking whether a specific line of development is green, and by workflow to find the release runs among the test ones.",
      snippet: "Read CI runs from GitHub Actions, GitLab pipelines, or Gitea Actions.",
      ...effect("forges_ci_runs_list"),
      input: schemas.listCiRunsParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.listCiRuns(args)),
    }),
    defineTool({
      name: "forges_ci_jobs_list",
      title: forgeToolTitle("forges_ci_jobs_list", "List CI Jobs"),
      description:
        "List the jobs of one CI run with their status, conclusion, times, URL and, on GitHub and Gitea, steps. GitHub lists the latest jobs by default and reports each job's attempt when available. Pass attempt for one workflow attempt. If the rerun named a GitHub account, pass the same account here. While nextCursor is present, pass it as cursor with the same options. Read a failed job with forges_ci_jobs_log. GitLab jobs report no steps. Forgejo jobs bring only id, name, state and, from Forgejo 17, a URL.",
      snippet: "List the jobs and steps of one CI run to find the one that failed.",
      ...effect("forges_ci_jobs_list"),
      input: schemas.listCiJobsParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.listCiJobs(args)),
    }),
    defineTool({
      name: "forges_ci_jobs_log",
      title: forgeToolTitle("forges_ci_jobs_log", "Read CI Job Log"),
      description:
        "Read one CI job log as a bounded text slice without timestamps or ANSI escapes. On GitHub and Gitea each step is a --- step N name: conclusion section and failing steps come first, so the first slice explains the failure; a long failing step opens with its last lines and the offset of its start; GitLab traces and Forgejo 16 logs read in order, so start near length - maxChars for the end. Continue with nextOffset. started is false when no runner took the job (Forgejo 16 answers not found instead); on GitHub a job that ended without starting can add reason, the check run's own words for why (skipped jobs don't), and logComplete is false when only the end of a very long log was kept. On GitHub, an Actions check id from forges_pull_requests_checks is the job id. Other apps' checks have no log here.",
      snippet: "Read why a CI job failed from its log, failing step first.",
      ...effect("forges_ci_jobs_log"),
      input: schemas.ciJobLogParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.readCiJobLog(args)),
    }),
    defineTool({
      name: "forges_ci_jobs_rerun",
      title: forgeToolTitle("forges_ci_jobs_rerun", "Rerun GitHub Actions Job"),
      description:
        "Rerun one GitHub Actions job and every job that depends on it. Confirm the repository and job id first. The reply names the original jobId and runId. Accepted doesn't mean passed: check forges_ci_jobs_list for the new attempt before asking for another.",
      snippet: "Rerun a GitHub Actions job and its dependent jobs.",
      guidelines: [
        "Use forges_ci_jobs_rerun only on an explicit request. Dependent jobs can deploy or publish.",
      ],
      ...effect("forges_ci_jobs_rerun"),
      input: schemas.rerunCiJobParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.rerunCiJob(args, { signal })),
    }),
    defineTool({
      name: "forges_commits_search",
      title: forgeToolTitle("forges_commits_search", "Search Commits"),
      description:
        "Search commits across repositories with optional owner and repository scope. Rows carry repository identity and author and committer dates; a committer identical to the author is left out. GitHub takes native qualifiers such as author-date: and committer-date: and returns totalCount and resultLimit (1000). GitLab matches message keywords or a SHA on the default branch, returns no totalCount and resultLimit null, and searches a group or the whole instance only with advanced search, so pass owner and repo on other hosts. Messages are cut to their subject line and messageTruncated marks the cut ones; read one whole with forges_commits_get. Results are paged; pass nextCursor back as cursor while it is present. incomplete means the search is known to be partial; narrow the query when it is true or totalCount exceeds resultLimit. Gitea reports unsupported search.",
      snippet: "Find commits without knowing their repository first.",
      ...effect("forges_commits_search"),
      input: schemas.commitSearchParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.searchCommits(args)),
    }),
    defineTool({
      name: "forges_commits_list",
      title: forgeToolTitle("forges_commits_list", "List Commits"),
      description:
        "List paged commit summaries for one repository, optionally filtered by ref, path, and ISO-8601 since/until dates. Summaries omit changed-file rows and cut each message to its subject line, with messageTruncated on the cut ones, and leave out a committer identical to the author; use forges_commits_get for one commit's files or full message. Gitea rejects path because that API ignores pagination limits for the filter; Forgejo paginates it. Cloudflare Artifacts filters by ref alone and rejects path, since and until; Bitbucket rejects since and until. Cursor Origin accepts ref and since but not path or until.",
      snippet:
        "Read repository commit history from GitHub, GitLab, Gitea, Bitbucket, or Cloudflare Artifacts.",
      ...effect("forges_commits_list"),
      input: schemas.listCommitsParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.listCommits(args)),
    }),
    defineTool({
      name: "forges_commits_compare",
      title: forgeToolTitle("forges_commits_compare", "Compare Commits"),
      description:
        "Compare two refs: the commits head has that base lacks, as git log base..head lists them, oldest first, with aheadBy and totalCount for the whole range. Messages are cut to their subject line, with messageTruncated on the cut ones, and a committer identical to the author is left out. Pass files to get the net change from the merge base to head with per-file counts on the first page; later pages have files null. GitHub also reports status, behindBy and mergeBaseSha, and lists at most 300 files, so filesComplete is null at that cap. GitLab and Gitea return null for status, behindBy, mergeBaseSha and filesComplete; Gitea has no range file list, so files is null there. To ask what head lacks, swap base and head.",
      snippet:
        "Compare two branches, tags, or commits on GitHub, GitLab, or Gitea without a checkout.",
      ...effect("forges_commits_compare"),
      input: schemas.compareCommitsParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.compareCommits(args)),
    }),
    defineTool({
      name: "forges_commits_get",
      title: forgeToolTitle("forges_commits_get", "Get Commit"),
      description:
        "Get one commit by SHA with normalized author, committer, parent revisions, message, URL, and changed-file rows. Patches are omitted; per-file counts are null when the provider does not report them, and filesComplete is null when provider or safety limits make completeness unknowable. Cloudflare Artifacts reports no changed files, so files is empty there and filesComplete null.",
      snippet:
        "Read one commit from GitHub, GitLab, Gitea, Bitbucket, or Cloudflare Artifacts, with its changed files where the host lists them.",
      guidelines: [
        "Use forges_commits_get when a known commit SHA needs exact metadata or changed paths.",
      ],
      ...effect("forges_commits_get"),
      input: schemas.commitParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.getCommit(args)),
    }),
    defineTool({
      name: "forges_commits_checks",
      title: forgeToolTitle("forges_commits_checks", "List Commit Checks"),
      description:
        "List the checks or pipelines that ran on one commit, given as a SHA, branch, or tag. The rows match forges_pull_requests_checks: name, lifecycle status, terminal conclusion and URL. On GitHub, commit statuses come first. Check runs include appId and the start of the summary when available. A host without check runs, GitBucket for one, returns the statuses alone. On GitLab the rows are the commit's pipelines, newest first, and a merged results pipeline is missing because it runs on a merge commit. On Gitea they are the combined commit statuses, Actions included. A ref the repository lacks is not found, never an empty list. Pass nextCursor back as cursor while it is present. " +
        "A branch or tag is read as the commit it points at when the call starts, named in sha, so its pages and waits stay on that commit. " +
        "Pass waitSeconds instead of polling this tool: the call returns once every check of the commit concludes, or when the budget ends, with the wait field forges_pull_requests_checks returns. " +
        "An empty list never settles this wait, since a commit can't tell a repository without CI from checks that haven't started yet: the budget ends with settled false.",
      snippet:
        "Read the checks for one commit, branch, or tag on GitHub, GitLab, Gitea, or Bitbucket.",
      guidelines: [
        "Use forges_commits_checks for a commit no pull request points at: a branch pushed before its pull request, or a head the pull request has moved past.",
        "After a merge, give forges_commits_checks the merge commit and a waitSeconds budget to wait for deploy, release or publish checks that run only on the default branch.",
      ],
      ...effect("forges_commits_checks"),
      input: schemas.listCommitChecksParameters,
      execute: (args, { signal, progress }) =>
        call(signal, (operations) => operations.listCommitChecks(args, { signal, progress })),
    }),
    defineTool({
      name: "forges_commits_patch",
      title: forgeToolTitle("forges_commits_patch", "Read Commit Patch"),
      description:
        "Read one bounded slice of a known commit's patch stream. Continue with the returned sha, nextOffset, and the same non-null path. Each slice repeats provider pagination, so use the largest practical maxChars. Binary files, provider-omitted patches, and output truncation are labeled separately. Use the returned sha, not the original branch or tag.",
      snippet: "Read code changes from one known commit without materializing an unbounded diff.",
      ...effect("forges_commits_patch"),
      input: schemas.commitPatchParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.readCommitPatch(args)),
    }),
    defineTool({
      name: "forges_releases_list",
      title: forgeToolTitle("forges_releases_list", "List Releases"),
      description:
        "List the releases of one repository, newest first, each with its tag, title, draft and pre-release flags, author, creation and publication time, and URL. Release notes are omitted here; read one with forges_releases_get. Drafts appear only for a token with push access, and GitLab has neither drafts nor pre-releases, so both flags are false there.",
      snippet: "List releases from GitHub, GitLab, or Gitea.",
      ...effect("forges_releases_list"),
      input: schemas.listReleasesParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.listReleases(args)),
    }),
    defineTool({
      name: "forges_releases_get",
      title: forgeToolTitle("forges_releases_get", "Get Release"),
      description:
        "Get one release by its tag name with its notes in body, one bounded slice at a time. offset and nextOffset are UTF-16 positions in the notes, length is their full size, and truncated is true while more is left: while nextOffset is not null, call again with the same tag, offset set to nextOffset and the returned notesHash, or raise maxChars to read long notes in fewer calls. A continuation fails with 409 when the notes were edited in between, so start again from offset 0. The tag is the key on every platform, because GitLab releases have no id of their own; the id field is the platform id on GitHub and Gitea and the tag on GitLab. A GitHub draft is found among the 500 newest releases when the token may see drafts.",
      snippet: "Read one release by tag from GitHub, GitLab, or Gitea.",
      ...effect("forges_releases_get"),
      input: schemas.releaseParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.getRelease(args)),
    }),
    defineTool({
      name: "forges_releases_create",
      title: forgeToolTitle("forges_releases_create", "Create Release"),
      description:
        "Create a release for a tag, creating the tag from ref when it does not exist yet. A release that is not a draft is public the moment it lands and notifies watchers, so confirm the tag, the notes, and the target with the user first; this writes as the account the local credentials belong to. GitLab has no drafts or pre-releases and rejects either flag set to true instead of publishing.",
      snippet: "Create a release on GitHub, GitLab, or Gitea.",
      guidelines: [
        "Use forges_releases_create only when the user explicitly asks to publish a release; a non-draft release is public at once.",
      ],
      ...effect("forges_releases_create"),
      input: schemas.createReleaseParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.createRelease(args)),
    }),
    defineTool({
      name: "forges_releases_update",
      title: forgeToolTitle("forges_releases_update", "Update Release"),
      description:
        "Update the title, notes, draft or pre-release flag of the release behind one tag. Pass at least one of them; omitted fields keep their value. This overwrites what is there and writes as the account the local credentials belong to, so read the release first and confirm the new text with the user. A GitHub draft is found the way forges_releases_get finds it, among the 500 newest releases. GitLab rejects draft or prerelease set to true.",
      snippet: "Edit a release's title or notes on GitHub, GitLab, or Gitea.",
      guidelines: [
        "Use forges_releases_update only when the user explicitly asks to change a release; read it with forges_releases_get first, the new text replaces the old.",
      ],
      ...effect("forges_releases_update"),
      input: schemas.updateReleaseParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.updateRelease(args)),
    }),
    defineTool({
      name: "forges_issues_list",
      title: forgeToolTitle("forges_issues_list", "List Issues"),
      description:
        "List issues for one repository, optionally filtered by state. On GitHub, openBlockers counts open blockers. Zero means none are open. A missing count means unknown. Read bodies with forges_issues_get. GitHub pages can be empty after pull requests are filtered out, so keep paging while nextCursor is present.",
      snippet: "List repository issues across GitHub, GitLab, or Gitea.",
      ...effect("forges_issues_list"),
      input: schemas.listIssuesParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.listIssues(args)),
    }),
    defineTool({
      name: "forges_issues_search_global",
      title: forgeToolTitle("forges_issues_search_global", "Search Issues Across Repositories"),
      description: `Search issues across repositories, optionally scoped to an owner or one repository. GitHub takes sort/order (created/desc for newest) and caps hits at resultLimit 1000; Gitea matches keywords, always newest first; GitLab matches keywords, sorted by created or updated, and takes a group as owner. Gitea and GitLab set resultLimit null. author, state and labels filter on every platform, and an issue must carry every label. Pull requests never appear. Returns repository identity, totalCount and incomplete. Bodies are left out; bodyChars keeps the start of each, up to ${MAX_BODY_PREVIEW_CHARS} characters, with bodyTruncated on the cut ones. Pass nextCursor back as cursor while it is present; narrow the query when incomplete is true.`,
      snippet: "Find issues across an owner's repositories, filtered by label, state or author.",
      ...effect("forges_issues_search_global"),
      input: schemas.globalIssueSearchParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.searchIssuesGlobal(args)),
    }),
    defineTool({
      name: "forges_issues_search",
      title: forgeToolTitle("forges_issues_search", "Search Issues"),
      description: `Search issues inside one repository with the selected platform's query syntax, optionally filtered by state. Bodies are left out unless bodyChars asks for the start of each, up to ${MAX_BODY_PREVIEW_CHARS} characters, with bodyTruncated on the cut ones; read one in full with forges_issues_get. Results are paged, and incomplete says whether the search is known to be partial.`,
      snippet: "Search issues inside one GitHub, GitLab, or Gitea repository.",
      ...effect("forges_issues_search"),
      input: schemas.searchRepositoryItemsParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.searchIssues(args)),
    }),
    defineTool({
      name: "forges_issues_get",
      title: forgeToolTitle("forges_issues_get", "Get Issue"),
      description: `Get one issue by number with its body, one bounded slice at a time. GitHub also reports its type, field values and openBlockers when known. Use forges_issues_dependencies to see the blockers. offset and nextOffset are UTF-16 positions in the body, length is its full size, and truncated is true while more is left: while nextOffset is not null, call again with the same number, offset set to nextOffset and the returned bodyHash, or raise maxChars to read a long body in fewer calls. A continuation fails with 409 when the body was edited in between, so start again from offset 0. The number is the one the web UI shows, which on GitLab is the project-scoped iid rather than the global id.`,
      snippet: "Get one repository issue from GitHub, GitLab, or Gitea.",
      guidelines: [
        "Use forges_issues_get when the exact issue number is known; for several, forges_issues_get_many takes them in one call.",
      ],
      ...effect("forges_issues_get"),
      input: schemas.issueParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.getIssue(args)),
    }),
    defineTool({
      name: "forges_issues_get_many",
      title: forgeToolTitle("forges_issues_get_many", "Get Issues"),
      description: `Get up to ${MAX_BATCH_ITEMS} issues in one call, read in parallel. The answer is a list in the order of numbers, each item with its number and either result, the issue as forges_issues_get returns it, or error, so one missing issue doesn't sink the rest. The bodies share a ${MAX_WINDOW_CHARS}-character ceiling, ${DEFAULT_WINDOW_CHARS} each by default; continue a long one with forges_issues_get for that number alone.`,
      snippet: `Get up to ${MAX_BATCH_ITEMS} repository issues at once from GitHub, GitLab, or Gitea.`,
      guidelines: [
        "Use forges_issues_get_many when you need two or more issues, instead of one forges_issues_get call each.",
      ],
      ...effect("forges_issues_get_many"),
      input: schemas.issuesParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.getIssues(args)),
    }),
    defineTool({
      name: "forges_issues_comments",
      title: forgeToolTitle("forges_issues_comments", "List Issue Comments"),
      description:
        "List the discussion comments under one issue, oldest first. Comment bodies are truncated here; read one whole with forges_issues_comments_get. Ask for a small perPage on a busy issue and follow nextCursor. GitLab system notes about label and state churn are dropped, so a short page that still carries nextCursor means keep paging, not that the discussion ended.",
      snippet: "Read the discussion under an issue on GitHub, GitLab, or Gitea.",
      ...effect("forges_issues_comments"),
      input: schemas.listIssueCommentsParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.listIssueComments(args)),
    }),
    defineTool({
      name: "forges_issues_comments_get",
      title: forgeToolTitle("forges_issues_comments_get", "Get Issue Comment"),
      description:
        "Get one discussion comment under an issue, with its full body. The id is the one forges_issues_comments returned for it.",
      snippet: "Read one issue comment in full on GitHub, GitLab, or Gitea.",
      ...effect("forges_issues_comments_get"),
      input: schemas.issueCommentParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.getIssueComment(args)),
    }),
    defineTool({
      name: "forges_issues_reactions",
      title: forgeToolTitle("forges_issues_reactions", "List Issue Reactions"),
      description:
        "List the emoji reactions on one issue, oldest first, or on one of its discussion comments when commentId is an id forges_issues_comments returned. Each row names the reaction the way GitHub does (+1, -1, laugh, confused, heart, hooray, rocket, eyes), who reacted and createdAt; an emoji GitHub has no reaction for keeps the forge's own name. A pull request number answers not found; read those with forges_pull_requests_reactions. Results are paged: pass nextCursor back as cursor instead of assuming the first page is everything.",
      snippet: "Read the reactions on an issue or its comments on GitHub, GitLab, or Gitea.",
      ...effect("forges_issues_reactions"),
      input: schemas.listReactionsParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.listIssueReactions(args)),
    }),
    defineTool({
      name: "forges_issues_events",
      title: forgeToolTitle("forges_issues_events", "List Issue Events"),
      description:
        'List one issue\'s timeline, oldest first: comments, labels, assignments, state changes, mentions and references. Each row has kind, action, a summary line, actor and createdAt; comment bodies are left out, read them with forges_issues_comments. A referenced event names the issue, pull request or commit that mentioned this one in reference, with its repository as owner/name, often another repository, plus title and state on GitHub and Gitea (GitLab gives only the number). Pass kinds: ["referenced"] to keep just those. A pull request number answers not found; read those with forges_pull_requests_events. Results are paged: pass nextCursor back as cursor instead of assuming the first page is everything.',
      snippet: "Read an issue's timeline on GitHub, GitLab, or Gitea.",
      ...effect("forges_issues_events"),
      input: schemas.listIssueEventsParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.listIssueEvents(args)),
    }),
    defineTool({
      name: "forges_issues_comments_create",
      title: forgeToolTitle("forges_issues_comments_create", "Comment on Issue"),
      description:
        "Post a new comment in one issue's discussion. It writes as the account the local credentials belong to, and a second call posts a second comment, so confirm the text with the user first. Returns the comment as stored, with the id forges_issues_comments_get reads.",
      snippet: "Comment on an issue on GitHub, GitLab, or Gitea.",
      guidelines: [
        "Use forges_issues_comments_create only when the user explicitly asks to comment on an issue; a second call posts a second comment.",
      ],
      ...effect("forges_issues_comments_create"),
      input: schemas.createIssueCommentParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.createIssueComment(args)),
    }),
    defineTool({
      name: "forges_issues_comments_update",
      title: forgeToolTitle("forges_issues_comments_update", "Edit Issue Comment"),
      description:
        "Replace the body of one comment in an issue's discussion, by the id forges_issues_comments returned. A comment from another issue is not found, so nothing else gets rewritten. It writes as the account the local credentials belong to and the old text is gone afterwards, so confirm the new text with the user first. Returns the comment as stored.",
      snippet: "Edit an issue comment on GitHub, GitLab, or Gitea.",
      guidelines: [
        "Use forges_issues_comments_update to fix a comment instead of posting a correction under it, with the whole new body.",
      ],
      ...effect("forges_issues_comments_update"),
      input: schemas.updateIssueCommentParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.updateIssueComment(args)),
    }),
    defineTool({
      name: "forges_issues_comments_delete",
      title: forgeToolTitle("forges_issues_comments_delete", "Delete Issue Comment"),
      description:
        "Delete one comment from an issue's discussion for good, by the id forges_issues_comments returned. A comment from another issue is not found. It writes as the account the local credentials belong to and no forge can bring the comment back. Returns deleted: true with the comment id.",
      snippet: "Delete an issue comment on GitHub, GitLab, or Gitea.",
      guidelines: [
        "Use forges_issues_comments_delete only when the user explicitly asks to remove a comment. To fix one, edit it with forges_issues_comments_update.",
      ],
      ...effect("forges_issues_comments_delete"),
      input: schemas.deleteIssueCommentParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.deleteIssueComment(args)),
    }),
    defineTool({
      name: "forges_issues_fields",
      title: forgeToolTitle("forges_issues_fields", "List Issue Types and Fields"),
      description:
        "List the issue types and issue fields one repository accepts, each field with its kind (text, number, date, singleSelect, multiSelect) and the option names a select takes. These are the names forges_issues_create and forges_issues_update set. GitHub only: issue types work in any repository, fields only in an organization that turned them on, so elsewhere fields is an empty list. GitLab and Gitea answer that types and fields are not supported.",
      snippet: "See which issue types and fields a GitHub repository takes.",
      ...effect("forges_issues_fields"),
      input: schemas.issuesFieldsParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.getIssueFields(args)),
    }),
    defineTool({
      name: "forges_issues_create",
      title: forgeToolTitle("forges_issues_create", "Create Issue"),
      description:
        "Create an issue in one repository, on GitHub optionally with an issue type and field values named as forges_issues_fields lists them; a name or value the repository lacks is refused before anything is written. This writes to the hosted platform as the account the local credentials belong to, so confirm the target with the user first; forges_users_authenticated names that account. Returns the created issue, with a note when an assignee, type or field did not land.",
      snippet: "Create a repository issue on GitHub, GitLab, or Gitea.",
      guidelines: [
        "Use forges_issues_create only when the user explicitly asks to create an issue.",
      ],
      ...effect("forges_issues_create"),
      input: schemas.createIssueParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.createIssue(args)),
    }),
    defineTool({
      name: "forges_issues_update",
      title: forgeToolTitle("forges_issues_update", "Update Issue"),
      description:
        "Change an issue: its title, its body, its open or closed state, assignees or labels to add or remove, and on GitHub its issue type and field values, set or cleared by the names forges_issues_fields lists. Pass at least one change; everything not named keeps its value. A new body replaces the old one, so read the issue first and confirm the text with the user; this writes as the account the local credentials belong to. Returns the issue as it is after the update, with a note when an assignee, type or field change did not apply.",
      snippet: "Edit or close an issue on GitHub, GitLab, or Gitea.",
      guidelines: [
        "Use forges_issues_update only when the user explicitly asks to change an issue; read it with forges_issues_get first, a new body replaces the old one.",
      ],
      ...effect("forges_issues_update"),
      input: schemas.updateIssueParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.updateIssue(args)),
    }),
    defineTool({
      name: "forges_issues_transfer",
      title: forgeToolTitle("forges_issues_transfer", "Transfer Issue"),
      description:
        "Move one issue to another repository and return it there, with its new number and URL. GitHub keeps the author, body, comments and assignees, and labels or milestones the target also has, and the old URL redirects; it moves issues only between repositories of the same owner. GitLab moves an issue to any project you can write to, closing the original with a note that points to the copy. Pull requests do not move. This writes as the account the local credentials belong to, so confirm the target with the user first. Gitea, Forgejo and the other forges answer that transfers are not supported.",
      snippet: "Move a GitHub or GitLab issue to the repository where it belongs.",
      guidelines: [
        "Use forges_issues_transfer only when the user asks to move an issue; afterwards refer to it by the number it returns, not the old one.",
      ],
      ...effect("forges_issues_transfer"),
      input: schemas.transferIssueParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.transferIssue(args)),
    }),
    defineTool({
      name: "forges_issues_sub_issues",
      title: forgeToolTitle("forges_issues_sub_issues", "List Sub-issues"),
      description:
        "List the sub-issues hanging under one parent issue, in the parent's own order. Each row carries repository as owner/name, since a child can live in another repository of the same owner; bodies are omitted, read one with forges_issues_get. GitHub only: GitLab, Gitea, Forgejo and GitBucket answer that sub-issues are not supported. Results are paged: pass nextCursor back as cursor instead of assuming the first page is everything.",
      snippet: "Read the sub-issues of a GitHub issue.",
      ...effect("forges_issues_sub_issues"),
      input: schemas.listSubIssuesParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.listSubIssues(args)),
    }),
    defineTool({
      name: "forges_issues_sub_issues_add",
      title: forgeToolTitle("forges_issues_sub_issues_add", "Add Sub-issue"),
      description:
        "Hang an existing issue of the same repository under a parent issue, by both numbers; the internal id GitHub wants is looked up for you. A child that already has another parent is refused unless replaceParent moves it. This writes as the account the local credentials belong to, so confirm the pair with the user first. Returns the parent issue. GitHub only.",
      snippet: "Hang a GitHub issue under a parent issue.",
      guidelines: [
        "Use forges_issues_sub_issues_add when the user asks to split an issue into sub-issues, after creating the children with forges_issues_create.",
      ],
      ...effect("forges_issues_sub_issues_add"),
      input: schemas.addSubIssueParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.addSubIssue(args)),
    }),
    defineTool({
      name: "forges_issues_sub_issues_remove",
      title: forgeToolTitle("forges_issues_sub_issues_remove", "Remove Sub-issue"),
      description:
        "Take a sub-issue off its parent by both numbers. The child stays an ordinary open or closed issue, nothing is deleted. This writes as the account the local credentials belong to, so confirm it with the user first. Returns the parent issue. GitHub only.",
      snippet: "Take a sub-issue off its GitHub parent.",
      guidelines: [
        "Use forges_issues_sub_issues_remove only when the user asks to unlink a sub-issue; it never deletes the child.",
      ],
      ...effect("forges_issues_sub_issues_remove"),
      input: schemas.removeSubIssueParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.removeSubIssue(args)),
    }),
    defineTool({
      name: "forges_issues_dependencies",
      title: forgeToolTitle("forges_issues_dependencies", "List Issue Dependencies"),
      description:
        "List a GitHub issue's blockers, or set direction to blocking for the issues it blocks. Closed issues stay linked. Each row includes repository as owner/name and omits the body. Pass nextCursor as cursor for the next page. To check a write, use the same account.",
      snippet: "List a GitHub issue's blockers or the issues it blocks.",
      ...effect("forges_issues_dependencies"),
      input: schemas.listIssueDependenciesParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.listIssueDependencies(args)),
    }),
    defineTool({
      name: "forges_issues_dependencies_add",
      title: forgeToolTitle("forges_issues_dependencies_add", "Add Issue Blocker"),
      description:
        "Mark a GitHub issue as blocked by another issue. Pass the blocked issue as number and the blocking issue as blocker. Set blockerRepo if the blocker lives in another repository. Confirm both issues with the user before writing.",
      snippet: "Add a blocker to a GitHub issue.",
      ...effect("forges_issues_dependencies_add"),
      input: schemas.issueDependencyParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) =>
          operations.changeIssueDependency(args, { action: "addDependency", signal }),
        ),
    }),
    defineTool({
      name: "forges_issues_dependencies_remove",
      title: forgeToolTitle("forges_issues_dependencies_remove", "Remove Issue Blocker"),
      description:
        "Unlink a blocker from a GitHub issue without closing either issue. Pass the blocked issue as number and the blocking issue as blocker. Set blockerRepo for another repository. Confirm both issues with the user before writing.",
      snippet: "Remove a blocker from a GitHub issue.",
      ...effect("forges_issues_dependencies_remove"),
      input: schemas.issueDependencyParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) =>
          operations.changeIssueDependency(args, { action: "removeDependency", signal }),
        ),
    }),
    defineTool({
      name: "forges_pull_requests_list",
      title: forgeToolTitle("forges_pull_requests_list", "List Pull Requests"),
      description:
        "List pull requests (merge requests on GitLab) for one repository, optionally filtered by state. GitHub rows include requestedReviewers and requestedTeams when reported. Read the body with forges_pull_requests_get.",
      snippet: "List repository pull requests across GitHub, GitLab, Gitea, or Bitbucket.",
      ...effect("forges_pull_requests_list"),
      input: schemas.listPullRequestsParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.listPullRequests(args)),
    }),
    defineTool({
      name: "forges_pull_requests_search_global",
      title: forgeToolTitle(
        "forges_pull_requests_search_global",
        "Search Pull Requests Across Repositories",
      ),
      description: `Search pull requests across repositories, optionally scoped to an owner or one repository. GitHub takes sort/order (created/desc for newest) and caps hits at resultLimit 1000; Gitea matches keywords, always newest first; GitLab matches keywords, sorted by created or updated, and takes a group as owner. Gitea and GitLab set resultLimit null. author filters by login on every platform. Returns repository identity, totalCount and incomplete. Bodies are left out; bodyChars keeps the start of each, up to ${MAX_BODY_PREVIEW_CHARS} characters, with bodyTruncated on the cut ones. Pass nextCursor back as cursor while it is present; narrow the query when incomplete is true.`,
      snippet: "Find an author's pull requests across repositories, optionally newest first.",
      guidelines: [
        "Use forges_pull_requests_search_global with author, sort created and order desc for recent author contributions; narrow the query when incomplete is true.",
        "Pass bodyChars to read recent bodies from the search itself instead of one forges_pull_requests_get per hit.",
      ],
      ...effect("forges_pull_requests_search_global"),
      input: schemas.globalPullRequestSearchParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.searchPullRequestsGlobal(args)),
    }),
    defineTool({
      name: "forges_pull_requests_search",
      title: forgeToolTitle("forges_pull_requests_search", "Search Pull Requests"),
      description: `Search pull requests inside one repository with the selected platform's query syntax, optionally filtered by state. Revision details are omitted, and bodies too unless bodyChars asks for the start of each, up to ${MAX_BODY_PREVIEW_CHARS} characters, with bodyTruncated on the cut ones; read one in full with forges_pull_requests_get. Results are paged, and incomplete says whether the search is known to be partial.`,
      snippet: "Search pull requests inside one GitHub, GitLab, or Gitea repository.",
      ...effect("forges_pull_requests_search"),
      input: schemas.searchRepositoryItemsParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.searchPullRequests(args)),
    }),
    defineTool({
      name: "forges_pull_requests_get",
      title: forgeToolTitle("forges_pull_requests_get", "Get Pull Request"),
      description: `Get one pull request (merge request on GitLab) by number: body, branches, head revision, draft and merged state, mergeability, provider merge status and landed merge commit SHA. On GitHub, requestedReviewers and requestedTeams list outstanding review requests. A request alone doesn't block a merge. An empty list means none; a missing one is unknown. headRepository names the source repo or is null if unavailable. For open PRs from forks, maintainerCanModify reports the edit setting, not your push access. Missing isn't false. Pass closingIssues to also list the issues it closes on merge. While nextOffset isn't null, call again with offset set to nextOffset and the returned bodyHash, or raise maxChars. A 409 means the body changed. Start again from offset 0.`,
      snippet: "Get one pull request from GitHub, GitLab, Gitea, or Bitbucket.",
      guidelines: [
        "Use forges_pull_requests_get when the exact pull-request number is known; for several, forges_pull_requests_get_many takes them in one call.",
      ],
      ...effect("forges_pull_requests_get"),
      input: schemas.pullRequestParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.getPullRequest(args)),
    }),
    defineTool({
      name: "forges_pull_requests_get_many",
      title: forgeToolTitle("forges_pull_requests_get_many", "Get Pull Requests"),
      description: `Get up to ${MAX_BATCH_ITEMS} pull requests in one call, read in parallel. The answer is a list in the order of numbers, each item with its number and either result, the pull request as forges_pull_requests_get returns it, or error. closingIssues applies to every one. The bodies share a ${MAX_WINDOW_CHARS}-character ceiling, ${DEFAULT_WINDOW_CHARS} each by default; continue a long one with forges_pull_requests_get for that number alone.`,
      snippet: `Get up to ${MAX_BATCH_ITEMS} pull requests at once from GitHub, GitLab, Gitea, or Bitbucket.`,
      guidelines: [
        "Use forges_pull_requests_get_many when you need two or more pull requests, instead of one forges_pull_requests_get call each.",
      ],
      ...effect("forges_pull_requests_get_many"),
      input: schemas.pullRequestsParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.getPullRequests(args)),
    }),
    defineTool({
      name: "forges_pull_requests_files",
      title: forgeToolTitle("forges_pull_requests_files", "List Pull Request Files"),
      description:
        "List files changed by one pull request, normalized to path, status, additions, and deletions. Patches are omitted. GitLab counts are null when it withholds a collapsed or oversized diff.",
      snippet: "Read changed-file paths and counts for a pull request.",
      ...effect("forges_pull_requests_files"),
      input: schemas.listPullRequestFilesParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.listPullRequestFiles(args)),
    }),
    defineTool({
      name: "forges_pull_requests_checks",
      title: forgeToolTitle("forges_pull_requests_checks", "List Pull Request Checks"),
      description:
        "List the checks or pipelines associated with one pull request head revision, normalized to name, lifecycle status, terminal conclusion, and URL. On GitHub, commit statuses come first, including those from CLA bots and Jenkins. Check runs can include appId and a summary preview, where Workers Builds links its build. If the branch requires a specific app, match name and appId, not the run id. A host without check runs, GitBucket for one, returns those statuses and treats the missing route as an empty list. On GitLab they are the merge request pipelines on the head plus the head pipeline GitLab evaluates for it, which is how a merged results or merge train pipeline is found. Pass waitSeconds instead of polling this tool: the call then returns once every check of the pull request concludes, or when the budget ends, carrying a wait field with settled, waitedMs, polls, and the names still pending. " +
        `An empty list counts only after ${EMPTY_CHECK_GRACE_SECONDS} seconds without a change to the pull request, so a call right after a push waits for the first check; wait.noChecks says quiet or waited. ` +
        "For a moment after a push the pull request can still report the previous head, whose finished checks would settle the wait at once: pass the pushed commit as headSha. While the pull request points elsewhere, the call lists no checks, puts the commit it still reports in staleHead, and with waitSeconds keeps waiting.",
      snippet: "Read the checks for a pull request on GitHub, GitLab, Gitea, or Bitbucket.",
      guidelines: [
        "Use forges_pull_requests_checks to verify pull-request CI before merging or reviewing.",
      ],
      ...effect("forges_pull_requests_checks"),
      input: schemas.listPullRequestChecksParameters,
      execute: (args, { signal, progress }) =>
        call(signal, (operations) => operations.listPullRequestChecks(args, { signal, progress })),
    }),
    defineTool({
      name: "forges_pull_requests_reviews",
      title: forgeToolTitle("forges_pull_requests_reviews", "List Pull Request Reviews"),
      description:
        "List reviews on one pull request, each normalized to approved, changes_requested, commented, dismissed, or pending, with its author, body, reviewed revision, time, and URL. A pending review is a draft. For outstanding GitHub review requests, use forges_pull_requests_get. GitLab entries are its approvals plus each reviewer's stance. Bodies are truncated here; use forges_pull_requests_reviews_get for a full GitHub or Gitea review. Inline comments are the threads forges_threads_list reads.",
      snippet: "Read the reviews on a pull request on GitHub, GitLab, or Gitea.",
      guidelines: [
        "Use forges_pull_requests_reviews to see who approved or requested changes before calling a pull request ready.",
      ],
      ...effect("forges_pull_requests_reviews"),
      input: schemas.listPullRequestReviewsParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.listPullRequestReviews(args)),
    }),
    defineTool({
      name: "forges_pull_requests_reviews_get",
      title: forgeToolTitle("forges_pull_requests_reviews_get", "Get Pull Request Review"),
      description:
        "Get one pull request review with its full body, author, verdict, revision, time and URL. Use a review id from forges_pull_requests_reviews. GitHub and Gitea support this read; GitLab reviewer stances have no individual review body and return an unsupported error.",
      snippet: "Read a complete review by its id on GitHub or Gitea.",
      guidelines: [
        "Use forges_pull_requests_reviews_get when the reviews list truncates a body; GitLab reviewer stances have no full review to read.",
      ],
      ...effect("forges_pull_requests_reviews_get"),
      input: schemas.pullRequestReviewParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.getPullRequestReview(args)),
    }),
    defineTool({
      name: "forges_pull_requests_reviews_create",
      title: forgeToolTitle("forges_pull_requests_reviews_create", "Submit Pull Request Review"),
      description:
        "Approve a pull request, request changes or leave a review without a verdict. Both request_changes and comment need a body, even with inline comments. GitHub accepts line ranges. Gitea and Forgejo take single lines only. GitLab accepts only approve without a body or inline comments. Returns the submitted review.",
      snippet: "Submit a pull request review with optional inline comments.",
      guidelines: [
        "Confirm the pull request, verdict, review text and each inline comment with the user before calling forges_pull_requests_reviews_create.",
      ],
      ...effect("forges_pull_requests_reviews_create"),
      input: schemas.createPullRequestReviewParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.createPullRequestReview(args)),
    }),
    defineTool({
      name: "forges_pull_requests_reviews_dismiss",
      title: forgeToolTitle("forges_pull_requests_reviews_dismiss", "Dismiss Pull Request Review"),
      description:
        "Dismiss one pull request review on GitHub or Gitea, so its approval or requested changes stop counting toward the merge. A later commented review does not clear an earlier changes_requested one; this does. The message says why, and the forge shows it beside the review. Use a review id from forges_pull_requests_reviews. Returns the review with state dismissed. A protected branch may allow only some people to dismiss; GitLab has no review objects to dismiss and answers with an unsupported error.",
      snippet: "Dismiss a stale review that still blocks a pull request on GitHub or Gitea.",
      guidelines: [
        "Use forges_pull_requests_reviews_dismiss only when the user asks, after the findings it raised are fixed, with a message that says so.",
      ],
      ...effect("forges_pull_requests_reviews_dismiss"),
      input: schemas.dismissPullRequestReviewParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.dismissPullRequestReview(args)),
    }),
    defineTool({
      name: "forges_pull_requests_comments",
      title: forgeToolTitle("forges_pull_requests_comments", "List Pull Request Comments"),
      description:
        "List the conversation comments under one pull request, oldest first: the discussion, not the code-review threads that forges_threads_list reads. Comment bodies are truncated here; read one whole with forges_pull_requests_comments_get, and bound the volume with perPage and nextCursor. " +
        "marker keeps the comments whose body contains it and since the ones created or edited from then on; either reads every page itself, so it takes no cursor and returns no nextCursor. Omit since on Cursor Origin. " +
        "A review bot that reports through a sticky comment edits it when its round starts and again when it ends, so pass waitSeconds instead of polling: with since, the call returns once a matching comment is created or edited after that time, and without it once one changes after the call starts. " +
        "The result then holds only the changed comments, plus a wait field with settled, waitedMs and polls; a timeout is settled false with an empty list, not an error. For a bot's review, start with its marker and the push time as since. Drop since on the next call to wait for a fresh edit.",
      snippet: "Read the conversation under a pull request on GitHub, GitLab, Gitea, or Bitbucket.",
      ...effect("forges_pull_requests_comments"),
      input: schemas.listPullRequestCommentsParameters,
      execute: (args, { signal, progress }) =>
        call(signal, (operations) =>
          operations.listPullRequestComments(args, { signal, progress }),
        ),
    }),
    defineTool({
      name: "forges_pull_requests_comments_get",
      title: forgeToolTitle("forges_pull_requests_comments_get", "Get Pull Request Comment"),
      description:
        "Get one conversation comment under a pull request, with its full body. The id is the one forges_pull_requests_comments returned; review-thread comments come back whole from forges_threads_get instead.",
      snippet:
        "Read one pull-request conversation comment in full on GitHub, GitLab, Gitea, or Bitbucket.",
      ...effect("forges_pull_requests_comments_get"),
      input: schemas.commentParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.getPullRequestComment(args)),
    }),
    defineTool({
      name: "forges_pull_requests_reactions",
      title: forgeToolTitle("forges_pull_requests_reactions", "List Pull Request Reactions"),
      description:
        "List the emoji reactions on one pull request, oldest first, or on one of its conversation comments when commentId is an id forges_pull_requests_comments returned. Some review bots answer with a reaction and nothing else, eyes while they review and +1 when they have nothing to say, so compare createdAt with the latest push before trusting one. Each row names the reaction the way GitHub does (+1, -1, laugh, confused, heart, hooray, rocket, eyes), who reacted and createdAt; an emoji GitHub has no reaction for keeps the forge's own name. An issue number answers not found. Results are paged: pass nextCursor back as cursor instead of assuming the first page is everything. " +
        "author keeps one login's reactions and since the ones left from then on; either reads every page itself and takes no cursor. " +
        "With waitSeconds the call returns once a matching reaction lands, after since or after the call starts, or once one the first read saw goes away, as a bot's eyes do when its round ends with findings. " +
        "The result then holds the reactions that landed and a wait field with settled, waitedMs, polls and removed; a timeout is settled false, not an error.",
      snippet: "Read the reactions on a pull request or its comments on GitHub, GitLab, or Gitea.",
      ...effect("forges_pull_requests_reactions"),
      input: schemas.listPullRequestReactionsParameters,
      execute: (args, { signal, progress }) =>
        call(signal, (operations) =>
          operations.listPullRequestReactions(args, { signal, progress }),
        ),
    }),
    defineTool({
      name: "forges_pull_requests_events",
      title: forgeToolTitle("forges_pull_requests_events", "List Pull Request Events"),
      description:
        'List one pull request\'s timeline, oldest first: commits, reviews, review requests, comments, labels, state changes such as merged or closed, and references. Each row has kind, action, a summary line, actor and createdAt; comment and review bodies are left out, read them with forges_pull_requests_comments or forges_pull_requests_reviews. A referenced event names the issue, pull request or commit that mentioned this one in reference, with title and state on GitHub and Gitea. Pass kinds to keep only some, such as ["commit", "review"]. An issue number answers not found. Results are paged: pass nextCursor back as cursor instead of assuming the first page is everything.',
      snippet: "Read a pull request's timeline on GitHub, GitLab, Gitea, or Bitbucket.",
      ...effect("forges_pull_requests_events"),
      input: schemas.listEventsParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.listPullRequestEvents(args)),
    }),
    defineTool({
      name: "forges_pull_requests_comments_create",
      title: forgeToolTitle("forges_pull_requests_comments_create", "Comment on Pull Request"),
      description:
        "Post a new conversation comment on one pull request. It lands in the discussion, not in a review thread; answer a thread with forges_threads_reply. It writes as the account the local credentials belong to, and a second call posts a second comment, so confirm the text with the user first. Returns the comment as stored, with the id forges_pull_requests_comments_get reads.",
      snippet: "Comment on a pull request on GitHub, GitLab, Gitea, or Bitbucket.",
      guidelines: [
        "Use forges_pull_requests_comments_create only when the user explicitly asks to comment on a pull request; answer a review thread with forges_threads_reply instead.",
      ],
      ...effect("forges_pull_requests_comments_create"),
      input: schemas.createCommentParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.createPullRequestComment(args)),
    }),
    defineTool({
      name: "forges_pull_requests_comments_update",
      title: forgeToolTitle("forges_pull_requests_comments_update", "Edit Pull Request Comment"),
      description:
        "Replace the body of one conversation comment on a pull request, by the id forges_pull_requests_comments returned. Review thread comments are edited with forges_threads_comments_update, and a comment from elsewhere is not found. It writes as the account the local credentials belong to and the old text is gone afterwards, so confirm the new text with the user first. Returns the comment as stored.",
      snippet: "Edit a pull request comment on GitHub, GitLab, Gitea, or Bitbucket.",
      guidelines: [
        "Use forges_pull_requests_comments_update to fix a conversation comment instead of posting a correction under it, with the whole new body.",
      ],
      ...effect("forges_pull_requests_comments_update"),
      input: schemas.updateCommentParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.updatePullRequestComment(args)),
    }),
    defineTool({
      name: "forges_pull_requests_comments_delete",
      title: forgeToolTitle("forges_pull_requests_comments_delete", "Delete Pull Request Comment"),
      description:
        "Delete one conversation comment from a pull request for good, by the id forges_pull_requests_comments returned. Review thread comments go with forges_threads_comments_delete, and a comment from elsewhere is not found. It writes as the account the local credentials belong to and no forge can bring the comment back. Returns deleted: true with the comment id.",
      snippet: "Delete a pull request comment on GitHub, GitLab, Gitea, or Bitbucket.",
      guidelines: [
        "Use forges_pull_requests_comments_delete only when the user explicitly asks to remove a comment. To fix one, edit it with forges_pull_requests_comments_update.",
      ],
      ...effect("forges_pull_requests_comments_delete"),
      input: schemas.deleteCommentParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.deletePullRequestComment(args)),
    }),
    defineTool({
      name: "forges_pull_requests_create",
      title: forgeToolTitle("forges_pull_requests_create", "Create Pull Request"),
      description:
        "Open a pull request, a GitLab merge request, from one branch onto another. This writes to the hosted platform as the account the local credentials belong to, so confirm the branches and the target with the user first. Cursor Origin does not take assignees.",
      snippet: "Create a pull request on GitHub, GitLab, Gitea, or Bitbucket.",
      guidelines: [
        "Use forges_pull_requests_create only when the user explicitly asks to create a pull request.",
      ],
      ...effect("forges_pull_requests_create"),
      input: schemas.createPullRequestParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.createPullRequest(args)),
    }),
    defineTool({
      name: "forges_pull_requests_update",
      title: forgeToolTitle("forges_pull_requests_update", "Update Pull Request"),
      description:
        "Change a pull request: its title, its body, its open or closed state, and assignees or labels to add or remove. Pass at least one change; everything not named keeps its value. A new body replaces the old one, so read the pull request first and confirm the text with the user; this writes as the account the local credentials belong to. Returns the pull request as it is after the update, with a note when an assignee change did not apply.",
      snippet: "Edit a pull request on GitHub, GitLab, or Gitea after it is open.",
      guidelines: [
        "Use forges_pull_requests_update only when the user explicitly asks to change a pull request; read it with forges_pull_requests_get first, a new body replaces the old one.",
      ],
      ...effect("forges_pull_requests_update"),
      input: schemas.updatePullRequestParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.updatePullRequest(args)),
    }),
    defineTool({
      name: "forges_pull_requests_ready",
      title: forgeToolTitle("forges_pull_requests_ready", "Mark Ready for Review"),
      description:
        "Mark a GitHub draft pull request ready for review. GitHub may notify reviewers. If it's already out of draft, the selected account only reads it. Returns the pull request without merging it.",
      snippet: "Take a GitHub pull request out of draft.",
      guidelines: [
        "Use forges_pull_requests_ready only when the user asks to mark a draft ready for review. Confirm the repository, number and account first.",
      ],
      ...effect("forges_pull_requests_ready"),
      input: schemas.markPullRequestReadyParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.markPullRequestReady(args)),
    }),
    defineTool({
      name: "forges_pull_requests_merge",
      title: forgeToolTitle("forges_pull_requests_merge", "Merge Pull Request"),
      description:
        "Merge an open pull request, a GitLab merge request, into its target branch as the account the local credentials belong to. A merge cannot be taken back, so merge only when the user asks, after the reviews and forges_pull_requests_checks, and pass the headSha those ran on: a push after them then fails the merge instead of landing unseen. Returns the pull request as it is after the merge, with its merge commit.",
      snippet: "Merge a pull request on GitHub, GitLab, or Gitea.",
      guidelines: [
        "Use forges_pull_requests_merge only when the user explicitly asks to merge; check forges_pull_requests_checks first and pass the headSha they ran on.",
      ],
      ...effect("forges_pull_requests_merge"),
      input: schemas.mergePullRequestParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.mergePullRequest(args)),
    }),
    defineTool({
      name: "forges_users_get",
      title: forgeToolTitle("forges_users_get", "Get User"),
      description:
        "Get one normalized user profile by username: display name, bio, company, location, website, follower counts, account creation date, profile URL, email, avatar URL, admin flag, and platform id.",
      snippet: "Get a user profile from GitHub, GitLab, or Gitea.",
      ...effect("forges_users_get"),
      input: schemas.userParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.getUser(args)),
    }),
    defineTool({
      name: "forges_users_authenticated",
      title: forgeToolTitle("forges_users_authenticated", "Get Authenticated User"),
      description:
        "Get the profile of the account the locally detected credentials belong to. Call this before writing anything, because every write lands under that account and the server never takes a token as an argument. With account, it checks that GitHub login instead, as a write naming it would. The credential stays pinned until forges_auth_reload explicitly replaces it.",
      snippet: "Identify the authenticated GitHub, GitLab, Gitea, or Bitbucket account.",
      ...effect("forges_users_authenticated"),
      input: schemas.authenticatedUserParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.getAuthenticatedUser(args)),
    }),
    defineTool({
      name: "forges_auth_reload",
      title: forgeToolTitle("forges_auth_reload", "Reload Authentication"),
      description:
        "Replace the local credential pinned for one platform, then return the newly authenticated profile. This changes server state but writes nothing to the Git host.",
      snippet: "Reload a Git platform credential after an intentional local account switch.",
      guidelines: [
        "Use forges_auth_reload only after the user intentionally changes trusted local authentication.",
      ],
      ...effect("forges_auth_reload"),
      input: schemas.authenticatedUserParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.reloadAuthentication(args)),
    }),
    defineTool({
      name: "forges_threads_list",
      title: forgeToolTitle("forges_threads_list", "List Review Threads"),
      description:
        "List the review threads on one pull request, optionally filtered by resolved state. Comment bodies are truncated here; read one thread whole with forges_threads_get. Gitea carries no parent id on review comments, so each comment comes back as its own single-comment thread there.",
      snippet: "List review threads on a pull request across GitHub, GitLab, Gitea, or Bitbucket.",
      ...effect("forges_threads_list"),
      input: schemas.listThreadsParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.listThreads(args)),
    }),
    defineTool({
      name: "forges_threads_get",
      title: forgeToolTitle("forges_threads_get", "Get Review Thread"),
      description: `Get one review thread by the exact id that forges_threads_list returned, with every comment body in full. Thread ids are platform-specific opaque strings, so never construct one.`,
      snippet: "Get one review thread from GitHub, GitLab, Gitea, or Bitbucket.",
      guidelines: [
        "Use forges_threads_get when the exact review thread id is known; for several, forges_threads_get_many takes them in one call.",
      ],
      ...effect("forges_threads_get"),
      input: schemas.threadParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.getThread(args)),
    }),
    defineTool({
      name: "forges_threads_get_many",
      title: forgeToolTitle("forges_threads_get_many", "Get Review Threads"),
      description: `Get up to ${MAX_BATCH_ITEMS} review threads of one pull request in one call, by the ids forges_threads_list returned, read in parallel. The answer is a list in the order of threadIds, each item with its threadId and either result, the thread with every comment body in full, or error.`,
      snippet: `Get up to ${MAX_BATCH_ITEMS} review threads at once from GitHub, GitLab, Gitea, or Bitbucket.`,
      guidelines: [
        "Use forges_threads_get_many when you need two or more review threads, instead of one forges_threads_get call each.",
      ],
      ...effect("forges_threads_get_many"),
      input: schemas.threadsParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.getThreads(args)),
    }),
    defineTool({
      name: "forges_threads_reply",
      title: forgeToolTitle("forges_threads_reply", "Reply to Review Thread"),
      description:
        "Post a reply inside an existing review thread, keeping the answer attached to the code it discusses instead of adding a standalone pull-request comment. This writes to the hosted platform under the local credentials.",
      snippet: "Reply inside a review thread on GitHub, GitLab, Gitea, or Bitbucket.",
      guidelines: [
        "Use forges_threads_reply to answer inside the thread, not as a standalone pull-request comment.",
      ],
      ...effect("forges_threads_reply"),
      input: schemas.replyThreadParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.replyToThread(args)),
    }),
    defineTool({
      name: "forges_threads_comments_update",
      title: forgeToolTitle("forges_threads_comments_update", "Edit Review Thread Comment"),
      description:
        "Replace the body of one comment inside a review thread, by the threadId and the comment id forges_threads_get lists. A comment outside that thread is not found. It writes under the local credentials and the old text is gone afterwards, so confirm the new text with the user first. Returns the comment as stored.",
      snippet: "Edit a review thread comment on GitHub, GitLab, or Gitea.",
      guidelines: [
        "Use forges_threads_comments_update to fix a thread reply instead of replying again, with the whole new body.",
      ],
      ...effect("forges_threads_comments_update"),
      input: schemas.updateThreadCommentParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.updateThreadComment(args)),
    }),
    defineTool({
      name: "forges_threads_comments_delete",
      title: forgeToolTitle("forges_threads_comments_delete", "Delete Review Thread Comment"),
      description:
        "Delete one comment from a review thread for good, by the threadId and the comment id forges_threads_get lists. A comment outside that thread is not found. It writes under the local credentials and no forge can bring the comment back. Gitea before 1.25 keeps a review comment it is asked to delete, and that comes back as an error, not a success. Returns deleted: true with the comment id.",
      snippet: "Delete a review thread comment on GitHub, GitLab, or Gitea.",
      guidelines: [
        "Use forges_threads_comments_delete only when the user explicitly asks to remove a thread comment. To fix one, edit it with forges_threads_comments_update.",
      ],
      ...effect("forges_threads_comments_delete"),
      input: schemas.deleteThreadCommentParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.deleteThreadComment(args)),
    }),
    defineTool({
      name: "forges_threads_resolve",
      title: forgeToolTitle("forges_threads_resolve", "Resolve Review Thread"),
      description: `Mark one review thread resolved. This writes to the hosted platform under the local credentials, so resolve a thread only after the point it raised has actually been addressed. The answer is the thread's new state with a commentCount in place of the comments, which forges_threads_get reads in full.`,
      snippet: "Resolve a review thread on GitHub, GitLab, Gitea, or Bitbucket.",
      guidelines: [
        "Use forges_threads_resolve only when the user explicitly asks to resolve a thread.",
      ],
      ...effect("forges_threads_resolve"),
      input: schemas.threadStateParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.resolveThread(args)),
    }),
    defineTool({
      name: "forges_threads_resolve_many",
      title: forgeToolTitle("forges_threads_resolve_many", "Resolve Review Threads"),
      description: `Mark up to ${MAX_BATCH_ITEMS} review threads of one pull request resolved in one call, one write at a time. This writes to the hosted platform under the local credentials, so resolve only threads whose point has actually been addressed. The answer is a list in the order of threadIds, each item with its threadId and either result, the new state with a commentCount, or error: a thread that fails leaves the others resolved, so retry only the failed ids.`,
      snippet: `Resolve up to ${MAX_BATCH_ITEMS} review threads at once on GitHub, GitLab, Gitea, or Bitbucket.`,
      guidelines: [
        "Use forges_threads_resolve_many only when the user explicitly asks to resolve several threads, instead of one forges_threads_resolve call each.",
      ],
      ...effect("forges_threads_resolve_many"),
      input: schemas.threadsStateParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.resolveThreads(args)),
    }),
    defineTool({
      name: "forges_threads_unresolve",
      title: forgeToolTitle("forges_threads_unresolve", "Unresolve Review Thread"),
      description: `Reopen one resolved review thread. This writes to the hosted platform under the local credentials. The answer is the thread's new state with a commentCount in place of the comments, which forges_threads_get reads in full.`,
      snippet: "Unresolve a review thread on GitHub, GitLab, Gitea, or Bitbucket.",
      guidelines: [
        "Use forges_threads_unresolve only when the user explicitly asks to reopen a thread.",
      ],
      ...effect("forges_threads_unresolve"),
      input: schemas.threadStateParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.unresolveThread(args)),
    }),
    defineTool({
      name: "forges_threads_unresolve_many",
      title: forgeToolTitle("forges_threads_unresolve_many", "Unresolve Review Threads"),
      description: `Reopen up to ${MAX_BATCH_ITEMS} resolved review threads of one pull request in one call, one write at a time. This writes to the hosted platform under the local credentials. The answer is a list in the order of threadIds, each item with its threadId and either result, the new state with a commentCount, or error, so retry only the failed ids.`,
      snippet: `Unresolve up to ${MAX_BATCH_ITEMS} review threads at once on GitHub, GitLab, Gitea, or Bitbucket.`,
      guidelines: [
        "Use forges_threads_unresolve_many only when the user explicitly asks to reopen several threads, instead of one forges_threads_unresolve call each.",
      ],
      ...effect("forges_threads_unresolve_many"),
      input: schemas.threadsStateParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.unresolveThreads(args)),
    }),
    defineTool({
      name: "forges_local_inspect",
      title: forgeToolTitle("forges_local_inspect", "Inspect Local Repository"),
      description:
        "Read local Git status, tracked paths and recent HEAD commit messages. Status rows and tracked paths page separately: follow nextStatusOffset or nextFilesOffset until null, keeping paths unchanged. No fetch or writes; concurrent edits can change pagination.",
      snippet: "Read local status, tracked files and path history without shell chains.",
      guidelines: [
        "Use forges_local_inspect for local Git status and path history; paths are Git pathspecs, not shell commands.",
      ],
      ...effect("forges_local_inspect"),
      input: schemas.localInspectParameters,
      execute: (args, { signal }) => call(signal, (operations) => operations.inspectLocal(args)),
    }),
    defineTool({
      name: "forges_local_merge_verify",
      title: forgeToolTitle("forges_local_merge_verify", "Verify Local Merge"),
      description:
        "Read local Git ancestry and compare selected paths between a PR head and its merge commit. No fetch or writes. This is not permission to delete a branch.",
      snippet: "Verify merge ancestry and selected file contents in a local checkout.",
      guidelines: [
        "Use forges_local_merge_verify after fetching the target ref; matching paths alone never authorizes branch deletion.",
      ],
      ...effect("forges_local_merge_verify"),
      input: schemas.localMergeParameters,
      execute: (args, { signal }) =>
        call(signal, (operations) => operations.verifyLocalMerge(args)),
    }),
  ];
}
