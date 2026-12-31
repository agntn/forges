import { Type, type TObject, type TProperties, type TSchema } from "@agntn/tools";
import { MAX_BATCH_ITEMS } from "./batch.ts";
import { DEFAULT_WINDOW_CHARS, MAX_BODY_PREVIEW_CHARS, MAX_WINDOW_CHARS } from "./text-window.ts";
import { THREAD_EVENT_KINDS } from "./thread-event.ts";
import type { PullRequestReviewEvent, ThreadEventKind } from "./types.ts";
import { BLOCKER_REPOSITORY, MAX_REVIEW_COMMENTS } from "./update-input.ts";

const commonPlatforms = [
  "github",
  "gitlab",
  "gitea",
  "bitbucket",
  "gitee",
  "azure-devops",
  "gitcafe",
  "pushin",
  "sourcehut",
  "tangled",
] as const;

/** The platforms accepted across the tool surface. */
export type ForgesPlatform = (typeof commonPlatforms)[number] | "cursor-origin" | "artifacts";

/**
 * Build the parameter schemas for the forges tool surface.
 *
 * `src/tools.ts` calls this once. `Type` comes from `@agntn/tools`: OMP rewrites a bare `typebox`.
 *
 * No schema carries a token or a base URL: credentials come from the local
 * detection chain and endpoints from the `FORGES_*_BASE_URL` variables, so a
 * model can never point an operation at a host of its choosing.
 */
