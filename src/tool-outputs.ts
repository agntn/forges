import { Type, type TObject, type TProperties, type TSchema } from "@agntn/tools";

import type { ForgesToolName } from "../extensions/shared/tool-effects.ts";

/** `details` schemas, holding only the fields each library type promises. */
export function forgesToolOutputs(): Readonly<Record<ForgesToolName, TObject>> {
  const login = Type.Object({ login: Type.String() });
  const issueNumber = Type.Union([Type.Integer(), Type.String()]);
  const issueBase = {
    id: Type.String(),
    number: issueNumber,
    title: Type.String(),
    state: Type.Enum(["open", "closed"]),
    labels: Type.Array(Type.String()),
    author: login,
    assignees: Type.Array(login),
    createdAt: Type.String(),
    updatedAt: Type.String(),
    url: Type.String(),
    type: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    fields: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Union([Type.String(), Type.Number(), Type.Array(Type.String())]),
      ),
    ),
  };
  const issue = {
    ...issueBase,
    openBlockers: Type.Optional(Type.Integer({ minimum: 0 })),
  };
  const pullRequestHit = {
    ...issueBase,
    number: Type.Integer(),
    merged: Type.Boolean(),
    draft: Type.Boolean(),
  };
  const pullRequest = {
    ...pullRequestHit,
    sourceBranch: Type.String(),
    targetBranch: Type.String(),
    mergeCommitSha: Type.String(),
    mergedAt: Type.Union([Type.String(), Type.Null()]),
    mergedBy: Type.Union([login, Type.Null()]),
    headSha: Type.String(),
    headRepository: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    maintainerCanModify: Type.Optional(Type.Boolean()),
    requestedReviewers: Type.Optional(Type.Array(login)),
    requestedTeams: Type.Optional(
      Type.Array(Type.Object({ slug: Type.String(), name: Type.String() })),
    ),
    mergeable: Type.Union([Type.Boolean(), Type.Null()]),
    mergeStatus: Type.String(),
    closingIssues: Type.Optional(
      Type.Union([
        Type.Array(
          Type.Object({
            number: Type.Integer(),
            title: Type.String(),
            state: Type.Enum(["open", "closed"]),
            url: Type.String(),
          }),
        ),
        Type.Null(),
      ]),
    ),
    assignmentError: Type.Optional(Type.String()),
  };
  const bodySlice = {
    body: Type.String(),
    offset: Type.Integer(),
    nextOffset: Type.Union([Type.Integer(), Type.Null()]),
    truncated: Type.Boolean(),
    length: Type.Integer(),
    bodyHash: Type.String(),
  };
  const hitBody = {
    body: Type.Optional(Type.String()),
    bodyTruncated: Type.Optional(Type.Boolean()),
  };
  const repository = { repository: Type.String() };
  const resultLimit = { resultLimit: Type.Union([Type.Integer(), Type.Null()]) };
  const threadComment = Type.Object({
    id: Type.String(),
    body: Type.String(),
    author: login,
    url: Type.String(),
    createdAt: Type.String(),
  });
  const thread = Type.Object({
    id: Type.String(),
    isResolved: Type.Boolean(),
    isOutdated: Type.Boolean(),
    path: Type.String(),
    line: Type.Union([Type.Integer(), Type.Null()]),
    startLine: Type.Union([Type.Integer(), Type.Null()]),
    comments: Type.Array(threadComment),
  });
  const comment = Type.Object({
    id: Type.String(),
    body: Type.String(),
    author: login,
    url: Type.String(),
    createdAt: Type.String(),
    updatedAt: Type.String(),
  });
  const deletion = Type.Object({ deleted: Type.Literal(true), commentId: Type.String() });
  const review = Type.Object({
    id: Type.String(),
    state: Type.Enum(["approved", "changes_requested", "commented", "dismissed", "pending"]),
    body: Type.String(),
    author: login,
    revision: Type.String(),
    submittedAt: Type.String(),
    url: Type.String(),
  });
  const release = Type.Object({
    id: Type.String(),
    tag: Type.String(),
    name: Type.String(),
    body: Type.String(),
    draft: Type.Boolean(),
    prerelease: Type.Boolean(),
    author: login,
    createdAt: Type.String(),
    publishedAt: Type.String(),
    url: Type.String(),
  });
  const user = Type.Object({
    id: Type.String(),
    login: Type.String(),
    name: Type.String(),
    email: Type.String(),
    avatarUrl: Type.String(),
    isAdmin: Type.Boolean(),
    bio: Type.String(),
    company: Type.String(),
    location: Type.String(),
    website: Type.String(),
    followers: Type.Integer(),
    following: Type.Integer(),
    createdAt: Type.String(),
    url: Type.String(),
  });

  const page = (item: TSchema, more: TProperties = {}) =>
    Type.Object({
      items: Type.Array(item),
      totalCount: Type.Optional(Type.Number()),
      nextCursor: Type.Optional(Type.String()),
      ...more,
    });
  const searchPage = (item: TSchema, more: TProperties = {}) =>
    page(item, { incomplete: Type.Boolean(), ...more });
  /** A list answered in order with each key's result or error. */
  const eachOf = (item: TSchema, key: Readonly<Record<string, TSchema>>) =>
    Type.Array(
      Type.Union([
        Type.Object({ ...key, result: item }),
        Type.Object({ ...key, error: Type.String() }),
      ]),
    );
  const answer = (result: TSchema) =>
    Type.Object({
      platform: Type.String(),
      result,
      note: Type.Optional(Type.String()),
    });

  const branch = Type.Object({
    name: Type.String(),
    sha: Type.Union([Type.String(), Type.Null()]),
    isDefault: Type.Union([Type.Boolean(), Type.Null()]),
    isProtected: Type.Union([Type.Boolean(), Type.Null()]),
  });
  const anything = answer(Type.Unknown());
  const anyPage = answer(page(Type.Unknown()));
  const anySearch = answer(searchPage(Type.Unknown()));
  const relatedIssues = answer(page(Type.Object({ ...issue, ...repository })));
  const writtenIssue = answer(Type.Object({ ...issue, body: Type.String() }));
  const writtenPullRequest = answer(Type.Object({ ...pullRequest, body: Type.String() }));
  const threads = answer(eachOf(thread, { threadId: Type.String() }));

  return {
    forges_repos_list: anyPage,
    forges_repos_get: anything,
    forges_repos_contents: anything,
    forges_repos_branches: answer(page(branch, { incomplete: Type.Boolean() })),
    forges_repos_branch_requirements: answer(
      Type.Object({
        branch: Type.String(),
        requiredChecks: Type.Array(
          Type.Object({ name: Type.String(), appId: Type.Union([Type.String(), Type.Null()]) }),
        ),
        requiredWorkflows: Type.Array(
          Type.Object({
            repositoryId: Type.String(),
            path: Type.String(),
            ref: Type.Union([Type.String(), Type.Null()]),
            sha: Type.Union([Type.String(), Type.Null()]),
          }),
        ),
        requiredApprovals: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
        unavailable: Type.Array(Type.Enum(["branchProtection", "rulesets"])),
      }),
    ),
    forges_repos_tags: anyPage,
    forges_repos_tree: anyPage,
    forges_repos_labels: anyPage,
    forges_contribution_templates_list: anyPage,
    forges_contribution_templates_get: anything,
    forges_code_search: anySearch,
    forges_ci_runs_list: anyPage,
    forges_ci_jobs_list: anyPage,
    forges_ci_jobs_log: anything,
    forges_ci_jobs_rerun: answer(
      Type.Object({ accepted: Type.Literal(true), jobId: Type.String(), runId: Type.String() }),
    ),
    forges_commits_search: anySearch,
    forges_commits_list: anyPage,
    forges_commits_compare: anyPage,
    forges_commits_get: anything,
    forges_commits_checks: anyPage,
    forges_commits_patch: anything,
    forges_releases_list: anyPage,
    forges_releases_get: anything,
    forges_releases_create: answer(release),
    forges_releases_update: answer(release),
    forges_issues_list: answer(page(Type.Object(issue))),
    forges_issues_search_global: answer(
      searchPage(Type.Object({ ...issue, ...hitBody, ...repository }), resultLimit),
    ),
    forges_issues_search: answer(searchPage(Type.Object({ ...issue, ...hitBody }))),
    forges_issues_get: answer(Type.Object({ ...issue, ...bodySlice })),
    forges_issues_get_many: answer(
      eachOf(Type.Object({ ...issue, ...bodySlice }), { number: issueNumber }),
    ),
    forges_issues_comments: anyPage,
    forges_issues_comments_get: anything,
    forges_issues_reactions: anyPage,
    forges_issues_events: anyPage,
    forges_issues_comments_create: answer(comment),
    forges_issues_comments_update: answer(comment),
    forges_issues_comments_delete: answer(deletion),
    forges_issues_fields: anything,
    forges_issues_create: writtenIssue,
    forges_issues_update: writtenIssue,
    forges_issues_sub_issues: relatedIssues,
    forges_issues_dependencies: relatedIssues,
    forges_issues_dependencies_add: writtenIssue,
    forges_issues_dependencies_remove: writtenIssue,
    forges_issues_transfer: writtenIssue,
    forges_issues_sub_issues_add: writtenIssue,
    forges_issues_sub_issues_remove: writtenIssue,
    forges_pull_requests_list: answer(page(Type.Object(pullRequest))),
    forges_pull_requests_search_global: answer(
      searchPage(Type.Object({ ...pullRequestHit, ...hitBody, ...repository }), resultLimit),
    ),
    forges_pull_requests_search: answer(searchPage(Type.Object({ ...pullRequestHit, ...hitBody }))),
    forges_pull_requests_get: answer(Type.Object({ ...pullRequest, ...bodySlice })),
    forges_pull_requests_get_many: answer(
      eachOf(Type.Object({ ...pullRequest, ...bodySlice }), { number: Type.Integer() }),
    ),
    forges_pull_requests_files: anyPage,
    forges_pull_requests_checks: anyPage,
    forges_pull_requests_reviews: anyPage,
    forges_pull_requests_reviews_get: anything,
    forges_pull_requests_reviews_create: answer(review),
    forges_pull_requests_reviews_dismiss: answer(review),
    forges_pull_requests_comments: anyPage,
    forges_pull_requests_comments_get: anything,
    forges_pull_requests_reactions: anyPage,
    forges_pull_requests_events: anyPage,
    forges_pull_requests_comments_create: answer(comment),
    forges_pull_requests_comments_update: answer(comment),
    forges_pull_requests_comments_delete: answer(deletion),
    forges_pull_requests_create: writtenPullRequest,
    forges_pull_requests_update: writtenPullRequest,
    forges_pull_requests_ready: writtenPullRequest,
    forges_pull_requests_merge: writtenPullRequest,
    forges_users_get: anything,
    forges_users_authenticated: anything,
    forges_auth_reload: answer(user),
    forges_threads_list: answer(page(thread)),
    forges_threads_get: answer(thread),
    forges_threads_get_many: threads,
    forges_threads_reply: answer(threadComment),
    forges_threads_comments_update: answer(threadComment),
    forges_threads_comments_delete: answer(deletion),
    forges_threads_resolve: answer(thread),
    forges_threads_resolve_many: threads,
    forges_threads_unresolve: answer(thread),
    forges_threads_unresolve_many: threads,
    forges_local_inspect: anything,
    forges_local_merge_verify: anything,
  };
}
