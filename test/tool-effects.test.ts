import { describe, expect, it } from "vite-plus/test";
import { getToolEffect, toolApproval, toolEffects } from "../extensions/shared/tool-effects.ts";
import { renderToolCall, renderToolResult } from "../extensions/shared/tui.ts";

const writes = [
  "forges_ci_jobs_rerun",
  "forges_releases_create",
  "forges_releases_update",
  "forges_issues_create",
  "forges_issues_update",
  "forges_issues_transfer",
  "forges_issues_sub_issues_add",
  "forges_issues_sub_issues_remove",
  "forges_issues_dependencies_add",
  "forges_issues_dependencies_remove",
  "forges_issues_comments_create",
  "forges_issues_comments_update",
  "forges_issues_comments_delete",
  "forges_pull_requests_comments_create",
  "forges_pull_requests_comments_update",
  "forges_pull_requests_comments_delete",
  "forges_pull_requests_create",
  "forges_pull_requests_update",
  "forges_pull_requests_ready",
  "forges_pull_requests_merge",
  "forges_pull_requests_reviews_create",
  "forges_pull_requests_reviews_dismiss",
  "forges_auth_reload",
  "forges_threads_reply",
  "forges_threads_comments_update",
  "forges_threads_comments_delete",
  "forges_threads_resolve",
  "forges_threads_resolve_many",
  "forges_threads_unresolve",
  "forges_threads_unresolve_many",
];

describe("tool effects", () => {
  it("preserves the distinct operation effects", () => {
    expect(getToolEffect("forges_repos_get")).toBe("hostedRead");
    expect(getToolEffect("forges_local_inspect")).toBe("localRead");
    expect(getToolEffect("forges_local_merge_verify")).toBe("localRead");
    expect(getToolEffect("forges_releases_create")).toBe("remoteCreate");
    expect(getToolEffect("forges_releases_update")).toBe("remoteUpdate");
    expect(getToolEffect("forges_issues_update")).toBe("remoteUpdate");
    expect(getToolEffect("forges_issues_transfer")).toBe("remoteUpdate");
    expect(getToolEffect("forges_pull_requests_update")).toBe("remoteUpdate");
    expect(getToolEffect("forges_pull_requests_merge")).toBe("remoteUpdate");
    expect(getToolEffect("forges_pull_requests_reviews_create")).toBe("remoteCreate");
    expect(getToolEffect("forges_pull_requests_reviews_dismiss")).toBe("remoteUpdate");
    expect(getToolEffect("forges_threads_resolve")).toBe("remoteState");
    expect(getToolEffect("forges_issues_sub_issues")).toBe("hostedRead");
    expect(getToolEffect("forges_issues_dependencies")).toBe("hostedRead");
    expect(getToolEffect("forges_issues_dependencies_add")).toBe("remoteState");
    expect(getToolEffect("forges_issues_dependencies_remove")).toBe("remoteState");
    expect(getToolEffect("forges_issues_events")).toBe("hostedRead");
    expect(getToolEffect("forges_pull_requests_events")).toBe("hostedRead");
    expect(getToolEffect("forges_issues_sub_issues_add")).toBe("remoteState");
    expect(getToolEffect("forges_auth_reload")).toBe("credentialReload");
    expect(getToolEffect("forges_issues_comments_update")).toBe("remoteUpdate");
    expect(getToolEffect("forges_threads_comments_delete")).toBe("remoteDelete");
    expect(getToolEffect("forges_checks_watch")).toBe("hostedRead");
    expect(
      renderToolCall({ name: "forges_checks_watch", label: "watch", args: {}, options: {} }, {}),
    ).not.toContain("(write)");
  });

  it.each(["forges_future_tool", "toString", "__proto__"])(
    "rejects unclassified tool %s instead of assuming a read",
    (name) => {
      expect(() => getToolEffect(name)).toThrow("Missing tool effect");
      expect(() => toolApproval(name)).toThrow("Missing tool effect");
      expect(() => renderToolCall({ name, label: name, args: {}, options: {} }, {})).toThrow(
        "Missing tool effect",
      );
    },
  );

  it("shows which issue blocks which before a write", () => {
    const args = { repo: "org/app", number: 4, blockerRepo: "team/lib", blocker: 9 };
    const call = renderToolCall(
      { name: "forges_issues_dependencies_add", label: "Add Issue Blocker", args, options: {} },
      {},
    );
    expect(call).toContain("org/app#4");
    expect(call).toContain("blocked by team/lib#9");
  });

  it("renders every registered effect consistently without executing tools", () => {
    for (const name of Object.keys(toolEffects)) {
      const write = writes.includes(name);
      expect(toolApproval(name)).toBe(write ? "write" : "read");
      expect(
        renderToolCall({ name, label: name, args: {}, options: {} }, {}).includes("(write)"),
      ).toBe(write);
      expect(
        renderToolResult({ name, result: { content: [] }, isError: false, options: {} }, {}),
      ).toContain(write ? "(write)" : "(read)");
    }
  });
});