export function forgesToolSchemas() {
  function platforms<T extends ForgesPlatform>(names: readonly T[], description: string) {
    return Type.Optional(
      Type.Unsafe<T>({ type: "string", enum: names, description, default: "github" }),
    );
  }
  const platform = platforms(commonPlatforms, "Forge (default: github)");
  const originPlatform = platforms(
    [...commonPlatforms, "cursor-origin"],
    "Forge (default: github). Cursor Origin is experimental.",
  );
  const gitDescription = "Forge (default: github). Artifacts uses a namespace as owner.";
  const gitPlatform = platforms([...commonPlatforms, "artifacts"], gitDescription);
  const gitReadPlatform = platforms(
    [...commonPlatforms, "cursor-origin", "artifacts"],
    "Default github. Artifacts owner: namespace. Origin: experimental",
  );
  /** Repository tools take the owner inside `repo` as readily as on its own field. */
  const owner = Type.Optional(
    Type.String({
      description: "Owner for an unqualified repo. On SourceHut, use ~user.",
      minLength: 1,
    }),
  );
  /** Listing an account's repositories has no repo to carry the owner. */
  const accountOwner = Type.String({
    description: "Repository owner or organization. On SourceHut, use ~user.",
    minLength: 1,
  });
  const repo = Type.String({
    description: "owner/name, or name with owner. On SourceHut, use ~user/name.",
    minLength: 1,
  });
  const contributionTemplateKind = Type.Unsafe<"issue" | "pull_request">({
    type: "string",
    enum: ["issue", "pull_request"],
    description: "Contribution template kind",
  });
  const contributionTemplateKey = Type.String({
    description: "Provider key returned by the contribution-template list operation",
    minLength: 1,
  });
  const sha = Type.String({ description: "Commit SHA", minLength: 1 });
  const tag = Type.String({ description: "Release tag name", minLength: 1 });
  const releaseName = Type.Optional(Type.String({ description: "Release title" }));
  const releaseBody = Type.Optional(Type.String({ description: "Release notes" }));
  const draft = Type.Optional(
    Type.Boolean({ description: "Keep the release an unpublished draft. GitLab rejects true." }),
  );
  const prerelease = Type.Optional(
    Type.Boolean({ description: "Mark the release a pre-release. GitLab rejects true." }),
  );
  const branch = Type.Optional(Type.String({ description: "Filter by branch", minLength: 1 }));
  const ref = Type.Optional(
    Type.String({ description: "Branch, tag, or commit reference", minLength: 1 }),
  );
  const path = Type.Optional(
    Type.String({ description: "Filter by repository path", minLength: 1 }),
  );
  const since = Type.Optional(
    Type.String({ description: "Only commits at or after this ISO-8601 date", minLength: 1 }),
  );
  const until = Type.Optional(
    Type.String({ description: "Only commits at or before this ISO-8601 date", minLength: 1 }),
  );
  /** Every sliced read takes the same size bounds as `readTextWindow`. */
  const maxChars = (what: string) =>
    Type.Optional(
      Type.Integer({
        description: `Maximum ${what} UTF-16 code units to return; defaults to ${DEFAULT_WINDOW_CHARS}`,
        minimum: 1,
        maximum: MAX_WINDOW_CHARS,
      }),
    );
  const cursor = Type.Optional(
    Type.String({
      description: "Previous nextCursor, unchanged. Omit for page one.",
      minLength: 1,
    }),
  );
  const perPage = Type.Optional(
    Type.Integer({ description: "Results per page", minimum: 1, maximum: 100 }),
  );
  /** Opt in, so one search page can't flood the context. */
  const bodyChars = Type.Optional(
    Type.Integer({
      description:
        "Return the start of each hit's body, up to this many UTF-16 code units, with bodyTruncated on the cut ones; 0 or omitted leaves bodies out",
      minimum: 0,
      maximum: MAX_BODY_PREVIEW_CHARS,
    }),
  );
  const state = Type.Optional(
    Type.Unsafe<"open" | "closed" | "all">({
      type: "string",
      enum: ["open", "closed", "all"],
      description: "Filter by state",
    }),
  );
  const number = Type.Integer({ description: "Issue or pull-request number", minimum: 1 });
  /** Gitee issues go by a key such as I8ZQ2A, so an issue takes text too. */
  const issueNumberBranches = [
    Type.Integer({ minimum: 1 }),
    Type.String({ pattern: "^(?=[^A-Za-z]*[A-Za-z])[A-Za-z0-9]+$" }),
  ];
  const issueNumber = Type.Union(issueNumberBranches, {
    description: "Issue number, or on Gitee its key such as I8ZQ2A",
  });
  const threadState = Type.Optional(
    Type.Unsafe<"unresolved" | "resolved" | "all">({
      type: "string",
      enum: ["unresolved", "resolved", "all"],
      description: "Filter by resolved state",
    }),
  );
  const threadId = Type.String({ description: "Review thread id", minLength: 1 });
  /** The key list of a `_many` tool, capped before any request. */
  const keyList = <T extends TSchema>(item: T, description: string) =>
    Type.Array(item, { minItems: 1, maxItems: MAX_BATCH_ITEMS, description });
  const issueNumbers = keyList(
    issueNumber,
    `Up to ${MAX_BATCH_ITEMS} issue numbers, or Gitee keys such as I8ZQ2A`,
  );
  const pullRequestNumbers = keyList(
    Type.Integer({ minimum: 1 }),
    `Up to ${MAX_BATCH_ITEMS} pull request numbers`,
  );
  const threadIds = keyList(
    Type.String({ minLength: 1 }),
    `Up to ${MAX_BATCH_ITEMS} review thread ids`,
  );
  const commentId = Type.String({ description: "Discussion comment id", minLength: 1 });
  const assignees = Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      description: "Assignee logins. GitLab Free accepts only one.",
      maxItems: 10,
    }),
  );

  /** Only gh hands out a named login's token, so the other platforms reject it. */
  const account = Type.Optional(
    Type.String({
      description: "GitHub login matching the credential. Omit for the pinned one.",
      minLength: 1,
    }),
  );

  /** A closed object rejects a stray `per_page` instead of quietly shrinking the page. */
  function closed<T extends TProperties>(properties: T): TObject<T> {
    return Type.Object(properties, { additionalProperties: false });
  }

  const listRepositoriesParameters = closed({
    platform: gitPlatform,
    owner: accountOwner,
    cursor,
    perPage,
  });
  const repositoryParameters = closed({ platform: gitReadPlatform, owner, repo, account });
  const repositoryContentsParameters = closed({
    platform: gitReadPlatform,
    owner,
    repo,
    path: Type.String({
      description: 'File or directory path; "" or "/" reads the repository root',
    }),
    ref: Type.Optional(
      Type.String({
        description:
          "Branch, tag or commit SHA; defaults to the default branch. Continue a file with the returned sha",
        minLength: 1,
      }),
    ),
    offset: Type.Optional(
      Type.Integer({
        description:
          "UTF-16 code-unit offset returned by the previous slice; continue with its sha as ref",
        minimum: 0,
      }),
    ),
    maxChars: maxChars("file"),
    query: Type.Optional(
      Type.String({
        description: "Find this literal on one line in a file. Requires ref; omit maxChars",
        minLength: 1,
        maxLength: 256,
      }),
    ),
    context: Type.Optional(
      Type.Integer({
        description: "UTF-16 units either side of the first hit on each line (default 40)",
        minimum: 0,
        maximum: 100,
      }),
    ),
  });
  const listTreeParameters = closed({
    platform,
    owner,
    repo,
    path: Type.Optional(
      Type.String({ description: 'Directory to list below; "" or "/" is the root' }),
    ),
    ref: Type.Optional(
      Type.String({
        description: "Branch, tag or commit SHA; defaults to the default branch",
        minLength: 1,
      }),
    ),
    cursor,
    perPage: Type.Optional(
      Type.Integer({ description: "Paths per page, defaults to 100", minimum: 1, maximum: 100 }),
    ),
  });
  const listContributionTemplatesParameters = closed({
    platform,
    owner,
    repo,
    kind: contributionTemplateKind,
    cursor,
    perPage,
  });
  const contributionTemplateParameters = closed({
    platform,
    owner,
    repo,
    kind: contributionTemplateKind,
    key: contributionTemplateKey,
  });
  const codeSearchParameters = closed({
    platform,
    query: Type.String({
      description: "Search query in the selected provider's syntax",
      minLength: 1,
    }),
    owner,
    repo: Type.Optional(repo),
    cursor,
    perPage,
  });
  const globalPullRequestSearchParameters = closed({
    platform,
    query: Type.Optional(
      Type.String({
        description:
          "Native pull-request query: qualifiers such as created: on GitHub, keywords on Gitea and GitLab. Optional with author or owner",
        minLength: 1,
      }),
    ),
    author: Type.Optional(
      Type.String({
        description: "Login of the pull request author, on every platform",
        minLength: 1,
      }),
    ),
    owner,
    repo: Type.Optional(repo),
    cursor,
    perPage,
    sort: Type.Optional(
      Type.Unsafe<"created" | "updated" | "comments">({
        type: "string",
        enum: ["created", "updated", "comments"],
        description: "Sort field; omit for best match",
      }),
    ),
    order: Type.Optional(
      Type.Unsafe<"asc" | "desc">({
        type: "string",
        enum: ["asc", "desc"],
        description: "Sort direction; defaults to desc",
      }),
    ),
    bodyChars,
  });
  const globalIssueSearchParameters = closed({
    platform,
    query: Type.Optional(
      Type.String({
        description:
          "Native issue query: qualifiers such as no:assignee on GitHub, keywords on Gitea and GitLab. Optional with author, labels or owner",
        minLength: 1,
      }),
    ),
    author: Type.Optional(
      Type.String({
        description: "Login of the issue author, on every platform",
        minLength: 1,
      }),
    ),
    owner,
    repo: Type.Optional(repo),
    state,
    labels: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description:
          "Label names an issue must all carry, on every platform; no commas or double quotes",
        maxItems: 10,
      }),
    ),
    cursor,
    perPage,
    sort: Type.Optional(
      Type.Unsafe<"created" | "updated" | "comments">({
        type: "string",
        enum: ["created", "updated", "comments"],
        description: "Sort field; omit for best match",
      }),
    ),
    order: Type.Optional(
      Type.Unsafe<"asc" | "desc">({
        type: "string",
        enum: ["asc", "desc"],
        description: "Sort direction; defaults to desc",
      }),
    ),
    bodyChars,
  });
  const commitSearchParameters = closed({
    platform,
    query: Type.String({
      description: "Native commit query, including author-date: or committer-date: qualifiers",
      minLength: 1,
    }),
    owner,
    repo: Type.Optional(repo),
    cursor,
    perPage,
  });
  const commitParameters = closed({ platform: gitReadPlatform, owner, repo, sha });
  /**
   * The waiting mode of the check listing. The bound repeats
   * `MAX_WAIT_SECONDS` from `src/poll.ts`, which this file cannot
   * import: it ships to npm and `src/` does not.
   */
  const waitSeconds = Type.Optional(
    Type.Integer({
      description:
        "Wait up to this many seconds for every check to conclude, instead of reading the current state once",
      minimum: 1,
      maximum: 300,
    }),
  );
  const listCommitChecksParameters = closed({
    platform: originPlatform,
    owner,
    repo,
    ref: Type.String({
      description:
        "Commit SHA, branch, or tag whose checks to list; a branch or tag reads the commit it points at now",
      minLength: 1,
    }),
    cursor,
    perPage,
    waitSeconds,
  });
  const commitPatchParameters = closed({
    platform,
    owner,
    repo,
    sha,
    path: Type.Optional(
      Type.String({ description: "Only return the patch stream for this file path", minLength: 1 }),
    ),
    offset: Type.Optional(
      Type.Integer({
        description:
          "UTF-16 code-unit offset returned by the previous slice; continue with its sha and same path",
        minimum: 0,
      }),
    ),
    maxChars: maxChars("patch"),
  });
  const listCommitsParameters = closed({
    platform: gitReadPlatform,
    owner,
    repo,
    ref,
    path,
    since,
    until,
    cursor,
    perPage,
  });
  const compareCommitsParameters = closed({
    platform,
    owner,
    repo,
    base: Type.String({
      description:
        "Branch, tag, or commit SHA the range starts from, as in git log base..head; ~N and ^N work, so sha^ against head sha is that one commit",
      minLength: 1,
    }),
    head: Type.String({
      description: "Branch, tag, or commit SHA the range ends at",
      minLength: 1,
    }),
    files: Type.Optional(
      Type.Boolean({
        description:
          "Also return the net changed files from the merge base to head, on the first page only",
      }),
    ),
    cursor,
    perPage,
  });
  const listCiRunsParameters = closed({
    platform,
    owner,
    repo,
    branch,
    workflow: Type.Optional(
      Type.String({
        description:
          "Only runs of this workflow: its file name such as test.yml, or its numeric id on GitHub; the pipeline name on GitLab. Gitea needs 1.27, Forgejo 15",
        minLength: 1,
      }),
    ),
    cursor,
    perPage,
  });
  const listCiJobsParameters = closed({
    platform,
    owner,
    repo,
    account,
    runId: Type.String({
      description: "CI run id from forges_ci_runs_list; a pipeline id on GitLab",
      minLength: 1,
    }),
    attempt: Type.Optional(
      Type.Integer({
        description: "GitHub workflow attempt, starting at 1. Omit or pass 0 for the latest jobs.",
        minimum: 0,
        maximum: Number.MAX_SAFE_INTEGER,
      }),
    ),
    cursor,
    perPage,
  });
  const ciJobLogParameters = closed({
    platform,
    owner,
    repo,
    jobId: Type.String({
      description:
        "CI job id from forges_ci_jobs_list; on GitHub a check id from forges_pull_requests_checks works too",
      minLength: 1,
    }),
    offset: Type.Optional(
      Type.Integer({
        description: "UTF-16 code-unit offset returned by the previous slice",
        minimum: 0,
      }),
    ),
    maxChars: maxChars("log"),
  });
  const rerunCiJobParameters = closed({
    platform: platforms(["github"], "GitHub Actions only"),
    owner,
    repo,
    jobId: Type.String({
      description:
        "GitHub Actions job id from forges_ci_jobs_list or forges_ci_jobs_log, not the run id",
      pattern: "^[1-9][0-9]*$",
    }),
    account,
  });
  const branchRequirementsParameters = closed({
    platform: platforms(["github"], "GitHub only"),
    owner,
    repo,
    branch: Type.String({
      description: "Exact branch name, such as main or release/1.x",
      minLength: 1,
    }),
    account,
  });
  const listBranchesParameters = closed({
    platform: gitReadPlatform,
    owner,
    repo,
    prefix: Type.Optional(
      Type.String({ description: "Case-sensitive branch prefix, e.g. release/", minLength: 1 }),
    ),
    cursor,
    perPage,
  });
  const listTagsParameters = closed({ platform: originPlatform, owner, repo, cursor, perPage });
  const listLabelsParameters = closed({ platform, owner, repo, cursor, perPage });
  const listReleasesParameters = closed({ platform, owner, repo, cursor, perPage });
  const releaseParameters = closed({
    platform,
    owner,
    repo,
    tag,
    offset: Type.Optional(
      Type.Integer({
        description: "UTF-16 code-unit offset into the notes; pass the previous read's nextOffset",
        minimum: 0,
      }),
    ),
    maxChars: maxChars("notes"),
    notesHash: Type.Optional(
      Type.String({
        description: "notesHash from the previous read; required whenever offset is above 0",
        pattern: "^[0-9a-f]{16}$",
      }),
    ),
  });
  const createReleaseParameters = closed({
    platform,
    owner,
    repo,
    tag,
    name: releaseName,
    body: releaseBody,
    ref: Type.Optional(
      Type.String({
        description: "Branch or commit to tag when the tag does not exist yet",
        minLength: 1,
      }),
    ),
    draft,
    prerelease,
    account,
  });
  const updateReleaseParameters = closed({
    platform,
    owner,
    repo,
    tag,
    name: releaseName,
    body: releaseBody,
    draft,
    prerelease,
    account,
  });
  const repositoryItems = { owner, repo, cursor, perPage, state };
  const listIssuesParameters = closed({ platform, ...repositoryItems });
  const listPullRequestsParameters = closed({ platform: originPlatform, ...repositoryItems });
  const searchRepositoryItemsParameters = closed({
    platform,
    owner,
    repo,
    query: Type.String({
      description: "Search query in the selected provider's syntax",
      minLength: 1,
    }),
    cursor,
    perPage,
    state,
    bodyChars,
  });
  /** A long issue or pull-request body reads in slices, like release notes. */
  const bodyOffset = Type.Optional(
    Type.Integer({
      description: "UTF-16 code-unit offset into the body; pass the previous read's nextOffset",
      minimum: 0,
    }),
  );
  const bodyHash = Type.Optional(
    Type.String({
      description: "bodyHash from the previous read; required whenever offset is above 0",
      pattern: "^[0-9a-f]{16}$",
    }),
  );
  const bodyWindow = { offset: bodyOffset, maxChars: maxChars("body"), bodyHash };
  /** A list shares one body ceiling, so continuing a long body stays with the single tool. */
  const sharedMaxChars = Type.Optional(
    Type.Integer({
      description: `Maximum body UTF-16 code units for each item; defaults to ${DEFAULT_WINDOW_CHARS}, and all the bodies share ${MAX_WINDOW_CHARS}`,
      minimum: 1,
      maximum: MAX_WINDOW_CHARS,
    }),
  );
  const issueParameters = closed({ platform, owner, repo, number: issueNumber, ...bodyWindow });
  const issuesParameters = closed({
    platform,
    owner,
    repo,
    numbers: issueNumbers,
    maxChars: sharedMaxChars,
  });
  const closingIssues = Type.Optional(
    Type.Boolean({
      description:
        "Also list the issues the pull request closes on merge, at the cost of one more request; null where the platform cannot tell",
    }),
  );
  const pullRequestParameters = closed({
    platform: originPlatform,
    owner,
    repo,
    number,
    ...bodyWindow,
    closingIssues,
  });
  const pullRequestsParameters = closed({
    platform: originPlatform,
    owner,
    repo,
    numbers: pullRequestNumbers,
    maxChars: sharedMaxChars,
    closingIssues,
  });
  const pullRequestPage = { owner, repo, number, cursor, perPage };
  const listIssueCommentsParameters = closed({
    platform,
    owner,
    repo,
    number: issueNumber,
    cursor,
    perPage,
  });
  const listPullRequestFilesParameters = closed({ platform: originPlatform, ...pullRequestPage });
  const listPullRequestChecksParameters = closed({
    platform: originPlatform,
    owner,
    repo,
    number,
    cursor,
    perPage,
    waitSeconds,
    headSha: Type.Optional(
      Type.String({
        description:
          "The full SHA you just pushed: checks are listed only once the pull request points at it, so a read right after a push never reports the previous head's checks",
        minLength: 1,
      }),
    ),
  });
  const listPullRequestReviewsParameters = closed({ platform, ...pullRequestPage });
  const pullRequestReviewParameters = closed({
    platform,
    owner,
    repo,
    number,
    reviewId: Type.String({ description: "Review id returned by the reviews list", minLength: 1 }),
  });
  const createPullRequestReviewParameters = closed({
    platform,
    owner,
    repo,
    number,
    event: Type.Unsafe<PullRequestReviewEvent>({
      type: "string",
      enum: ["approve", "request_changes", "comment"],
      description: "Review verdict. A comment neither approves nor requests changes.",
    }),
    body: Type.Optional(
      Type.String({ description: "Review text, required for comment and request_changes" }),
    ),
    comments: Type.Optional(
      Type.Array(
        closed({
          path: Type.String({ description: "File path from the diff", minLength: 1 }),
          line: Type.Integer({ description: "File line, the last in a range", minimum: 1 }),
          side: Type.Optional(
            Type.Unsafe<"left" | "right">({
              type: "string",
              enum: ["left", "right"],
              description: "right for the new file (default), left for the old one",
            }),
          ),
          startLine: Type.Optional(
            Type.Integer({
              description: "First line of a range on the same side, before line (GitHub only)",
              minimum: 1,
            }),
          ),
          body: Type.String({ description: "Inline comment text", minLength: 1 }),
        }),
        {
          description: `Up to ${MAX_REVIEW_COMMENTS} inline comments to submit with the review`,
          maxItems: MAX_REVIEW_COMMENTS,
        },
      ),
    ),
    account,
  });
  const dismissPullRequestReviewParameters = closed({
    platform,
    owner,
    repo,
    number,
    reviewId: Type.String({
      description: "Review id from forges_pull_requests_reviews, not an inline comment id",
      minLength: 1,
    }),
    message: Type.String({
      description:
        "Why the review no longer applies; the forge shows it beside the dismissed review",
      minLength: 1,
    }),
    account,
  });
  const commentParameters = closed({ platform: originPlatform, owner, repo, number, commentId });
  const issueCommentParameters = closed({
    platform,
    owner,
    repo,
    number: issueNumber,
    commentId,
  });
  const reactionCommentId = Type.Optional(
    Type.String({
      description:
        "Read the reactions on this discussion comment, by the id the comment list returned, instead of on the issue or pull request itself",
      minLength: 1,
    }),
  );
  const listReactionsParameters = closed({
    platform,
    owner,
    repo,
    number: issueNumber,
    commentId: reactionCommentId,
    cursor,
    perPage,
  });
  const listEventsParameters = closed({
    platform: originPlatform,
    owner,
    repo,
    number,
    kinds: Type.Optional(
      Type.Array(Type.Unsafe<ThreadEventKind>({ type: "string", enum: THREAD_EVENT_KINDS }), {
        description:
          'Keep only these event kinds, such as ["referenced"] for the issues, pull requests and commits that mention this one',
        minItems: 1,
        maxItems: THREAD_EVENT_KINDS.length,
      }),
    ),
    cursor,
    perPage,
  });
  const listIssueEventsParameters = closed({
    platform,
    owner,
    repo,
    number: issueNumber,
    kinds: Type.Optional(
      Type.Array(Type.Unsafe<ThreadEventKind>({ type: "string", enum: THREAD_EVENT_KINDS }), {
        description:
          'Keep only these event kinds, such as ["referenced"] for the issues, pull requests and commits that mention this one',
        minItems: 1,
        maxItems: THREAD_EVENT_KINDS.length,
      }),
    ),
    cursor,
    perPage,
  });
  /** The waiting mode of the comment and reaction reads, under the same bound as the checks. */
  const discussionWaitSeconds = Type.Optional(
    Type.Integer({
      description:
        "Wait up to this many seconds for a matching item to change, instead of reading once; give it with since to catch a bot's next edit after a push",
      minimum: 1,
      maximum: 300,
    }),
  );
  const sinceTime = (items: string) =>
    Type.Optional(
      Type.String({
        description: `Only ${items} at or after this ISO-8601 time, such as the moment you pushed`,
        minLength: 1,
      }),
    );
  const listPullRequestCommentsParameters = closed({
    platform: originPlatform,
    ...pullRequestPage,
    marker: Type.Optional(
      Type.String({
        description:
          "Only comments whose body contains this text, such as a review bot's hidden sticky marker (codex-pull-request-review-summary, pr-lens:sticky)",
        minLength: 1,
      }),
    ),
    since: sinceTime("comments created or edited"),
    waitSeconds: discussionWaitSeconds,
  });
  const listPullRequestReactionsParameters = closed({
    platform,
    owner,
    repo,
    number,
    commentId: reactionCommentId,
    cursor,
    perPage,
    author: Type.Optional(
      Type.String({
        description: "Only reactions left by this login, such as a review bot's",
        minLength: 1,
      }),
    ),
    since: sinceTime("reactions left"),
    waitSeconds: discussionWaitSeconds,
  });
  const parent = Type.Integer({ description: "Number of the parent issue", minimum: 1 });
  const subIssue = Type.Integer({
    description:
      "Number of the child issue in the same repository; forges looks up the id GitHub wants",
    minimum: 1,
  });
  const listSubIssuesParameters = closed({
    platform,
    owner,
    repo,
    number: parent,
    cursor,
    perPage,
  });
  const listIssueDependenciesParameters = closed({
    platform,
    owner,
    repo,
    account,
    number: Type.Integer({ description: "Issue number", minimum: 1 }),
    direction: Type.Optional(
      Type.Unsafe<"blocked_by" | "blocking">({
        type: "string",
        enum: ["blocked_by", "blocking"],
        default: "blocked_by",
        description: "blocked_by lists blockers. blocking lists issues this issue blocks.",
      }),
    ),
    cursor,
    perPage,
  });
  const issueDependencyParameters = closed({
    platform,
    owner,
    repo,
    number: Type.Integer({ description: "Number of the blocked issue", minimum: 1 }),
    blocker: Type.Integer({ description: "Number of the blocking issue", minimum: 1 }),
    blockerRepo: Type.Optional(
      Type.String({
        description: "Blocker's owner/name. Omit for the same repository.",
        pattern: BLOCKER_REPOSITORY.source,
      }),
    ),
    account,
  });
  const transferIssueParameters = closed({
    platform,
    owner,
    repo,
    number: Type.Integer({ description: "Number of the issue to move", minimum: 1 }),
    targetRepo: Type.String({
      description:
        "Repository the issue moves to: a bare name under the source owner, or owner/name. GitHub moves only within one owner",
      minLength: 1,
    }),
    targetOwner: Type.Optional(
      Type.String({
        description: "Owner for a bare targetRepo, such as a nested GitLab group parent/child",
        minLength: 1,
      }),
    ),
    account,
  });
  const removeSubIssueParameters = closed({
    platform,
    owner,
    repo,
    number: parent,
    subIssue,
    account,
  });
  const addSubIssueParameters = closed({
    platform,
    owner,
    repo,
    number: parent,
    subIssue,
    replaceParent: Type.Optional(
      Type.Boolean({
        description:
          "Move a child that already hangs under another parent; without it such a child is refused",
      }),
    ),
    account,
  });
  const createCommentParameters = closed({
    platform,
    owner,
    repo,
    number,
    body: Type.String({ description: "Comment body in the platform's Markdown", minLength: 1 }),
    account,
  });
  const createIssueCommentParameters = closed({
    platform,
    owner,
    repo,
    number: issueNumber,
    body: Type.String({ description: "Comment body in the platform's Markdown", minLength: 1 }),
    account,
  });
  const newCommentBody = Type.String({
    description: "The whole new body in the platform's Markdown, which replaces the old one",
    minLength: 1,
  });
  const updateCommentParameters = closed({
    platform: originPlatform,
    owner,
    repo,
    number,
    commentId,
    body: newCommentBody,
    account,
  });
  const updateIssueCommentParameters = closed({
    platform,
    owner,
    repo,
    number: issueNumber,
    commentId,
    body: newCommentBody,
    account,
  });
  const deleteCommentParameters = closed({
    platform: originPlatform,
    owner,
    repo,
    number,
    commentId,
    account,
  });
  const deleteIssueCommentParameters = closed({
    platform,
    owner,
    repo,
    number: issueNumber,
    commentId,
    account,
  });
  const issueType = Type.Optional(
    Type.String({
      description:
        "Issue type name from forges_issues_fields, such as Bug. GitHub only; elsewhere the write is refused.",
      minLength: 1,
    }),
  );
  /** One record schema for both writes; the update adds that unnamed fields stay put. */
  const issueFields = (more = "") =>
    Type.Optional(
      Type.Record(
        Type.String({ minLength: 1 }),
        Type.Union([
          Type.String({ minLength: 1 }),
          Type.Number(),
          Type.Array(Type.String({ minLength: 1 })),
        ]),
        {
          description: `Field name to value, names from forges_issues_fields: text, a YYYY-MM-DD date or an option name as a string, a number, or a list of option names for a multi-select, such as {"Priority": "High"}. GitHub organizations only; elsewhere the write is refused.${more}`,
        },
      ),
    );
  const issuesFieldsParameters = closed({ platform, owner, repo });
  const createIssueParameters = closed({
    platform,
    owner,
    repo,
    title: Type.String({ description: "Issue title", minLength: 1 }),
    body: Type.String({ description: "Issue body" }),
    labels: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description: "Label names as forges_repos_labels lists them",
      }),
    ),
    assignees,
    type: issueType,
    fields: issueFields(),
    account,
  });
  const createPullRequestParameters = closed({
    platform: originPlatform,
    owner,
    repo,
    title: Type.String({ description: "Pull-request title", minLength: 1 }),
    body: Type.String({ description: "Pull-request body" }),
    sourceBranch: Type.String({ description: "Source branch", minLength: 1 }),
    targetBranch: Type.String({ description: "Target branch", minLength: 1 }),
    draft: Type.Optional(Type.Boolean({ description: "Create as a draft pull request" })),
    assignees,
    account,
  });
  const listChanges = {
    addAssignees: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description: "Logins to assign next to the current ones. GitLab Free keeps one.",
        maxItems: 10,
      }),
    ),
    removeAssignees: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description: "Logins to unassign; the others stay",
        maxItems: 10,
      }),
    ),
    addLabels: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description: "Label names to add next to the current ones",
        maxItems: 100,
      }),
    ),
    removeLabels: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description: "Label names to remove; the others stay",
        maxItems: 100,
      }),
    ),
  };
  const updateIssueParameters = closed({
    platform,
    owner,
    repo,
    number: issueNumber,
    title: Type.Optional(Type.String({ description: "New issue title", minLength: 1 })),
    body: Type.Optional(Type.String({ description: "New issue body; replaces the old one" })),
    state: Type.Optional(
      Type.Unsafe<"open" | "closed">({
        type: "string",
        enum: ["open", "closed"],
        description: "Close or reopen",
      }),
    ),
    ...listChanges,
    type: issueType,
    clearType: Type.Optional(Type.Boolean({ description: "Take the issue type off" })),
    fields: issueFields(" Fields not named keep their values."),
    clearFields: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description: "Field names to empty; the others keep their values",
        maxItems: 25,
      }),
    ),
    account,
  });
  const updatePullRequestParameters = closed({
    platform,
    owner,
    repo,
    number,
    title: Type.Optional(Type.String({ description: "New pull-request title", minLength: 1 })),
    body: Type.Optional(
      Type.String({ description: "New pull-request body; replaces the old one" }),
    ),
    state: Type.Optional(
      Type.Unsafe<"open" | "closed">({
        type: "string",
        enum: ["open", "closed"],
        description: "Close or reopen; a merged pull request stays merged",
      }),
    ),
    ...listChanges,
    account,
  });
  const markPullRequestReadyParameters = closed({ platform, owner, repo, number, account });
  const mergePullRequestParameters = closed({
    platform,
    owner,
    repo,
    number,
    method: Type.Optional(
      Type.Unsafe<"merge" | "squash" | "rebase">({
        type: "string",
        enum: ["merge", "squash", "rebase"],
        description:
          "merge makes a merge commit, squash one commit, rebase replays the commits without a merge commit. Omitted, GitHub and Gitea make a merge commit and GitLab follows the project's settings; GitLab rejects rebase.",
      }),
    ),
    headSha: Type.Optional(
      Type.String({
        description:
          "Merge only while this is still the head commit: pass the headSha that was reviewed and checked, so a later push fails the merge",
        minLength: 1,
      }),
    ),
    title: Type.Optional(
      Type.String({
        description: "Subject of the merge or squash commit; the platform's default when omitted",
        minLength: 1,
      }),
    ),
    message: Type.Optional(
      Type.String({
        description: "Body of the merge or squash commit; GitLab takes it only with a title",
      }),
    ),
    account,
  });
  const userParameters = closed({
    platform,
    username: Type.String({ description: "Platform username", minLength: 1 }),
  });
  const authenticatedUserParameters = closed({ platform, account });
  const listThreadsParameters = closed({
    platform,
    owner,
    repo,
    number,
    cursor,
    perPage,
    state: threadState,
  });
  const threadParameters = closed({ platform, owner, repo, number, threadId });
  const threadsParameters = closed({ platform, owner, repo, number, threadIds });
  const threadStateParameters = closed({ platform, owner, repo, number, threadId, account });
  const threadsStateParameters = closed({ platform, owner, repo, number, threadIds, account });
  const replyThreadParameters = closed({
    platform,
    owner,
    repo,
    number,
    threadId,
    body: Type.String({ description: "Reply body", minLength: 1 }),
    account,
  });
  const threadCommentId = Type.String({
    description: "Id of one comment in the thread, as forges_threads_get lists them",
    minLength: 1,
  });
  const updateThreadCommentParameters = closed({
    platform,
    owner,
    repo,
    number,
    threadId,
    commentId: threadCommentId,
    body: newCommentBody,
    account,
  });
  const deleteThreadCommentParameters = closed({
    platform,
    owner,
    repo,
    number,
    threadId,
    commentId: threadCommentId,
    account,
  });

  const localMergeParameters = closed({
    cwd: Type.String({ description: "Local checkout directory", minLength: 1 }),
    head: Type.String({ description: "PR head commit or ref", minLength: 1 }),
    mergeCommit: Type.String({
      description: "Merge or squash commit reported by the forge",
      minLength: 1,
    }),
    target: Type.String({ description: "Local target ref, fetched by the caller", minLength: 1 }),
    paths: Type.Array(Type.String({ minLength: 1 }), {
      description: "Literal paths relative to the repository root",
      minItems: 1,
      maxItems: 100,
    }),
  });

  const localInspectParameters = closed({
    cwd: Type.String({ description: "Local checkout directory", minLength: 1 }),
    paths: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description:
          "Git pathspecs relative to the repository root; omitted means all paths. Wildcards and :(literal) are supported.",
        maxItems: 100,
      }),
    ),
    filesOffset: Type.Optional(
      Type.Integer({
        description:
          "Zero-based inventory offset; use nextFilesOffset to continue with the same paths",
        minimum: 0,
        maximum: Number.MAX_SAFE_INTEGER,
      }),
    ),
    filesLimit: Type.Optional(
      Type.Integer({
        description:
          "Maximum tracked paths per page, default 1000; names also have a 64 KiB page budget",
        minimum: 1,
        maximum: 1000,
      }),
    ),
    statusOffset: Type.Optional(
      Type.Integer({
        description:
          "Zero-based status row offset; use nextStatusOffset to continue with the same paths",
        minimum: 0,
        maximum: Number.MAX_SAFE_INTEGER,
      }),
    ),
    statusLimit: Type.Optional(
      Type.Integer({
        description:
          "Maximum status rows per page, default 1000; paths also have a 64 KiB page budget",
        minimum: 1,
        maximum: 1000,
      }),
    ),
    historyLimit: Type.Optional(
      Type.Integer({
        description: "Maximum HEAD commits to return, including message bodies; defaults to 3",
        minimum: 1,
        maximum: 100,
      }),
    ),
  });

  return {
    localInspectParameters,
    localMergeParameters,
    listRepositoriesParameters,
    repositoryParameters,
    repositoryContentsParameters,
    listTreeParameters,
    listContributionTemplatesParameters,
    contributionTemplateParameters,
    codeSearchParameters,
    commitParameters,
    listCommitChecksParameters,
    commitPatchParameters,
    listCommitsParameters,
    compareCommitsParameters,
    commitSearchParameters,
    globalPullRequestSearchParameters,
    globalIssueSearchParameters,
    listCiRunsParameters,
    listCiJobsParameters,
    ciJobLogParameters,
    rerunCiJobParameters,
    listBranchesParameters,
    branchRequirementsParameters,
    listTagsParameters,
    listLabelsParameters,
    listReleasesParameters,
    releaseParameters,
    createReleaseParameters,
    updateReleaseParameters,
    listIssuesParameters,
    listPullRequestsParameters,
    searchRepositoryItemsParameters,
    issueParameters,
    issuesParameters,
    listIssueCommentsParameters,
    issueCommentParameters,
    listIssueEventsParameters,
    createIssueCommentParameters,
    updateIssueCommentParameters,
    deleteIssueCommentParameters,
    pullRequestParameters,
    pullRequestsParameters,
    listPullRequestFilesParameters,
    listPullRequestChecksParameters,
    listPullRequestReviewsParameters,
    pullRequestReviewParameters,
    createPullRequestReviewParameters,
    dismissPullRequestReviewParameters,
    commentParameters,
    listReactionsParameters,
    listEventsParameters,
    listPullRequestCommentsParameters,
    listPullRequestReactionsParameters,
    listSubIssuesParameters,
    addSubIssueParameters,
    removeSubIssueParameters,
    listIssueDependenciesParameters,
    issueDependencyParameters,
    transferIssueParameters,
    createCommentParameters,
    updateCommentParameters,
    deleteCommentParameters,
    issuesFieldsParameters,
    createIssueParameters,
    updateIssueParameters,
    createPullRequestParameters,
    updatePullRequestParameters,
    markPullRequestReadyParameters,
    mergePullRequestParameters,
    userParameters,
    authenticatedUserParameters,
    listThreadsParameters,
    threadParameters,
    threadsParameters,
    threadStateParameters,
    threadsStateParameters,
    replyThreadParameters,
    updateThreadCommentParameters,
    deleteThreadCommentParameters,
  };
}

/** Parameter schemas for the forges tool surface, built with the package TypeBox. */
export type ForgesToolSchemas = ReturnType<typeof forgesToolSchemas>;
