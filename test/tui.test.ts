import { describe, expect, it } from "vite-plus/test";

import {
  forgeToolTitle,
  renderToolCall,
  renderToolResult,
  sanitizeTerminalText,
} from "../extensions/shared/tui.ts";

const plain = {};
const escape = String.fromCodePoint(27);
const bell = String.fromCodePoint(7);

describe("Forges tool TUI", () => {
  it("shares category marks with human-facing tool titles", () => {
    expect(forgeToolTitle("forges_repos_list", "List Repositories")).toBe("◆ List Repositories");
    expect(forgeToolTitle("forges_pull_requests_get", "Get Pull Request")).toBe(
      "↗ Get Pull Request",
    );
  });

  it("renders the repository target, call state, and write boundary", () => {
    const read = renderToolCall(
      {
        name: "forges_issues_get",
        label: "◈ Forges Issue",
        args: { platform: "github", owner: "agntn", repo: "forges", number: 42 },
        options: { executionStarted: true, isPartial: true },
      },
      plain,
    );
    const write = renderToolCall(
      {
        name: "forges_pull_requests_create",
        label: "↗ Create Forges Pull Request",
        args: {
          platform: "github",
          owner: "agntn",
          repo: "forges",
          title: "Improve tool UI",
          sourceBranch: "feat/tui",
          targetBranch: "main",
        },
        options: { isPartial: true, spinnerFrame: 1 },
      },
      plain,
    );

    expect(read).toBe("◌ ◈ Forges Issue agntn/forges#42 platform github");
    expect(write).toBe(
      "⠙ ↗ Create Forges Pull Request Improve tool UI (write) agntn/forges · feat/tui → main · platform github",
    );
  });

  it("shows which job will rerun and which run to check afterwards", () => {
    const name = "forges_ci_jobs_rerun";
    const args = { repo: "org/demo", jobId: "81" };
    const call = renderToolCall({ name, label: "Rerun", args, options: {} }, plain);
    expect(call).toContain("org/demo (write) jobId 81");
    const result = renderToolResult(
      {
        name,
        result: {
          content: [],
          details: { platform: "github", result: { accepted: true, jobId: "81", runId: "17" } },
        },
        isError: false,
        options: {},
      },
      plain,
    );
    expect(result).toContain("rerun accepted");
    expect(result).toContain("run 17");
  });

  it("renders a repository the caller wrote as one owner/name slug", () => {
    const read = renderToolCall(
      {
        name: "forges_issues_get",
        label: "◈ Forges Issue",
        args: { repo: "agntn/forges", number: 42 },
        options: { executionStarted: true, isPartial: true },
      },
      plain,
    );

    expect(read).toBe("◌ ◈ Forges Issue agntn/forges#42");
  });

  it("names every item of a list call and counts the failed ones", () => {
    const call = renderToolCall(
      {
        name: "forges_threads_resolve_many",
        label: "◌ Resolve Review Threads",
        args: { repo: "agntn/forges", number: 398, threadIds: ["PRRT_a", "PRRT_b"] },
        options: { executionStarted: true, isPartial: true },
      },
      plain,
    );
    const issues = renderToolCall(
      {
        name: "forges_issues_get_many",
        label: "◈ Get Issues",
        args: { repo: "agntn/forges", numbers: [390, 391] },
        options: { executionStarted: true, isPartial: true },
      },
      plain,
    );
    const details = {
      platform: "github",
      result: [
        { threadId: "PRRT_a", result: { id: "PRRT_a", isResolved: true } },
        { threadId: "PRRT_b", error: "Thread not found" },
      ],
    };
    const result = { content: [{ type: "text", text: JSON.stringify(details) }], details };

    expect(call).toBe("◌ ◌ Resolve Review Threads PRRT_a, PRRT_b (write) agntn/forges#398");
    expect(issues).toBe("◌ ◈ Get Issues agntn/forges#390, #391");
    expect(
      renderToolResult(
        { name: "forges_threads_resolve_many", result, isError: false, options: {} },
        plain,
      ),
    ).toBe("✓ (write) 2 items, 1 failed");
  });

  it("summarizes a page instead of dumping JSON while collapsed", () => {
    const result = {
      content: [{ type: "text", text: JSON.stringify({ items: [{ id: 1 }, { id: 2 }] }) }],
      details: {
        platform: "github",
        result: { items: [{ id: 1 }, { id: 2 }], nextCursor: "eyJrIjoiaXNzdWVzLmxpc3QiLCJwIjoyfQ" },
      },
    };

    expect(
      renderToolResult({ name: "forges_issues_list", result, isError: false, options: {} }, plain),
    ).toBe("✓ (read) 2 items · more pages");
  });

  it("keeps the complete sanitized JSON available on expansion", () => {
    const result = {
      content: [
        {
          type: "text",
          text: `{"title":"${escape}]0;evil${bell}kept"}\n{"state":"open"}`,
        },
      ],
      details: { platform: "github", result: { number: 42, state: "open" } },
    };
    const expanded = renderToolResult(
      { name: "forges_issues_get", result, isError: false, options: { expanded: true } },
      plain,
    );

    expect(expanded).toBe('✓ (read) #42 · open\n  {"title":"kept"}\n  {"state":"open"}');
    expect(expanded).not.toContain(escape);
  });

  it("re-indents a compact payload so the expanded row stays readable", () => {
    const details = {
      platform: "github",
      result: { items: [{ path: "src/tool-operations.ts", additions: 1 }], hasNextPage: false },
    };
    const result = {
      content: [{ type: "text", text: JSON.stringify(details) }],
      details,
    };
    const expanded = renderToolResult(
      { name: "forges_pull_requests_files", result, isError: false, options: { expanded: true } },
      plain,
    );
    const lines = expanded.split("\n");

    expect(lines.length).toBeGreaterThan(5);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(60);
    expect(lines[1]).toBe("  {");
    expect(JSON.parse(lines.slice(1).join("\n"))).toEqual(details);
  });

  it("counts the entries of a directory listing", () => {
    const details = {
      platform: "github",
      result: {
        type: "directory",
        path: "src",
        sha: "abc",
        entries: [{}, {}],
        entriesComplete: true,
      },
    };
    const result = { content: [{ type: "text", text: JSON.stringify(details) }], details };

    expect(
      renderToolResult(
        { name: "forges_repos_contents", result, isError: false, options: {} },
        plain,
      ),
    ).toBe("✓ (read) src · 2 entries");
  });

  it("prints a payload that is not a JSON object exactly as it arrived", () => {
    for (const text of ["not json at all", '"just a string"', "42"]) {
      const result = { content: [{ type: "text", text }], details: {} };
      const expanded = renderToolResult(
        { name: "forges_repos_get", result, isError: false, options: { expanded: true } },
        plain,
      );

      expect(expanded.split("\n")[1]).toBe(`  ${text}`);
    }
  });

  it("reads failures separately from each harness result shape", () => {
    const result = {
      content: [{ type: "text", text: "Repository not found\nCheck the owner and name" }],
    };

    expect(
      renderToolResult({ name: "forges_repos_get", result, isError: true, options: {} }, plain),
    ).toBe("✗ Repository not found (failed)\n  Check the owner and name");
    expect(
      renderToolResult(
        {
          name: "forges_repos_get",
          result: { ...result, isError: true },
          isError: false,
          options: {},
        },
        plain,
      ),
    ).toBe("✗ Repository not found (failed)\n  Check the owner and name");
  });

  it("keeps a long failure line that the header had to shorten", () => {
    const reason = `Failure: ${"x".repeat(120)}`;
    const rendered = renderToolResult(
      {
        name: "forges_repos_get",
        result: { content: [{ type: "text", text: reason }] },
        isError: true,
        options: {},
      },
      plain,
    );

    expect(rendered.split("\n")).toEqual([`✗ ${reason.slice(0, 71)}… (failed)`, `  ${reason}`]);
  });

  it("sanitizes malformed and terminal-active fields", () => {
    const malformed = String.fromCodePoint(0xd800);
    expect(sanitizeTerminalText(`${escape}[31mred${escape}]0;title${bell}${malformed}text`)).toBe(
      "red text",
    );
    for (const codePoint of [0x9b, 0x2028, 0x202e]) {
      expect(sanitizeTerminalText(`a${String.fromCodePoint(codePoint)}b`)).toBe("a b");
    }
    expect(
      renderToolCall(
        {
          name: "forges_repos_get",
          label: "◆ Forges Repository",
          args: { owner: `${escape}]0;evil${bell}agntn`, repo: "forges" },
          options: {},
        },
        plain,
      ),
    ).toBe("· ◆ Forges Repository agntn/forges");
  });
});
