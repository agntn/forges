/** Effects describe operations, not permission to execute them. */
export type ToolEffect =
  | "hostedRead"
  | "localRead"
  | "remoteCreate"
  | "remoteUpdate"
  | "remoteState"
  | "remoteDelete"
  | "credentialReload";

/** Every agent tool declares its effect here, including local operations. */
export const toolEffects = {
  forges_repos_list: "hostedRead",
  forges_repos_get: "hostedRead",
  forges_repos_contents: "hostedRead",
  forges_repos_branches: "hostedRead",
  forges_repos_branch_requirements: "hostedRead",
  forges_repos_tags: "hostedRead",
  forges_repos_tree: "hostedRead",
  forges_repos_labels: "hostedRead",
  forges_contribution_templates_list: "hostedRead",
  forges_contribution_templates_get: "hostedRead",
  forges_code_search: "hostedRead",
  forges_ci_runs_list: "hostedRead",
  forges_ci_jobs_list: "hostedRead",
  forges_ci_jobs_log: "hostedRead",
  forges_ci_jobs_rerun: "remoteCreate",
  forges_commits_search: "hostedRead",
  forges_commits_list: "hostedRead",
  forges_commits_compare: "hostedRead",
  forges_commits_get: "hostedRead",
  forges_commits_checks: "hostedRead",
  forges_commits_patch: "hostedRead",
  forges_releases_list: "hostedRead",
  forges_releases_get: "hostedRead",
  forges_releases_create: "remoteCreate",
  forges_releases_update: "remoteUpdate",
  forges_issues_list: "hostedRead",
  forges_issues_search_global: "hostedRead",
  forges_issues_search: "hostedRead",
  forges_issues_get: "hostedRead",
  forges_issues_get_many: "hostedRead",
  forges_issues_comments: "hostedRead",
  forges_issues_comments_get: "hostedRead",
  forges_issues_reactions: "hostedRead",
  forges_issues_events: "hostedRead",
  forges_issues_comments_create: "remoteCreate",
  forges_issues_comments_update: "remoteUpdate",
  forges_issues_comments_delete: "remoteDelete",
  forges_issues_fields: "hostedRead",
  forges_issues_create: "remoteCreate",
  forges_issues_update: "remoteUpdate",
  forges_issues_transfer: "remoteUpdate",
  forges_issues_sub_issues: "hostedRead",
  forges_issues_sub_issues_add: "remoteState",
  forges_issues_sub_issues_remove: "remoteState",
  forges_issues_dependencies: "hostedRead",
  forges_issues_dependencies_add: "remoteState",
  forges_issues_dependencies_remove: "remoteState",
  forges_pull_requests_list: "hostedRead",
  forges_pull_requests_search: "hostedRead",
  forges_pull_requests_search_global: "hostedRead",
  forges_pull_requests_get: "hostedRead",
  forges_pull_requests_get_many: "hostedRead",
  forges_pull_requests_files: "hostedRead",
  forges_pull_requests_checks: "hostedRead",
  forges_pull_requests_reviews: "hostedRead",
  forges_pull_requests_reviews_get: "hostedRead",
  forges_pull_requests_reviews_create: "remoteCreate",
  forges_pull_requests_reviews_dismiss: "remoteUpdate",
  forges_pull_requests_comments: "hostedRead",
  forges_pull_requests_comments_get: "hostedRead",
  forges_pull_requests_reactions: "hostedRead",
  forges_pull_requests_events: "hostedRead",
  forges_pull_requests_comments_create: "remoteCreate",
  forges_pull_requests_comments_update: "remoteUpdate",
  forges_pull_requests_comments_delete: "remoteDelete",
  forges_pull_requests_create: "remoteCreate",
  forges_pull_requests_update: "remoteUpdate",
  forges_pull_requests_ready: "remoteUpdate",
  forges_pull_requests_merge: "remoteUpdate",
  forges_users_get: "hostedRead",
  forges_users_authenticated: "hostedRead",
  forges_auth_reload: "credentialReload",
  forges_threads_list: "hostedRead",
  forges_threads_get: "hostedRead",
  forges_threads_get_many: "hostedRead",
  forges_threads_reply: "remoteCreate",
  forges_threads_comments_update: "remoteUpdate",
  forges_threads_comments_delete: "remoteDelete",
  forges_threads_resolve: "remoteState",
  forges_threads_resolve_many: "remoteState",
  forges_threads_unresolve: "remoteState",
  forges_threads_unresolve_many: "remoteState",
  forges_local_inspect: "localRead",
  forges_local_merge_verify: "localRead",
} as const satisfies Record<string, ToolEffect>;

/** Names shared by the agent adapters. */
export type ForgesToolName = keyof typeof toolEffects;

/** Pi and OMP only: a background watch needs a session that outlives the call. */
export const extensionToolEffects = {
  forges_checks_watch: "hostedRead",
} as const satisfies Record<string, ToolEffect>;

/** Unknown tools must not silently acquire read privileges or read labels. */
export function getToolEffect(name: string): ToolEffect {
  if (isToolName(name)) return toolEffects[name];
  if (Object.hasOwn(extensionToolEffects, name)) {
    return extensionToolEffects[name as keyof typeof extensionToolEffects];
  }
  throw new Error(`Missing tool effect: ${name}`);
}

function isToolName(name: string): name is ForgesToolName {
  return Object.hasOwn(toolEffects, name);
}

/** The (read) and (write) marks of the status lines. */
export function toolApproval(name: string): "read" | "write" {
  const effect = getToolEffect(name);
  return effect === "hostedRead" || effect === "localRead" ? "read" : "write";
}
