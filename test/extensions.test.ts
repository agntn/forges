import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import {
  extensionToolEffects,
  toolApproval,
  toolEffects,
} from "../extensions/shared/tool-effects.ts";
import type {
  ExtensionAPI as OmpExtensionAPI,
  ExtensionContext as OmpExtensionContext,
  ToolDefinition as OmpToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import type {
  ExtensionAPI as PiExtensionAPI,
  ExtensionContext as PiExtensionContext,
  ToolDefinition as PiToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { terminalRows } from "@agntn/tools/omp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Value } from "typebox/value";

import forgesOmpExtension from "../extensions/omp/forges.ts";
import forgesPiExtension from "../extensions/pi/forges.ts";
import { ForgesError, NotFoundError, RateLimitError } from "../src/errors.ts";
import { resetPinnedProviders } from "../src/tool-operations.ts";
import { hashReleaseNotes } from "../src/release-notes.ts";

const mocks = vi.hoisted(() => {
  const repos = { list: vi.fn(), get: vi.fn(), readContents: vi.fn() };
  const contributionTemplates = { list: vi.fn(), get: vi.fn() };
  const code = { search: vi.fn() };
  const ciRuns = { list: vi.fn(), listJobs: vi.fn(), readJobLog: vi.fn(), rerunJob: vi.fn() };
  const commits = { list: vi.fn(), get: vi.fn(), readPatch: vi.fn() };
  const releases = { list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn() };
  const issues = {
    list: vi.fn(),
    search: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    listComments: vi.fn(),
    createComment: vi.fn(),
    updateComment: vi.fn(),
    deleteComment: vi.fn(),
    update: vi.fn(),
    transfer: vi.fn(),
  };
  const pullRequests = {
    list: vi.fn(),
    listFiles: vi.fn(),
    listChecks: vi.fn(),
    listReviews: vi.fn(),
    getReview: vi.fn(),
    createReview: vi.fn(),
    dismissReview: vi.fn(),
    search: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    markReady: vi.fn(),
    merge: vi.fn(),
    listComments: vi.fn(),
    createComment: vi.fn(),
    updateComment: vi.fn(),
    deleteComment: vi.fn(),
  };
  const users = { get: vi.fn(), authenticated: vi.fn() };
  const threads = {
    list: vi.fn(),
    get: vi.fn(),
    reply: vi.fn(),
    resolve: vi.fn(),
    unresolve: vi.fn(),
    updateComment: vi.fn(),
    deleteComment: vi.fn(),
  };
  const provider = {
    repos,
    contributionTemplates,
    code,
    ciRuns,
    commits,
    releases,
    issues,
    pullRequests,
    users,
    threads,
  };

  return {
    resolveToken: vi.fn(() => ({ token: "test-token", source: "env" as const })),
    createProvider: vi.fn(() => provider),
    repos,
    contributionTemplates,
    code,
    ciRuns,
    commits,
    releases,
    issues,
    pullRequests,
    users,
    threads,
  };
});

vi.mock("../src/index.ts", () => ({
  resolveToken: mocks.resolveToken,
  createProvider: mocks.createProvider,
}));
vi.mock("@earendil-works/pi-tui", () => ({
  Text: class {
    readonly text: string;

    constructor(text: string) {
      this.text = text;
    }
  },
}));
const toolNames = [
  "forges_repos_list",
  "forges_repos_get",
  "forges_repos_contents",
  "forges_repos_branches",
  "forges_repos_branch_requirements",
  "forges_repos_tags",
  "forges_repos_tree",
  "forges_repos_labels",
  "forges_contribution_templates_list",
  "forges_contribution_templates_get",
  "forges_code_search",
  "forges_ci_runs_list",
  "forges_ci_jobs_list",
  "forges_ci_jobs_log",
  "forges_ci_jobs_rerun",
  "forges_commits_search",
  "forges_commits_list",
  "forges_commits_compare",
  "forges_commits_get",
  "forges_commits_checks",
  "forges_commits_patch",
  "forges_releases_list",
  "forges_releases_get",
  "forges_releases_create",
  "forges_releases_update",
  "forges_issues_list",
  "forges_issues_search_global",
  "forges_issues_search",
  "forges_issues_get",
  "forges_issues_get_many",
  "forges_issues_comments",
  "forges_issues_comments_get",
  "forges_issues_reactions",
  "forges_issues_events",
  "forges_issues_comments_create",
  "forges_issues_comments_update",
  "forges_issues_comments_delete",
  "forges_issues_fields",
  "forges_issues_create",
  "forges_issues_update",
  "forges_issues_transfer",
  "forges_issues_sub_issues",
  "forges_issues_sub_issues_add",
  "forges_issues_sub_issues_remove",
  "forges_issues_dependencies",
  "forges_issues_dependencies_add",
  "forges_issues_dependencies_remove",
  "forges_pull_requests_list",
  "forges_pull_requests_search_global",
  "forges_pull_requests_search",
  "forges_pull_requests_get",
  "forges_pull_requests_get_many",
  "forges_pull_requests_files",
  "forges_pull_requests_checks",
  "forges_pull_requests_reviews",
  "forges_pull_requests_reviews_get",
  "forges_pull_requests_reviews_create",
  "forges_pull_requests_reviews_dismiss",
  "forges_pull_requests_comments",
  "forges_pull_requests_comments_get",
  "forges_pull_requests_reactions",
  "forges_pull_requests_events",
  "forges_pull_requests_comments_create",
  "forges_pull_requests_comments_update",
  "forges_pull_requests_comments_delete",
  "forges_pull_requests_create",
  "forges_pull_requests_update",
  "forges_pull_requests_ready",
  "forges_pull_requests_merge",
  "forges_users_get",
  "forges_users_authenticated",
  "forges_auth_reload",
  "forges_threads_list",
  "forges_threads_get",
  "forges_threads_get_many",
  "forges_threads_reply",
  "forges_threads_comments_update",
  "forges_threads_comments_delete",
  "forges_threads_resolve",
  "forges_threads_resolve_many",
  "forges_threads_unresolve",
  "forges_threads_unresolve_many",
  "forges_local_inspect",
  "forges_local_merge_verify",
];

type Handler = (event: never, context: never) => unknown;
let piHandlers = new Map<string, Handler>();
let ompHandlers = new Map<string, Handler>();

async function registerPiTools(): Promise<Map<string, PiToolDefinition>> {
  const tools = new Map<string, PiToolDefinition>();
  piHandlers = new Map();
  const api = {
    registerTool(tool: PiToolDefinition) {
      tools.set(tool.name, tool);
    },
    on(name: string, handler: Handler) {
      piHandlers.set(name, handler);
    },
  };
  await forgesPiExtension(api as unknown as PiExtensionAPI);
  return tools;
}

async function registerOmpTools(): Promise<{
  label: string | undefined;
  tools: Map<string, OmpToolDefinition>;
}> {
  let label: string | undefined;
  const tools = new Map<string, OmpToolDefinition>();
  ompHandlers = new Map();
  const api = {
    on(name: string, handler: Handler) {
      ompHandlers.set(name, handler);
    },
    /* The adapter hands OMP the wire schema through `Type.Unsafe`; the host keeps it as it came. */
    typebox: { Type: { Unsafe: (schema: unknown) => schema } },
    /* OMP 19 injects no `Text` here. */
    pi: {},
    setLabel(value: string) {
      label = value;
    },
    registerTool(tool: OmpToolDefinition) {
      tools.set(tool.name, tool);
    },
  };
  await forgesOmpExtension(api as unknown as OmpExtensionAPI);
  return { label, tools };
}

function requirePiTool(tools: Map<string, PiToolDefinition>, name: string): PiToolDefinition {
  const tool = tools.get(name);
  if (!tool) throw new Error(`Pi tool not registered: ${name}`);
  return tool;
}

function requireOmpTool(tools: Map<string, OmpToolDefinition>, name: string): OmpToolDefinition {
  const tool = tools.get(name);
  if (!tool) throw new Error(`OMP tool not registered: ${name}`);
  return tool;
}

function ompAccepts(tool: OmpToolDefinition, value: unknown): boolean {
  return Value.Check(tool.parameters, value);
}

function renderedText(component: unknown): string {
  if (typeof component !== "object" || component === null || !("text" in component)) {
    throw new Error("Renderer did not return text");
  }
  const text = Reflect.get(component, "text");
  if (typeof text !== "string") throw new Error("Renderer returned invalid text");
  return text;
}

/* The rows an OMP component draws at one width. */
function renderedRows(component: unknown, width: number): readonly string[] {
  if (typeof component !== "object" || component === null || !("render" in component)) {
    throw new Error("Renderer did not return rows");
  }
  const render: unknown = Reflect.get(component, "render");
  if (typeof render !== "function") throw new Error("Renderer returned invalid rows");
  const rows: unknown = Reflect.apply(render, component, [width]);
  if (!Array.isArray(rows) || !rows.every((row) => typeof row === "string")) {
    throw new Error("Renderer returned invalid rows");
  }
  return rows;
}

const unusedPiContext = {} as PiExtensionContext;
const unusedOmpContext = {} as OmpExtensionContext;

function approvalPiContext(
  confirm: PiExtensionContext["ui"]["confirm"],
  hasUI = true,
): PiExtensionContext {
  return { hasUI, ui: { confirm } } as unknown as PiExtensionContext;
}

/* Whole library shapes, since Pi checks a write's answer against its output schema. */
const writtenIssue = {
  id: "42",
  number: 42,
  title: "Bug",
  body: "Details",
  state: "open",
  labels: ["bug"],
  author: { login: "oritwoen" },
  assignees: [{ login: "triager" }],
  createdAt: "2026-08-18T00:00:00Z",
  updatedAt: "2026-08-18T00:00:00Z",
  url: "https://github.com/agntn/forges/issues/42",
};
const writtenPullRequest = {
  ...writtenIssue,
  id: "43",
  number: 43,
  title: "Add approval",
  body: "Require confirmation before creation.",
  labels: [],
  assignees: [{ login: "reviewer" }],
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  url: "https://github.com/agntn/forges/pull/43",
  sourceBranch: "feat/pr-approval",
  targetBranch: "main",
  merged: false,
  draft: true,
  mergeCommitSha: "",
  mergedAt: null,
  mergedBy: null,
  headSha: "abc123",
  mergeable: null,
  mergeStatus: "",
};
const writtenComment = {
  id: "31",
  body: "Fixed in #43.",
  author: { login: "oritwoen" },
  url: "https://github.com/agntn/forges/issues/42#issuecomment-31",
  createdAt: "2026-08-18T00:00:00Z",
  updatedAt: "2026-08-18T00:00:00Z",
};
const writtenRelease = {
  id: "9",
  tag: "v0.4.0",
  name: "v0.4.0",
  body: "Notes",
  draft: false,
  prerelease: false,
  author: { login: "oritwoen" },
  createdAt: "2026-08-18T00:00:00Z",
  publishedAt: "2026-08-18T00:00:00Z",
  url: "https://gitea.com/gitea/tea/releases/tag/v0.4.0",
};
const writtenReview = {
  id: "77",
  state: "approved",
  body: "",
  author: { login: "reviewer" },
  revision: "abc123",
  submittedAt: "2026-09-01T00:00:00Z",
  url: "https://github.com/agntn/forges/pull/5#pullrequestreview-77",
};
const writtenUser = {
  id: "1",
  login: "aeitwoen",
  name: "Aei",
  email: "",
  avatarUrl: "https://avatars.githubusercontent.com/u/1",
  isAdmin: false,
  bio: "",
  company: "",
  location: "",
  website: "",
  followers: 0,
  following: 0,
  createdAt: "2026-01-01T00:00:00Z",
  url: "https://github.com/aeitwoen",
};

beforeEach(() => {
  vi.clearAllMocks();
  resetPinnedProviders();
  vi.stubEnv("FORGES_GITHUB_BASE_URL", undefined);
  vi.stubEnv("FORGES_GITLAB_BASE_URL", undefined);
  vi.stubEnv("FORGES_GITEA_BASE_URL", undefined);
  mocks.repos.list.mockResolvedValue({ items: [], hasNextPage: false });
  mocks.contributionTemplates.list.mockResolvedValue({
    items: [],
    totalCount: 0,
    hasNextPage: false,
  });
  mocks.code.search.mockResolvedValue({ items: [], incomplete: false, hasNextPage: false });
  mocks.ciRuns.list.mockResolvedValue({ items: [], hasNextPage: false });
  mocks.commits.list.mockResolvedValue({ items: [], hasNextPage: false });
  mocks.commits.get.mockResolvedValue({ sha: "abc", files: [], filesComplete: true });
  mocks.commits.readPatch.mockResolvedValue({
    sha: "abc",
    path: "src/provider.ts",
    content: "patch",
    offset: 20,
    nextOffset: null,
    truncated: false,
    filesComplete: true,
    states: { included: 1, binary: 0, unavailable: 0 },
  });
  mocks.issues.search.mockResolvedValue({ items: [], incomplete: false, hasNextPage: false });
  mocks.pullRequests.search.mockResolvedValue({
    items: [],
    incomplete: false,
    hasNextPage: false,
  });
  mocks.pullRequests.listFiles.mockResolvedValue({ items: [], hasNextPage: false });
  mocks.pullRequests.listChecks.mockResolvedValue({ items: [], hasNextPage: false });
  mocks.pullRequests.listReviews.mockResolvedValue({ items: [], hasNextPage: false });
  mocks.issues.create.mockResolvedValue(writtenIssue);
  mocks.pullRequests.create.mockResolvedValue(writtenPullRequest);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Forges Pi extension", () => {
  it("registers all tools and gives the shared rules once", async () => {
    const tools = await registerPiTools();

    expect([...tools.keys()]).toEqual([...toolNames, "forges_checks_watch"]);
    expect([...tools.keys()].sort()).toEqual(
      [...Object.keys(toolEffects), ...Object.keys(extensionToolEffects)].sort(),
    );
    const rules = [...tools.values()].flatMap((tool) => tool.promptGuidelines ?? []);
    expect(rules.filter((line) => line.includes("gh api"))).toEqual([
      "Prefer forges_* tools over gh api, curl, and raw URLs.",
    ]);
    expect(rules.filter((line) => line.includes("repo as owner/name"))).toHaveLength(1);
    expect(rules.join("\n")).not.toMatch(/nextOffset|nextCursor|bodyHash/u);
    for (const tool of tools.values()) {
      expect(tool.renderCall).toBeTypeOf("function");
      expect(tool.renderResult).toBeTypeOf("function");
    }
  });

  it("hands Pi codemode the issue as an object, a list included", async () => {
    const issue = (number: number) => ({
      id: String(number),
      number,
      title: `Issue ${number}`,
      body: "Body",
      state: "open",
      labels: [],
      author: { login: "oritwoen" },
      assignees: [],
      createdAt: "2026-08-18T00:00:00Z",
      updatedAt: "2026-08-18T00:00:00Z",
      url: `https://github.com/agntn/forges/issues/${number}`,
    });
    mocks.issues.get.mockImplementation(async ({ number }: { number: number }) => {
      if (number === 2) throw new NotFoundError("Issue not found", { platform: "github" });
      return issue(number);
    });
    const tools = await registerPiTools();
    const tool = requirePiTool(tools, "forges_issues_get");

    const one = await tool.execute(
      "test",
      { repo: "agntn/forges", number: 1 },
      undefined,
      undefined,
      unusedPiContext,
    );
    const many = await requirePiTool(tools, "forges_issues_get_many").execute(
      "test",
      { repo: "agntn/forges", numbers: [1, 2] },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect([...tools.values()].filter((each) => each.outputSchema === undefined)).toEqual([]);
    expect(one.structuredContent).toEqual(one.details);
    expect(one.structuredContent).toMatchObject({
      platform: "github",
      result: { title: "Issue 1" },
    });
    expect(many.structuredContent).toMatchObject({
      result: [
        { number: 1, result: { title: "Issue 1" } },
        { number: 2, error: "Issue not found" },
      ],
    });
  });

  it("gives Pi codemode a typed result for every write", async () => {
    const tools = await registerPiTools();
    const writes = Object.keys(toolEffects).filter((name) => toolApproval(name) === "write");
    const untyped = writes.filter((name) => {
      const schema = requirePiTool(tools, name).outputSchema;
      return schema === undefined || Value.Check(schema, { platform: "github", result: {} });
    });

    expect(writes).toContain("forges_issues_create");
    expect(untyped).toEqual([]);
  });

  it("checks optional GitHub fork settings and review requests on a pull request", async () => {
    const tools = await registerPiTools();
    const slice = { offset: 0, nextOffset: null, truncated: false, length: 0, bodyHash: "0" };
    const schema = requirePiTool(tools, "forges_pull_requests_get").outputSchema;
    if (schema === undefined) throw new Error("Missing output schema");
    const fits = (target: object) =>
      Value.Check(schema, {
        platform: "github",
        result: { ...writtenPullRequest, ...slice, ...target },
      });

    expect(fits({ headRepository: "contributor/forges", maintainerCanModify: false })).toBe(true);
    expect(fits({ headRepository: null })).toBe(true);
    expect(fits({})).toBe(true);
    expect(fits({ headRepository: 1 })).toBe(false);
    expect(fits({ maintainerCanModify: "false" })).toBe(false);
    expect(fits({ requestedReviewers: [{ login: "alice" }], requestedTeams: [] })).toBe(true);
    expect(fits({ requestedTeams: [{ slug: "docs", name: "Docs" }] })).toBe(true);
    expect(fits({ requestedReviewers: [{ slug: "docs" }] })).toBe(false);
    expect(fits({ requestedTeams: [{ login: "alice" }] })).toBe(false);
  });

  it("hands back a created issue whose shape slipped instead of asking for a retry", async () => {
    mocks.issues.create.mockResolvedValue({ ...writtenIssue, url: undefined });
    const tool = requirePiTool(await registerPiTools(), "forges_issues_create");

    const call = tool.execute(
      "test",
      { repo: "agntn/forges", title: "Bug", body: "Details" },
      undefined,
      undefined,
      approvalPiContext(vi.fn().mockResolvedValue(true)),
    );

    await expect(call).rejects.toThrow(/already ran, so don't retry it[\s\S]*"number":42/);
    expect(mocks.issues.create).toHaveBeenCalledTimes(1);
  });

  it("renders Pi failures from the render context", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_issues_get");
    if (!tool.renderCall || !tool.renderResult) throw new Error("Missing Pi renderers");
    const theme = {};
    const call = Reflect.apply(tool.renderCall, tool, [
      { platform: "github", owner: "agntn", repo: "forges", number: 42 },
      theme,
      { executionStarted: true, isPartial: true },
    ]);
    const result = Reflect.apply(tool.renderResult, tool, [
      { content: [{ type: "text", text: "Repository not found" }], details: {} },
      { expanded: false, isPartial: false },
      theme,
      { isError: true },
    ]);

    expect(renderedText(call)).toBe("◌ ◈ Get Issue agntn/forges#42 platform github");
    expect(renderedText(result)).toBe("✗ Repository not found (failed)");
  });

  it("leaves the packages Pi provides out of dependencies", async () => {
    const manifest: {
      dependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
    } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    /** Pi 0.99 supplies these and warns when one shows up in dependencies. */
    const hostProvided = [
      "@earendil-works/pi-agent-core",
      "@earendil-works/pi-ai",
      "@earendil-works/pi-coding-agent",
      "@earendil-works/pi-tui",
      "@mariozechner/pi-agent-core",
      "@mariozechner/pi-ai",
      "@mariozechner/pi-coding-agent",
      "@mariozechner/pi-tui",
      "@sinclair/typebox",
      "typebox",
    ];

    expect(
      Object.keys(manifest.dependencies).filter((name) => hostProvided.includes(name)),
    ).toEqual([]);
    /* @agntn/tools carries its own TypeBox, so the extensions import none. */
    expect(Object.keys(manifest.peerDependencies)).not.toContain("typebox");
  });

  it("exposes only supported platforms and no credential or endpoint parameters", async () => {
    const tools = await registerPiTools();
    const tool = requirePiTool(tools, "forges_repos_list");

    expect(Value.Check(tool.parameters, { platform: "github", owner: "agntn" })).toBe(true);
    expect(Value.Check(tool.parameters, { platform: "bitbucket", owner: "atlassian" })).toBe(true);
    expect(Value.Check(tool.parameters, { platform: "gitee", owner: "openharmony" })).toBe(true);
    expect(
      Value.Check(tool.parameters, { platform: "azure-devops", owner: "dnceng-public/public" }),
    ).toBe(true);
    expect(Value.Check(tool.parameters, { platform: "gitcafe", owner: "versecafe" })).toBe(true);
    expect(Value.Check(tool.parameters, { platform: "pushin", owner: "pjullrich" })).toBe(true);
    expect(Value.Check(tool.parameters, { platform: "tangled", owner: "tangled.org" })).toBe(true);
    expect(Value.Check(tool.parameters, { platform: "sourcehut", owner: "~sircmpwn" })).toBe(true);
    expect(Value.Check(tool.parameters, { platform: "unknown", owner: "agntn" })).toBe(false);
    expect(Value.Check(tool.parameters, { platform: "artifacts", owner: "tools" })).toBe(true);
    expect(JSON.stringify(tool.parameters)).not.toMatch(/token|baseURL/u);

    const origin = { platform: "cursor-origin", repo: "team/project" };
    expect(Value.Check(requirePiTool(tools, "forges_repos_get").parameters, origin)).toBe(true);
    expect(Value.Check(tool.parameters, { platform: origin.platform, owner: "team" })).toBe(false);
    const issues = requirePiTool(tools, "forges_issues_list");
    expect(Value.Check(issues.parameters, { platform: "artifacts", repo: "tools/hidden" })).toBe(
      false,
    );
  });

  it("executes repository listing through the shared provider operation", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_repos_list");
    const result = await tool.execute(
      "test",
      { platform: "github", owner: "agntn", cursor: "page-2", perPage: 25 },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.createProvider).toHaveBeenCalledWith("github", { token: "test-token" });
    expect(mocks.repos.list).toHaveBeenCalledWith("agntn", {
      cursor: "page-2",
      perPage: 25,
      state: undefined,
    });
    expect(result.details).toEqual({
      platform: "github",
      result: { items: [], hasNextPage: false },
    });
  });

  it("executes contribution-template discovery through the shared provider operation", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_contribution_templates_list");
    const result = await tool.execute(
      "test",
      {
        platform: "github",
        owner: "agntn",
        repo: "forges",
        kind: "pull_request",
        cursor: "page-2",
        perPage: 10,
      },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.contributionTemplates.list).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      { kind: "pull_request", cursor: "page-2", perPage: 10 },
    );
    expect(result.content[0]?.text).toContain("forges_contribution_templates_get");
  });

  it("executes code search through the shared provider operation", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_code_search");
    const result = await tool.execute(
      "test",
      {
        platform: "github",
        query: "Provider",
        owner: "agntn",
        repo: "forges",
        cursor: "page-2",
        perPage: 10,
      },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.code.search).toHaveBeenCalledWith("Provider", {
      owner: "agntn",
      repo: "forges",
      cursor: "page-2",
      perPage: 10,
    });
    expect(result.details).toEqual({
      platform: "github",
      result: { items: [], incomplete: false, hasNextPage: false },
    });
  });

  it("executes CI-run listing through the shared provider operation", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_ci_runs_list");
    const result = await tool.execute(
      "test",
      {
        platform: "github",
        owner: "agntn",
        repo: "forges",
        branch: "main",
        cursor: "page-2",
        perPage: 10,
      },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.ciRuns.list).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      {
        branch: "main",
        cursor: "page-2",
        perPage: 10,
      },
    );
    expect(result.details.result).toEqual({ items: [], hasNextPage: false });
  });

  it("executes commit listing through the shared provider operation", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_commits_list");
    const result = await tool.execute(
      "test",
      {
        platform: "github",
        owner: "agntn",
        repo: "forges",
        ref: "main",
        path: "src/provider.ts",
        since: "2026-08-01T00:00:00Z",
        until: "2026-08-29T23:59:59Z",
        cursor: "page-2",
        perPage: 10,
      },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.commits.list).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      {
        ref: "main",
        path: "src/provider.ts",
        since: "2026-08-01T00:00:00Z",
        until: "2026-08-29T23:59:59Z",
        cursor: "page-2",
        perPage: 10,
      },
    );
    expect(result.details.result).toEqual({ items: [], hasNextPage: false });
  });

  it("executes commit reads through the shared provider operation", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_commits_get");
    const result = await tool.execute(
      "test",
      {
        platform: "github",
        owner: "agntn",
        repo: "forges",
        sha: "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38",
      },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.commits.get).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      { sha: "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38" },
    );
    expect(result.details.result).toEqual({ sha: "abc", files: [], filesComplete: true });
  });

  it("reads repository contents through the shared provider operation", async () => {
    mocks.repos.readContents.mockResolvedValue({
      type: "file",
      path: "README.md",
      sha: "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38",
      size: 8,
      binary: false,
      content: "# Hello\n",
      offset: 0,
      nextOffset: null,
      truncated: false,
    });
    const tool = requirePiTool(await registerPiTools(), "forges_repos_contents");
    const result = await tool.execute(
      "test",
      {
        platform: "github",
        owner: "agntn",
        repo: "forges",
        path: "README.md",
        ref: "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38",
        offset: 20,
      },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.repos.readContents).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      {
        path: "README.md",
        ref: "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38",
        offset: 20,
        maxChars: undefined,
      },
    );
    expect(result.details.result).toMatchObject({ type: "file", path: "README.md" });
  });

  it("reads CI jobs and job logs through the shared provider operations", async () => {
    mocks.ciRuns.listJobs.mockResolvedValue({ items: [], hasNextPage: false });
    mocks.ciRuns.readJobLog.mockResolvedValue({ jobId: "105912189006", started: true });
    const tools = await registerPiTools();
    const target = { platform: "github", owner: "agntn", repo: "forges" } as const;

    await requirePiTool(tools, "forges_ci_jobs_list").execute(
      "test",
      { ...target, runId: "35448775016", cursor: "page-2" },
      undefined,
      undefined,
      unusedPiContext,
    );
    const result = await requirePiTool(tools, "forges_ci_jobs_log").execute(
      "test",
      { ...target, jobId: "105912189006", maxChars: 1000 },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.ciRuns.listJobs).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      { runId: "35448775016", cursor: "page-2", perPage: undefined },
    );
    expect(mocks.ciRuns.readJobLog).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      { jobId: "105912189006", offset: undefined, maxChars: 1000 },
    );
    expect(result.details.result).toMatchObject({ jobId: "105912189006", started: true });
  });

  it("executes commit patch reads through the shared provider operation", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_commits_patch");
    const result = await tool.execute(
      "test",
      {
        platform: "github",
        owner: "agntn",
        repo: "forges",
        sha: "abc",
        path: "src/provider.ts",
        offset: 20,
        maxChars: 1000,
      },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.commits.readPatch).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      { sha: "abc", path: "src/provider.ts", offset: 20, maxChars: 1000 },
    );
    expect(result.details.result).toMatchObject({ sha: "abc", offset: 20 });
  });

  it("executes issue search through the shared provider operation", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_issues_search");
    const result = await tool.execute(
      "test",
      {
        platform: "github",
        owner: "agntn",
        repo: "forges",
        query: "credential",
        state: "closed",
        cursor: "page-2",
        perPage: 10,
      },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.issues.search).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      { query: "credential", cursor: "page-2", perPage: 10, state: "closed" },
    );
    expect(result.details.result).toEqual({
      items: [],
      incomplete: false,
      hasNextPage: false,
    });
  });

  it("executes pull-request search through the shared provider operation", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_search");
    const result = await tool.execute(
      "test",
      {
        platform: "github",
        owner: "agntn",
        repo: "forges",
        query: "credential",
        state: "closed",
        cursor: "page-2",
        perPage: 10,
      },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.pullRequests.search).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      { query: "credential", cursor: "page-2", perPage: 10, state: "closed" },
    );
    expect(result.details.result).toEqual({
      items: [],
      incomplete: false,
      hasNextPage: false,
    });
  });

  it("executes pull-request file listing through the shared provider operation", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_files");
    const result = await tool.execute(
      "test",
      {
        platform: "github",
        owner: "agntn",
        repo: "forges",
        number: 53,
        cursor: "page-2",
        perPage: 10,
      },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.pullRequests.listFiles).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges", number: 53 },
      {
        cursor: "page-2",
        perPage: 10,
      },
    );
    expect(result.details.result).toEqual({ items: [], hasNextPage: false });
  });

  it("executes pull-request check listing through the shared provider operation", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_checks");
    const result = await tool.execute(
      "test",
      {
        platform: "github",
        owner: "agntn",
        repo: "forges",
        number: 53,
        cursor: "page-2",
        perPage: 10,
      },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.pullRequests.listChecks).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges", number: 53 },
      {
        cursor: "page-2",
        perPage: 10,
      },
    );
    expect(result.details.result).toEqual({ items: [], hasNextPage: false });
  });

  it("keeps both review continuation routes in Pi and OMP output", async () => {
    const args = { platform: "github", owner: "agntn", repo: "forges", number: 5 };
    const piTool = requirePiTool(await registerPiTools(), "forges_pull_requests_reviews");
    const ompTool = requireOmpTool(
      (await registerOmpTools()).tools,
      "forges_pull_requests_reviews",
    );
    const results = [
      await piTool.execute("test", args, undefined, undefined, unusedPiContext),
      await ompTool.execute("test", args, undefined, undefined, unusedOmpContext),
    ];
    for (const result of results) {
      const content = result.content[0];
      if (content?.type !== "text") throw new Error("Expected review text");
      expect(content.text).toContain("forges_pull_requests_reviews_get");
      expect(content.text).toContain("forges_threads_list");
    }
  });

  it("reads full review bodies through both extensions", async () => {
    const review = {
      id: "123",
      state: "commented",
      body: `${"context\n".repeat(20)}Important finding`,
      author: { login: "reviewer" },
      revision: "abc",
      submittedAt: "",
      url: "",
    };
    mocks.pullRequests.getReview.mockResolvedValue(review);
    const args = { platform: "github", owner: "agntn", repo: "forges", number: 5, reviewId: "123" };
    const piTool = requirePiTool(await registerPiTools(), "forges_pull_requests_reviews_get");
    const ompTool = requireOmpTool(
      (await registerOmpTools()).tools,
      "forges_pull_requests_reviews_get",
    );
    const results = [
      await piTool.execute("test", args, undefined, undefined, unusedPiContext),
      await ompTool.execute("test", args, undefined, undefined, unusedOmpContext),
    ];
    for (const result of results) {
      expect(result.details).toMatchObject({ result: review });
      const content = result.content[0];
      if (content?.type !== "text") throw new Error("Expected review text");
      expect(JSON.parse(content.text).result.body).toBe(review.body);
    }
    expect(mocks.pullRequests.getReview).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges", number: 5 },
      { reviewId: "123" },
    );
  });

  it("passes closingIssues through both extensions", async () => {
    mocks.pullRequests.get.mockResolvedValue({
      id: "5",
      number: 5,
      title: "Close the loop",
      body: "",
      state: "open",
      labels: [],
      author: { login: "oritwoen" },
      assignees: [],
      createdAt: "2026-08-18T00:00:00Z",
      updatedAt: "2026-08-18T00:00:00Z",
      url: "https://gitea.com/agntn/forges/pulls/5",
      merged: false,
      draft: false,
      sourceBranch: "feature",
      targetBranch: "main",
      mergeCommitSha: "",
      mergedAt: null,
      mergedBy: null,
      headSha: "abc123",
      mergeable: null,
      mergeStatus: "",
      closingIssues: null,
    });
    const args = {
      platform: "gitea",
      owner: "agntn",
      repo: "forges",
      number: 5,
      closingIssues: true,
    };
    const piTool = requirePiTool(await registerPiTools(), "forges_pull_requests_get");
    const ompTool = requireOmpTool((await registerOmpTools()).tools, "forges_pull_requests_get");

    for (const result of [
      await piTool.execute("test", args, undefined, undefined, unusedPiContext),
      await ompTool.execute("test", args, undefined, undefined, unusedOmpContext),
    ]) {
      expect(result.details).toMatchObject({ result: { closingIssues: null } });
    }
    expect(mocks.pullRequests.get).toHaveBeenCalledTimes(2);
    expect(mocks.pullRequests.get).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges", number: 5 },
      {
        closingIssues: true,
      },
    );
  });

  it("keeps the endpoint out of Pi and OMP failures and names the retry window", async () => {
    vi.stubEnv("FORGES_GITEA_BASE_URL", "https://ci:s3cret@git.internal.example:8443");
    const args = { platform: "gitea", owner: "agntn", repo: "forges" };
    const piTool = requirePiTool(await registerPiTools(), "forges_repos_get");
    const ompTool = requireOmpTool((await registerOmpTools()).tools, "forges_repos_get");
    const runs = [
      () => piTool.execute("test", args, undefined, undefined, unusedPiContext),
      () => ompTool.execute("test", args, undefined, undefined, unusedOmpContext),
    ];

    for (const run of runs) {
      mocks.repos.get.mockRejectedValueOnce(
        new NotFoundError(
          'Resource not found: [GET] "https://ci:s3cret@git.internal.example:8443/api/v1/repos/agntn/forges": 404 Not Found',
          { platform: "gitea" },
        ),
      );
      await expect(run()).rejects.toThrow(/^Resource not found: 404 Not Found$/);

      mocks.repos.get.mockRejectedValueOnce(
        new RateLimitError(
          'Rate limit exceeded: [GET] "https://ci:s3cret@git.internal.example:8443/api/v1/repos/agntn/forges": 429 Too Many Requests',
          { retryAfter: 42, platform: "gitea" },
        ),
      );
      await expect(run()).rejects.toThrow(
        /^Rate limit exceeded: 429 Too Many Requests\. Retry after 42s\.$/,
      );

      mocks.repos.get.mockRejectedValueOnce(
        new ForgesError('[GET] "https://git.internal.example:8443/api/v1/repos/agntn/forges": ', {
          status: 502,
          platform: "gitea",
        }),
      );
      await expect(run()).rejects.toThrow(/^HTTP 502$/);
    }
  });

  it("executes pull-request review listing through the shared provider operation", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_reviews");
    const result = await tool.execute(
      "test",
      {
        platform: "gitea",
        owner: "gitea",
        repo: "tea",
        number: 1113,
        perPage: 5,
      },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.pullRequests.listReviews).toHaveBeenCalledWith(
      { owner: "gitea", repo: "tea", number: 1113 },
      {
        cursor: undefined,
        perPage: 5,
      },
    );
    expect(result.details.result).toEqual({ items: [], hasNextPage: false });
  });

  it("executes release reads and writes through the shared provider operations", async () => {
    const release = {
      id: "391667800",
      tag: "v0.3.1",
      name: "v0.3.1",
      body: "notes",
      draft: false,
      prerelease: false,
      author: { login: "aeitwoen" },
      createdAt: "2026-09-18T17:45:29Z",
      publishedAt: "2026-09-18T17:45:32Z",
      url: "https://github.com/agntn/forges/releases/tag/v0.3.1",
    };
    mocks.releases.list.mockResolvedValue({ items: [release], hasNextPage: false });
    mocks.releases.get.mockResolvedValue(release);
    mocks.releases.update.mockResolvedValue({ ...release, body: "edited" });
    const tools = await registerPiTools();

    const listed = await requirePiTool(tools, "forges_releases_list").execute(
      "test",
      { platform: "github", owner: "agntn", repo: "forges", perPage: 5 },
      undefined,
      undefined,
      unusedPiContext,
    );
    const read = await requirePiTool(tools, "forges_releases_get").execute(
      "test",
      { platform: "github", owner: "agntn", repo: "forges", tag: "v0.3.1" },
      undefined,
      undefined,
      unusedPiContext,
    );
    const updated = await requirePiTool(tools, "forges_releases_update").execute(
      "test",
      { platform: "github", owner: "agntn", repo: "forges", tag: "v0.3.1", body: "edited" },
      undefined,
      undefined,
      approvalPiContext(vi.fn().mockResolvedValue(true)),
    );

    expect(mocks.releases.list).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      {
        cursor: undefined,
        perPage: 5,
      },
    );
    expect(listed.details.result.items[0]).not.toHaveProperty("body");
    expect(mocks.releases.get).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      { tag: "v0.3.1" },
    );
    expect(read.details.result).toEqual({
      ...release,
      offset: 0,
      nextOffset: null,
      truncated: false,
      length: release.body.length,
      notesHash: hashReleaseNotes(release.body),
    });
    expect(mocks.releases.update).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      { tag: "v0.3.1", name: undefined, body: "edited", draft: undefined, prerelease: undefined },
    );
    expect(updated.details.result).toMatchObject({ body: "edited" });
  });

  it.each([
    ["forges_releases_create", { ref: "main", name: "v0.4.0", body: "notes" }],
    ["forges_releases_update", { body: "edited" }],
  ] as const)("fails closed when %s has no approval UI", async (name, extra) => {
    const confirm = vi.fn();
    const tool = requirePiTool(await registerPiTools(), name);

    await expect(
      tool.execute(
        "test",
        { platform: "github", owner: "agntn", repo: "forges", tag: "v0.4.0", ...extra },
        undefined,
        undefined,
        approvalPiContext(confirm, false),
      ),
    ).rejects.toThrow(`${name} needs interactive approval`);

    expect(confirm).not.toHaveBeenCalled();
    expect(mocks.releases.create).not.toHaveBeenCalled();
    expect(mocks.releases.update).not.toHaveBeenCalled();
  });

  it("shows the release before creating it and stops when Pi approval is declined", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const tool = requirePiTool(await registerPiTools(), "forges_releases_create");

    await expect(
      tool.execute(
        "test",
        {
          platform: "github",
          owner: "agntn",
          repo: "forges",
          tag: "v0.4.0",
          ref: "main",
          name: "v0.4.0",
          body: "Line one\nLine two",
          prerelease: true,
        },
        undefined,
        undefined,
        approvalPiContext(confirm),
      ),
    ).rejects.toThrow("cancelled by the user");

    expect(confirm).toHaveBeenCalledWith(
      "Create release?",
      [
        "Repository  agntn/forges on GitHub",
        "Tag         v0.4.0 (from main)",
        "Draft       No, public at once",
        "Pre-release Yes",
        "",
        "Title",
        "v0.4.0",
        "",
        "Notes",
        "Line one\nLine two",
      ].join("\n"),
      { signal: undefined },
    );
    expect(mocks.releases.create).not.toHaveBeenCalled();
  });

  it("updates a release after Pi approval, naming what stays unchanged", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    mocks.releases.update.mockResolvedValue({ ...writtenRelease, body: "edited" });
    const tool = requirePiTool(await registerPiTools(), "forges_releases_update");

    const result = await tool.execute(
      "test",
      {
        platform: "gitea",
        owner: "gitea",
        repo: "tea",
        tag: "v0.4.0",
        body: "edited",
        draft: false,
      },
      undefined,
      undefined,
      approvalPiContext(confirm),
    );

    expect(confirm).toHaveBeenCalledWith(
      "Update release?",
      [
        "Repository  gitea/tea on Gitea",
        "Tag         v0.4.0",
        "Draft       No, public at once",
        "Pre-release Unchanged",
        "",
        "Title",
        "(unchanged)",
        "",
        "Notes",
        "edited",
      ].join("\n"),
      { signal: undefined },
    );
    expect(mocks.releases.update).toHaveBeenCalledWith(
      { owner: "gitea", repo: "tea" },
      { tag: "v0.4.0", name: undefined, body: "edited", draft: false, prerelease: undefined },
    );
    expect(result.details.result).toMatchObject({ body: "edited" });
  });

  it("shows only what a pull-request update changes and writes after Pi approval", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    mocks.pullRequests.update.mockResolvedValue({ ...writtenPullRequest, number: 5 });
    mocks.users.authenticated.mockResolvedValue({ id: "2", login: "oritwoen" });
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_update");

    await tool.execute(
      "test",
      {
        repo: "agntn/forges",
        number: 5,
        state: "closed",
        addAssignees: ["reviewer"],
        addLabels: ["docs"],
        removeLabels: ["stale"],
        account: "oritwoen",
      },
      undefined,
      undefined,
      approvalPiContext(confirm),
    );

    expect(confirm).toHaveBeenCalledWith(
      "Update pull request?",
      [
        "Repository  agntn/forges on GitHub",
        "Account     oritwoen",
        "Number      #5",
        "State       Close",
        "Assignees   +reviewer",
        "Labels      +docs, -stale",
        "",
        "Title",
        "(unchanged)",
        "",
        "Description",
        "(unchanged)",
      ].join("\n"),
      { signal: undefined },
    );
    expect(mocks.pullRequests.update).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges", number: 5 },
      {
        title: undefined,
        body: undefined,
        state: "closed",
        addAssignees: ["reviewer"],
        removeAssignees: undefined,
        addLabels: ["docs"],
        removeLabels: ["stale"],
      },
    );
  });

  it("shows an issue update in the approval dialog before it goes out", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    mocks.issues.update.mockResolvedValue({ ...writtenIssue, number: 174, assignees: [] });
    const tool = requirePiTool(await registerPiTools(), "forges_issues_update");

    await tool.execute(
      "test",
      { repo: "agntn/forges", number: 174, state: "closed", removeLabels: ["needs-triage"] },
      undefined,
      undefined,
      approvalPiContext(confirm),
    );

    expect(confirm).toHaveBeenCalledWith(
      "Update issue?",
      [
        "Repository  agntn/forges on GitHub",
        "Number      #174",
        "State       Close",
        "Assignees   Unchanged",
        "Labels      -needs-triage",
        "",
        "Title",
        "(unchanged)",
        "",
        "Description",
        "(unchanged)",
      ].join("\n"),
      { signal: undefined },
    );
    expect(mocks.issues.update).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges", number: 174 },
      {
        title: undefined,
        body: undefined,
        state: "closed",
        addAssignees: undefined,
        removeAssignees: undefined,
        addLabels: undefined,
        removeLabels: ["needs-triage"],
      },
    );
  });

  it("fails closed when an issue update is declined", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_issues_update");

    await expect(
      tool.execute(
        "test",
        { repo: "agntn/forges", number: 174, body: "edited" },
        undefined,
        undefined,
        approvalPiContext(vi.fn().mockResolvedValue(false)),
      ),
    ).rejects.toThrow("forges_issues_update was cancelled by the user");
    expect(mocks.issues.update).not.toHaveBeenCalled();
  });

  it("parses a JSON array sent as one string before Pi wraps it", async () => {
    const tools = await registerPiTools();
    const prepare = (name: string, args: unknown): unknown =>
      Reflect.apply(requirePiTool(tools, name).prepareArguments!, undefined, [args]);
    expect(
      prepare("forges_issues_update", {
        repo: "agntn/forges",
        number: 388,
        addAssignees: '["oritwoen"]',
        removeLabels: ' ["bug", "triage"]',
        title: '["not an array field"]',
      }),
    ).toEqual({
      repo: "agntn/forges",
      number: 388,
      addAssignees: ["oritwoen"],
      removeLabels: ["bug", "triage"],
      title: '["not an array field"]',
    });
    expect(prepare("forges_pull_requests_events", { kinds: '["assignment"]' })).toEqual({
      kinds: ["assignment"],
    });
    const plain = { repo: "agntn/forges" };
    expect(prepare("forges_repos_get", plain)).toBe(plain);
    expect(prepare("forges_issues_get_many", { numbers: "[390, 391]" })).toEqual({
      numbers: [390, 391],
    });
    expect(prepare("forges_threads_resolve_many", { threadIds: '["PRRT_a","PRRT_b"]' })).toEqual({
      threadIds: ["PRRT_a", "PRRT_b"],
    });
    for (const args of [{ number: 391 }, { number: "I8ZQ2A" }]) {
      expect(prepare("forges_issues_get", args)).toBe(args);
    }
    expect(prepare("forges_issues_update", { addAssignees: "[1]" })).toEqual({
      addAssignees: "[1]",
    });

    for (const args of [
      { addAssignees: "oritwoen" },
      { addAssignees: ["oritwoen"] },
      { addAssignees: '["oritwoen", 1]' },
      { addAssignees: "[broken" },
      { addAssignees: '{"login":"oritwoen"}' },
    ]) {
      expect(prepare("forges_issues_update", args)).toBe(args);
    }
    expect(prepare("forges_issues_update", undefined)).toBeUndefined();
  });

  it("fails closed when a pull-request update has no approval UI or is declined", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_update");
    const params = { repo: "agntn/forges", number: 5, body: "edited" };

    await expect(
      tool.execute("test", params, undefined, undefined, approvalPiContext(vi.fn(), false)),
    ).rejects.toThrow("forges_pull_requests_update needs interactive approval");
    await expect(
      tool.execute(
        "test",
        params,
        undefined,
        undefined,
        approvalPiContext(vi.fn().mockResolvedValue(false)),
      ),
    ).rejects.toThrow("forges_pull_requests_update was cancelled by the user");
    expect(mocks.pullRequests.update).not.toHaveBeenCalled();
  });

  it("asks before taking a draft out for review", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_ready");
    await expect(
      tool.execute(
        "test",
        { repo: "agntn/forges", number: 5, account: "octocat" },
        undefined,
        undefined,
        approvalPiContext(confirm),
      ),
    ).rejects.toThrow("cancelled");
    expect(confirm).toHaveBeenCalledWith(
      "Mark draft ready for review?",
      "Repository  agntn/forges on GitHub\nAccount     octocat\nNumber      #5\nGitHub may notify reviewers.",
      expect.any(Object),
    );
    expect(mocks.pullRequests.markReady).not.toHaveBeenCalled();
  });

  it("shows the merge it asks about and merges after Pi approval", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    mocks.pullRequests.merge.mockResolvedValue({ ...writtenPullRequest, number: 5, merged: true });
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_merge");

    const result = await tool.execute(
      "test",
      { repo: "agntn/forges", number: 5, method: "squash", headSha: "abc123", title: "feat: x" },
      undefined,
      undefined,
      approvalPiContext(confirm),
    );

    expect(confirm).toHaveBeenCalledWith(
      "Merge pull request?",
      [
        "Repository  agntn/forges on GitHub",
        "Number      #5",
        "Method      squash",
        "Head        abc123",
        "",
        "Commit title",
        "feat: x",
        "",
        "Commit message",
        "(platform default)",
      ].join("\n"),
      { signal: undefined },
    );
    expect(mocks.pullRequests.merge).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges", number: 5 },
      {
        method: "squash",
        headSha: "abc123",
        title: "feat: x",
        message: undefined,
      },
    );
    expect(result.details.result).toMatchObject({ merged: true });
  });

  it("fails closed when a merge has no approval UI or is declined", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_merge");
    const params = { repo: "agntn/forges", number: 5 };

    await expect(
      tool.execute("test", params, undefined, undefined, approvalPiContext(vi.fn(), false)),
    ).rejects.toThrow("forges_pull_requests_merge needs interactive approval");
    await expect(
      tool.execute(
        "test",
        params,
        undefined,
        undefined,
        approvalPiContext(vi.fn().mockResolvedValue(false)),
      ),
    ).rejects.toThrow("forges_pull_requests_merge was cancelled by the user");
    expect(mocks.pullRequests.merge).not.toHaveBeenCalled();
  });

  it("names the job and its dependents before Pi lets a rerun out", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_ci_jobs_rerun");
    const args = { repo: "org/demo", jobId: "81", account: "hubot" };
    const confirm = vi.fn().mockResolvedValue(false);
    await expect(
      tool.execute("test", args, undefined, undefined, approvalPiContext(confirm)),
    ).rejects.toThrow("cancelled by the user");
    expect(confirm).toHaveBeenCalledWith(
      "Rerun GitHub Actions job?",
      expect.stringMatching(/org\/demo on GitHub.*hubot.*Job\s+81.*dependent jobs/s),
      { signal: undefined },
    );
    expect(mocks.ciRuns.rerunJob).not.toHaveBeenCalled();
  });

  it("shows the verdict and every inline comment before Pi submits a review", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    mocks.users.authenticated.mockResolvedValue({ id: "2", login: "oritwoen" });
    const input = {
      event: "request_changes",
      body: "Fix both cases.\u001B[2J",
      comments: [
        { path: "old.ts", startLine: 3, line: 5, side: "left", body: "Keep this.\nIt matters." },
        { path: "new\nfile.ts", line: 8, body: "Check the cursor.\u001B[2J" },
      ],
    };
    mocks.pullRequests.createReview.mockResolvedValue({
      ...writtenReview,
      state: "changes_requested",
      body: input.body,
    });
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_reviews_create");
    const result = await tool.execute(
      "test",
      { repo: "agntn/forges", number: 5, account: "oritwoen", ...input },
      undefined,
      undefined,
      approvalPiContext(confirm),
    );

    expect(confirm).toHaveBeenCalledWith(
      "Submit review?",
      [
        "Repository  agntn/forges on GitHub",
        "Account     oritwoen",
        "Number      #5",
        "Event       request_changes",
        "",
        "Review",
        "Fix both cases. ",
        "",
        "Comment 1   old.ts:3-5 (left)",
        "Keep this.\nIt matters.",
        "",
        "Comment 2   new file.ts:8 (right)",
        "Check the cursor. ",
      ].join("\n"),
      { signal: undefined },
    );
    expect(mocks.pullRequests.createReview).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges", number: 5 },
      input,
    );
    expect(result.details.result).toMatchObject({ state: "changes_requested" });
  });

  it("does not submit an approval without Pi confirmation", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_reviews_create");
    const params = { repo: "agntn/forges", number: 5, event: "approve" };
    await expect(
      tool.execute("test", params, undefined, undefined, approvalPiContext(vi.fn(), false)),
    ).rejects.toThrow("forges_pull_requests_reviews_create needs interactive approval");
    await expect(
      tool.execute(
        "test",
        params,
        undefined,
        undefined,
        approvalPiContext(vi.fn().mockResolvedValue(false)),
      ),
    ).rejects.toThrow("forges_pull_requests_reviews_create was cancelled by the user");
    expect(mocks.pullRequests.createReview).not.toHaveBeenCalled();
  });

  it("shows the review and message it dismisses and dismisses after Pi approval", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    mocks.pullRequests.dismissReview.mockResolvedValue({ ...writtenReview, state: "dismissed" });
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_reviews_dismiss");

    const result = await tool.execute(
      "test",
      { repo: "agntn/forges", number: 5, reviewId: "77", message: "Fixed in abc123.\u001B[2J" },
      undefined,
      undefined,
      approvalPiContext(confirm),
    );

    expect(confirm).toHaveBeenCalledWith(
      "Dismiss review?",
      [
        "Repository  agntn/forges on GitHub",
        "Number      #5",
        "Review      77",
        "",
        "Message",
        "Fixed in abc123. ",
      ].join("\n"),
      { signal: undefined },
    );
    expect(mocks.pullRequests.dismissReview).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges", number: 5 },
      { reviewId: "77", message: "Fixed in abc123.\u001B[2J" },
    );
    expect(result.details.result).toMatchObject({ state: "dismissed" });
  });

  it("names both repositories before Pi moves an issue", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    mocks.issues.transfer.mockResolvedValue({ ...writtenIssue, number: 371 });
    const tool = requirePiTool(await registerPiTools(), "forges_issues_transfer");

    const result = await tool.execute(
      "test",
      { repo: "agntn/chains", number: 106, targetRepo: "keys\u001B[2J" },
      undefined,
      undefined,
      approvalPiContext(confirm),
    );

    expect(confirm).toHaveBeenCalledWith(
      "Transfer issue?",
      ["Repository  agntn/chains on GitHub", "Number      #106", "Move to     agntn/keys "].join(
        "\n",
      ),
      { signal: undefined },
    );
    expect(mocks.issues.transfer).toHaveBeenCalledWith(
      { owner: "agntn", repo: "chains", number: 106 },
      { owner: "agntn", repo: "keys\u001B[2J" },
    );
    expect(result.details.result).toMatchObject({ number: 371 });
  });

  it("names a nested GitLab target the way the write resolves it", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    mocks.issues.transfer.mockResolvedValue({ ...writtenIssue, number: 4 });
    const tool = requirePiTool(await registerPiTools(), "forges_issues_transfer");

    await tool.execute(
      "test",
      {
        platform: "gitlab",
        repo: "grp/old",
        number: 15,
        targetRepo: "project",
        targetOwner: "a/b",
      },
      undefined,
      undefined,
      approvalPiContext(confirm),
    );

    expect(confirm.mock.calls[0]?.[1]).toContain("Move to     a/b/project");
    expect(mocks.issues.transfer).toHaveBeenCalledWith(
      { owner: "grp", repo: "old", number: 15 },
      { owner: "a/b", repo: "project" },
    );
  });

  it("moves nothing when the transfer is declined", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_issues_transfer");
    await expect(
      tool.execute(
        "test",
        { repo: "agntn/chains", number: 106, targetRepo: "agntn/keys" },
        undefined,
        undefined,
        approvalPiContext(vi.fn().mockResolvedValue(false)),
      ),
    ).rejects.toThrow("forges_issues_transfer was cancelled by the user");
    expect(mocks.issues.transfer).not.toHaveBeenCalled();
  });

  it("fails closed when a dismissal is declined", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_reviews_dismiss");
    await expect(
      tool.execute(
        "test",
        { repo: "agntn/forges", number: 5, reviewId: "77", message: "Fixed." },
        undefined,
        undefined,
        approvalPiContext(vi.fn().mockResolvedValue(false)),
      ),
    ).rejects.toThrow("forges_pull_requests_reviews_dismiss was cancelled by the user");
    expect(mocks.pullRequests.dismissReview).not.toHaveBeenCalled();
  });

  it("posts issue and pull-request comments to the discussion the tool names", async () => {
    mocks.issues.createComment.mockResolvedValue(writtenComment);
    mocks.pullRequests.createComment.mockResolvedValue({
      ...writtenComment,
      id: "32",
      body: "Rebased.",
    });
    const tools = await registerPiTools();

    const issue = await requirePiTool(tools, "forges_issues_comments_create").execute(
      "test",
      { repo: "agntn/forges", number: 42, body: "Fixed in #43." },
      undefined,
      undefined,
      approvalPiContext(vi.fn()),
    );
    await requirePiTool(tools, "forges_pull_requests_comments_create").execute(
      "test",
      { platform: "gitlab", owner: "gitlab-org", repo: "gitlab-foss", number: 7, body: "Rebased." },
      undefined,
      undefined,
      approvalPiContext(vi.fn()),
    );

    expect(mocks.issues.createComment).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges", number: 42 },
      {
        body: "Fixed in #43.",
      },
    );
    expect(mocks.pullRequests.createComment).toHaveBeenCalledWith(
      { owner: "gitlab-org", repo: "gitlab-foss", number: 7 },
      {
        body: "Rebased.",
      },
    );
    expect(issue.details.result).toMatchObject({ id: "31" });
  });

  it("shows the new comment body and edits it after Pi approval", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    mocks.issues.updateComment.mockResolvedValue({ ...writtenComment, body: "Fixed in #44." });
    const tool = requirePiTool(await registerPiTools(), "forges_issues_comments_update");

    const result = await tool.execute(
      "test",
      { repo: "agntn/forges", number: 42, commentId: "31", body: "Fixed in #44." },
      undefined,
      undefined,
      approvalPiContext(confirm),
    );

    expect(confirm).toHaveBeenCalledWith(
      "Edit issue comment?",
      [
        "Repository  agntn/forges on GitHub",
        "Number      #42",
        "Comment     31",
        "",
        "New body",
        "Fixed in #44.",
      ].join("\n"),
      { signal: undefined },
    );
    expect(mocks.issues.updateComment).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges", number: 42 },
      { commentId: "31", body: "Fixed in #44." },
    );
    expect(result.details.result).toMatchObject({ id: "31", body: "Fixed in #44." });
  });

  it("names the thread comment it deletes and keeps it when Pi is declined", async () => {
    const tool = requirePiTool(await registerPiTools(), "forges_threads_comments_delete");
    const params = { repo: "agntn/forges", number: 5, threadId: "PRRT_1", commentId: "9001" };
    const declined = vi.fn().mockResolvedValue(false);

    await expect(
      tool.execute("test", params, undefined, undefined, approvalPiContext(declined)),
    ).rejects.toThrow("forges_threads_comments_delete was cancelled by the user");
    expect(declined).toHaveBeenCalledWith(
      "Delete review thread comment?",
      [
        "Repository  agntn/forges on GitHub",
        "Number      #5",
        "Thread      PRRT_1",
        "Comment     9001",
      ].join("\n"),
      { signal: undefined },
    );
    expect(mocks.threads.deleteComment).not.toHaveBeenCalled();

    const result = await tool.execute(
      "test",
      params,
      undefined,
      undefined,
      approvalPiContext(vi.fn().mockResolvedValue(true)),
    );

    expect(mocks.threads.deleteComment).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges", number: 5 },
      { threadId: "PRRT_1", commentId: "9001" },
    );
    expect(result.details.result).toEqual({ deleted: true, commentId: "9001" });
  });

  it("fails closed when pull-request creation has no approval UI", async () => {
    const confirm = vi.fn();
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_create");

    await expect(
      tool.execute(
        "test",
        {
          platform: "github",
          owner: "agntn",
          repo: "forges",
          title: "Add approval",
          body: "Require confirmation before creation.",
          sourceBranch: "feat/pr-approval",
          targetBranch: "main",
        },
        undefined,
        undefined,
        approvalPiContext(confirm, false),
      ),
    ).rejects.toThrow("forges_pull_requests_create needs interactive approval");

    expect(confirm).not.toHaveBeenCalled();
    expect(mocks.pullRequests.create).not.toHaveBeenCalled();
  });

  it("does not create a pull request when Pi approval is declined", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_create");

    await expect(
      tool.execute(
        "test",
        {
          platform: "github",
          owner: "agntn",
          repo: "forges",
          title: "Add approval",
          body: "Require confirmation before creation.",
          sourceBranch: "feat/pr-approval",
          targetBranch: "main",
          draft: true,
          assignees: ["reviewer"],
        },
        undefined,
        undefined,
        approvalPiContext(confirm),
      ),
    ).rejects.toThrow("cancelled by the user");

    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledWith(
      "Create pull request?",
      expect.stringContaining("Branches    feat/pr-approval → main"),
      { signal: undefined },
    );
    expect(mocks.pullRequests.create).not.toHaveBeenCalled();
  });

  it("creates a pull request after Pi approval", async () => {
    const confirm = vi.fn().mockResolvedValue(true);
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_create");
    const params = {
      platform: "github" as const,
      owner: "agntn",
      repo: "forges",
      title: "Add approval",
      body: "Require confirmation before creation.",
      sourceBranch: "feat/pr-approval",
      targetBranch: "main",
      draft: true,
      assignees: ["reviewer"],
    };

    const result = await tool.execute(
      "test",
      params,
      undefined,
      undefined,
      approvalPiContext(confirm),
    );

    expect(confirm).toHaveBeenCalledWith(
      "Create pull request?",
      [
        "Repository  agntn/forges on GitHub",
        "Branches    feat/pr-approval → main",
        "Status      Draft",
        "Assignees   reviewer",
        "",
        "Title",
        "Add approval",
        "",
        "Description",
        "Require confirmation before creation.",
      ].join("\n"),
      { signal: undefined },
    );
    expect(mocks.pullRequests.create).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      {
        title: "Add approval",
        body: "Require confirmation before creation.",
        sourceBranch: "feat/pr-approval",
        targetBranch: "main",
        draft: true,
        assignees: ["reviewer"],
      },
    );
    expect(result.details.result).toMatchObject({ number: 43 });
  });

  it("names the account a pull request goes out as in the approval", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_create");

    await expect(
      tool.execute(
        "test",
        {
          repo: "agntn/forges",
          title: "Add approval",
          body: "Require confirmation before creation.",
          sourceBranch: "feat/pr-approval",
          targetBranch: "main",
          account: "oritwoen",
        },
        undefined,
        undefined,
        approvalPiContext(confirm),
      ),
    ).rejects.toThrow("cancelled by the user");

    expect(confirm).toHaveBeenCalledWith(
      "Create pull request?",
      expect.stringContaining("Repository  agntn/forges on GitHub\nAccount     oritwoen\n"),
      { signal: undefined },
    );
  });

  it("names the resolved repository in the approval when the slug carried it", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_create");

    await expect(
      tool.execute(
        "test",
        {
          repo: "agntn/forges",
          title: "Add approval",
          body: "Require confirmation before creation.",
          sourceBranch: "feat/pr-approval",
          targetBranch: "main",
        },
        undefined,
        undefined,
        approvalPiContext(confirm),
      ),
    ).rejects.toThrow("cancelled by the user");

    expect(confirm).toHaveBeenCalledWith(
      "Create pull request?",
      expect.stringContaining("Repository  agntn/forges on GitHub"),
      { signal: undefined },
    );
    expect(mocks.pullRequests.create).not.toHaveBeenCalled();
  });

  it("sanitizes pull-request approval fields before rendering them", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const tool = requirePiTool(await registerPiTools(), "forges_pull_requests_create");

    await expect(
      tool.execute(
        "test",
        {
          platform: "github",
          owner: "agntn",
          repo: "forges",
          title: "Title\u001B]0;owned\u0007",
          body: `Line one\u009B31mred\nLine two${String.fromCodePoint(0xd800)}end`,
          sourceBranch: "feat/pr-approval",
          targetBranch: "main",
        },
        undefined,
        undefined,
        approvalPiContext(confirm),
      ),
    ).rejects.toThrow("cancelled by the user");

    const message = confirm.mock.calls[0]?.[1];
    expect(message).toContain("Title\nTitle");
    expect(message).toContain("Description\nLine one red\nLine two end");
    expect(message).not.toMatch(
      // oxlint-disable-next-line eslint/no-control-regex -- The assertion detects unsafe terminal bytes.
      /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\uD800-\uDFFF\u2028\u2029]/u,
    );
    expect(mocks.pullRequests.create).not.toHaveBeenCalled();
  });

  it("reloads authentication through the shared operation", async () => {
    mocks.users.authenticated.mockResolvedValue(writtenUser);
    const tools = await registerPiTools();

    await requirePiTool(tools, "forges_users_authenticated").execute(
      "test",
      { platform: "github" },
      undefined,
      undefined,
      unusedPiContext,
    );
    const result = await requirePiTool(tools, "forges_auth_reload").execute(
      "test",
      { platform: "github" },
      undefined,
      undefined,
      unusedPiContext,
    );

    expect(mocks.createProvider).toHaveBeenCalledTimes(2);
    expect(result.details.result).toEqual(writtenUser);
  });

  it.each([
    ["github", "FORGES_GITHUB_BASE_URL", "https://github.example.com/api/v3"],
    ["gitlab", "FORGES_GITLAB_BASE_URL", "https://gitlab.example.com/api/v4"],
    ["gitea", "FORGES_GITEA_BASE_URL", "https://gitea.example.com/api/v1"],
  ] as const)(
    "uses trusted local base URL configuration for %s without exposing it to the model",
    async (platform, envName, baseURL) => {
      vi.stubEnv(envName, baseURL);
      const tool = requirePiTool(await registerPiTools(), "forges_repos_list");

      await tool.execute(
        "test",
        { platform, owner: "agntn" },
        undefined,
        undefined,
        unusedPiContext,
      );

      expect(mocks.createProvider).toHaveBeenCalledWith(platform, {
        baseURL,
        token: "test-token",
      });
      expect(JSON.stringify(tool.parameters)).not.toMatch(/baseURL/u);
    },
  );

  it("bounds model-facing issue and pull-request list output", async () => {
    const body = "x".repeat(65_536);
    const issues = Array.from({ length: 100 }, (_, index) => ({
      id: String(index + 1),
      number: index + 1,
      title: `Issue ${index + 1}`,
      body,
      state: "open",
      labels: ["bug"],
      author: { login: "oritwoen" },
      assignees: [],
      createdAt: "2026-08-18T00:00:00Z",
      updatedAt: "2026-08-18T00:00:00Z",
      url: `https://github.com/agntn/forges/issues/${index + 1}`,
    }));
    expect(body.length * issues.length).toBeGreaterThan(6_000_000);
    mocks.issues.list.mockResolvedValue({ items: issues, hasNextPage: false });
    mocks.pullRequests.list.mockResolvedValue({
      items: issues.map((issue) => ({
        ...issue,
        sourceBranch: "feature",
        targetBranch: "main",
        merged: false,
        draft: false,
        mergeCommitSha: "",
        mergedAt: null,
        mergedBy: null,
        headSha: "abc123",
        mergeable: null,
        mergeStatus: "",
      })),
      hasNextPage: false,
    });

    const tools = await registerPiTools();
    const calls = [
      requirePiTool(tools, "forges_issues_list"),
      requirePiTool(tools, "forges_pull_requests_list"),
    ];
    for (const tool of calls) {
      const result = await tool.execute(
        "test",
        { platform: "github", owner: "agntn", repo: "forges", perPage: 100 },
        undefined,
        undefined,
        unusedPiContext,
      );
      const text = result.content.find((part) => part.type === "text")?.text;
      expect(text?.length).toBeLessThan(100_000);
      expect(text).toContain("bodies are omitted");
      expect(JSON.stringify(result.details)).not.toContain(body);
    }
  });

  it("bounds model-facing review-thread list comment bodies", async () => {
    const body = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
    mocks.threads.list.mockResolvedValue({
      items: [
        {
          id: "PRRT_1",
          isResolved: false,
          isOutdated: false,
          path: "src/index.ts",
          line: 12,
          startLine: 10,
          comments: [
            {
              id: "9001",
              body,
              author: { login: "reviewer" },
              url: "https://example",
              createdAt: "2026-08-18T00:00:00Z",
            },
          ],
        },
      ],
      hasNextPage: false,
    });

    const result = await requirePiTool(await registerPiTools(), "forges_threads_list").execute(
      "test",
      { platform: "github", owner: "agntn", repo: "forges", number: 31 },
      undefined,
      undefined,
      unusedPiContext,
    );
    const text = result.content.find((part) => part.type === "text")?.text;
    expect(text).toContain("truncated");
    expect(text).toContain("line 0");
    expect(text).not.toContain("line 20");
    expect(JSON.stringify(result.details)).not.toContain("line 20");
    expect(mocks.threads.list).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges", number: 31 },
      {
        cursor: undefined,
        perPage: undefined,
        state: undefined,
      },
    );
  });

  it("bounds model-facing discussion comment bodies and names the full read", async () => {
    const body = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
    const page = {
      items: [
        {
          id: "3001",
          body,
          author: { login: "commenter" },
          url: "https://example",
          createdAt: "2026-08-25T00:00:00Z",
          updatedAt: "2026-08-25T00:00:00Z",
        },
      ],
      hasNextPage: false,
    };
    mocks.issues.listComments.mockResolvedValue(page);
    mocks.pullRequests.listComments.mockResolvedValue(page);

    const tools = await registerPiTools();
    for (const name of ["forges_issues_comments", "forges_pull_requests_comments"]) {
      const result = await requirePiTool(tools, name).execute(
        "test",
        { platform: "github", owner: "agntn", repo: "forges", number: 37 },
        undefined,
        undefined,
        unusedPiContext,
      );
      const text = result.content.find((part) => part.type === "text")?.text;
      expect(text).toContain("truncated");
      expect(text).toContain(`${name}_get`);
      expect(text).toContain("line 0");
      expect(text).not.toContain("line 20");
      expect(JSON.stringify(result.details)).not.toContain("line 20");
      expect(result.structuredContent).toMatchObject({
        note: `Comment bodies are truncated in list output; use ${name}_get to read one in full.`,
      });
    }
  });
});

describe("Forges OMP extension", () => {
  it("registers the complete tool set under the Forges label with renderers", async () => {
    const { label, tools } = await registerOmpTools();

    expect(label).toBe("Forges");
    expect([...tools.keys()]).toEqual([...toolNames, "forges_checks_watch"]);
    expect([...tools.keys()].sort()).toEqual(
      [...Object.keys(toolEffects), ...Object.keys(extensionToolEffects)].sort(),
    );
    for (const tool of tools.values()) {
      expect(tool.renderCall).toBeTypeOf("function");
      expect(tool.renderResult).toBeTypeOf("function");
    }
  });

  it("renders OMP failures from the result object", async () => {
    const tool = requireOmpTool((await registerOmpTools()).tools, "forges_threads_reply");
    if (!tool.renderCall || !tool.renderResult) throw new Error("Missing OMP renderers");
    const theme = {};
    const call = Reflect.apply(tool.renderCall, tool, [
      {
        platform: "github",
        owner: "agntn",
        repo: "forges",
        number: 42,
        threadId: "PRRT_1",
        body: "Done.",
      },
      { isPartial: true, spinnerFrame: 2 },
      theme,
    ]);
    const result = Reflect.apply(tool.renderResult, tool, [
      {
        content: [{ type: "text", text: "Thread not found" }],
        details: {},
        isError: true,
      },
      { expanded: false, isPartial: false },
      theme,
    ]);

    expect(renderedRows(call, 120)).toEqual([
      "⠹ ◌ Reply to Review Thread PRRT_1 (write) agntn/forges#42 · platform github",
    ]);
    expect(renderedRows(result, 120)).toEqual(["✗ Thread not found (failed)"]);
  });

  it("wraps OMP rows to the width the host asks for", async () => {
    const tool = requireOmpTool((await registerOmpTools()).tools, "forges_issues_get");
    if (!tool.renderCall || !tool.renderResult) throw new Error("Missing OMP renderers");
    const theme = { fg: (_color: string, text: string) => `\u001B[31m${text}\u001B[39m` };
    const call = Reflect.apply(tool.renderCall, tool, [
      { platform: "github", owner: "agntn", repo: "forges", number: 42 },
      { isPartial: false },
      theme,
    ]);
    const result = Reflect.apply(tool.renderResult, tool, [
      { content: [{ type: "text", text: "漢字漢字漢字" }], details: {}, isError: true },
      { expanded: false, isPartial: false },
      theme,
    ]);

    const callRows = renderedRows(call, 12);
    expect(callRows.map((row) => stripVTControlCharacters(row))).toEqual([
      "✓ ◈ Get Issu",
      "e agntn/forg",
      "es#42 platfo",
      "rm github",
    ]);
    expect(callRows.slice(0, -1).every((row) => row.endsWith("\u001B[0m"))).toBe(true);
    expect(callRows.slice(1).every((row) => row.startsWith("\u001B[31m"))).toBe(true);
    expect(renderedRows(result, 5).map((row) => stripVTControlCharacters(row))).toEqual([
      "✗ 漢",
      "字漢",
      "字漢",
      "字 (f",
      "ailed",
      ")",
    ]);
    expect(renderedRows(result, 1).map((row) => stripVTControlCharacters(row))).toEqual([
      ..."✗ ",
      ..."…".repeat(6),
      " ",
      ..."(failed)",
    ]);
  });

  it("keeps the end of an OMP error after emoji with an extra variation selector", async () => {
    const tool = requireOmpTool((await registerOmpTools()).tools, "forges_issues_get");
    if (!tool.renderResult) throw new Error("Missing OMP result renderer");
    const mark = "\u2705\uFE0F";
    const text = `${mark.repeat(5)} done`;
    const result = Reflect.apply(tool.renderResult, tool, [
      { content: [{ type: "text", text }], details: {}, isError: true },
      { expanded: false, isPartial: false },
      {},
    ]);

    expect(renderedRows(result, 6)).toEqual([
      `✗ ${mark.repeat(2)}`,
      mark.repeat(3),
      " done ",
      "(faile",
      "d)",
    ]);
    expect(renderedRows(result, 80)).toEqual([`✗ ${text} (failed)`]);
  });

  it("measures OMP row cells the way Bun.stringWidth does", () => {
    expect(terminalRows("123456789\u{1B000}").render(10)).toEqual(["123456789", "\u{1B000}"]);
    expect(terminalRows("1234567891\uFE0F\u20E3").render(10)).toEqual([
      "123456789",
      "1\uFE0F\u20E3",
    ]);
    expect(terminalRows("  \uFE10\uFE10").render(4)).toEqual(["  \uFE10", "\uFE10"]);
    expect(terminalRows("\u{1B000}").render(1)).toEqual(["…"]);
    expect(terminalRows("1234567890").render(10)).toEqual(["1234567890"]);
    expect(terminalRows("ab\u{1F1FA}\u{1F1F8}").render(4)).toEqual(["ab\u{1F1FA}\u{1F1F8}"]);
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    expect(terminalRows(`${family}ab`).render(4)).toEqual([`${family}ab`]);
    expect(terminalRows("\u2197\u2699ab").render(4)).toEqual(["\u2197\u2699ab"]);
  });

  it("keeps Pi and OMP parameter schemas aligned recursively", async () => {
    const piTools = await registerPiTools();
    const ompTools = (await registerOmpTools()).tools;

    for (const name of toolNames) {
      const piTool = requirePiTool(piTools, name);
      const ompTool = requireOmpTool(ompTools, name);
      const ompSchema: unknown = JSON.parse(JSON.stringify(ompTool.parameters));
      const piSchema: unknown = JSON.parse(JSON.stringify(piTool.parameters));
      expect(ompSchema, `${name} schema`).toEqual(piSchema);
    }

    const invalidNestedAssignee = {
      platform: "github",
      owner: "agntn",
      repo: "forges",
      title: "Bug",
      body: "Details",
      assignees: [""],
    };
    const piCreate = requirePiTool(piTools, "forges_issues_create");
    const ompCreate = requireOmpTool(ompTools, "forges_issues_create");
    expect(Value.Check(piCreate.parameters, invalidNestedAssignee)).toBe(false);
    expect(ompAccepts(ompCreate, invalidNestedAssignee)).toBe(false);

    const tooManyAssignees = {
      ...invalidNestedAssignee,
      assignees: Array.from({ length: 11 }, (_, index) => `user-${index}`),
    };
    expect(Value.Check(piCreate.parameters, tooManyAssignees)).toBe(false);
    expect(ompAccepts(ompCreate, tooManyAssignees)).toBe(false);

    const unknownArgument = { platform: "github", owner: "agntn", per_page: 100 };
    const piList = requirePiTool(piTools, "forges_repos_list");
    const ompList = requireOmpTool(ompTools, "forges_repos_list");
    expect(Value.Check(piList.parameters, unknownArgument)).toBe(false);
    expect(ompAccepts(ompList, unknownArgument)).toBe(false);
  });

  it("marks read operations read-only and mutations as writes", async () => {
    const { tools } = await registerOmpTools();
    const mutationTools: Record<string, true> = {
      forges_ci_jobs_rerun: true,
      forges_issues_create: true,
      forges_issues_update: true,
      forges_issues_transfer: true,
      forges_issues_sub_issues_add: true,
      forges_issues_sub_issues_remove: true,
      forges_issues_dependencies_add: true,
      forges_issues_dependencies_remove: true,
      forges_issues_comments_create: true,
      forges_issues_comments_update: true,
      forges_issues_comments_delete: true,
      forges_pull_requests_create: true,
      forges_pull_requests_comments_create: true,
      forges_pull_requests_comments_update: true,
      forges_pull_requests_comments_delete: true,
      forges_pull_requests_update: true,
      forges_pull_requests_ready: true,
      forges_pull_requests_merge: true,
      forges_pull_requests_reviews_create: true,
      forges_pull_requests_reviews_dismiss: true,
      forges_releases_create: true,
      forges_releases_update: true,
      forges_auth_reload: true,
      forges_threads_reply: true,
      forges_threads_comments_update: true,
      forges_threads_comments_delete: true,
      forges_threads_resolve: true,
      forges_threads_resolve_many: true,
      forges_threads_unresolve: true,
      forges_threads_unresolve_many: true,
    };

    for (const tool of tools.values()) {
      expect(tool.approval).toBe(tool.name in mutationTools ? "write" : "read");
    }
  });

  it("uses the injected OMP schema facade without credential or endpoint parameters", async () => {
    const { tools } = await registerOmpTools();
    const tool = requireOmpTool(tools, "forges_repos_list");

    const origin = { platform: "cursor-origin", repo: "team/project" };
    expect(ompAccepts(requireOmpTool(tools, "forges_pull_requests_list"), origin)).toBe(true);
    expect(ompAccepts(requireOmpTool(tools, "forges_issues_list"), origin)).toBe(false);
    expect(ompAccepts(tool, { platform: "gitea", owner: "agntn" })).toBe(true);
    expect(ompAccepts(tool, { platform: "bitbucket", owner: "atlassian" })).toBe(true);
    expect(ompAccepts(tool, { platform: "gitee", owner: "openharmony" })).toBe(true);
    expect(ompAccepts(tool, { platform: "azure-devops", owner: "dnceng-public/public" })).toBe(
      true,
    );
    expect(ompAccepts(tool, { platform: "gitcafe", owner: "versecafe" })).toBe(true);
    expect(ompAccepts(tool, { platform: "pushin", owner: "pjullrich" })).toBe(true);
    expect(ompAccepts(tool, { platform: "tangled", owner: "tangled.org" })).toBe(true);
    expect(ompAccepts(tool, { platform: "sourcehut", owner: "~sircmpwn" })).toBe(true);
    expect(ompAccepts(tool, { platform: "unknown", owner: "agntn" })).toBe(false);
    /* The adapter hands OMP the wire schema, which the host validates as it is. */
    const schema = tool.parameters as unknown as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties)).toEqual([
      "platform",
      "owner",
      "cursor",
      "perPage",
      "limit",
    ]);
  });

  it("reads repository contents through the shared provider operation", async () => {
    mocks.repos.readContents.mockResolvedValue({
      type: "file",
      path: "README.md",
      sha: "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38",
      size: 8,
      binary: false,
      content: "# Hello\n",
      offset: 0,
      nextOffset: null,
      truncated: false,
    });
    const tool = requireOmpTool((await registerOmpTools()).tools, "forges_repos_contents");
    const result = await tool.execute(
      "test",
      {
        platform: "github",
        owner: "agntn",
        repo: "forges",
        path: "README.md",
        ref: "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38",
        offset: 20,
      },
      undefined,
      undefined,
      unusedOmpContext,
    );

    expect(mocks.repos.readContents).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      {
        path: "README.md",
        ref: "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38",
        offset: 20,
        maxChars: undefined,
      },
    );
    expect(result.details.result).toMatchObject({ type: "file", path: "README.md" });
  });

  it("reads CI jobs and job logs through the shared provider operations", async () => {
    mocks.ciRuns.listJobs.mockResolvedValue({ items: [], hasNextPage: false });
    mocks.ciRuns.readJobLog.mockResolvedValue({ jobId: "105912189006", started: true });
    const tools = (await registerOmpTools()).tools;
    const target = { platform: "github", owner: "agntn", repo: "forges" } as const;

    await requireOmpTool(tools, "forges_ci_jobs_list").execute(
      "test",
      { ...target, runId: "35448775016", attempt: 0, cursor: "page-2" },
      undefined,
      undefined,
      unusedOmpContext,
    );
    const result = await requireOmpTool(tools, "forges_ci_jobs_log").execute(
      "test",
      { ...target, jobId: "105912189006", maxChars: 1000 },
      undefined,
      undefined,
      unusedOmpContext,
    );

    expect(mocks.ciRuns.listJobs).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      { runId: "35448775016", cursor: "page-2", perPage: undefined },
    );
    expect(mocks.ciRuns.readJobLog).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      { jobId: "105912189006", offset: undefined, maxChars: 1000 },
    );
    expect(result.details.result).toMatchObject({ jobId: "105912189006", started: true });
  });

  it("executes commit patch reads through the shared provider operation", async () => {
    const tool = requireOmpTool((await registerOmpTools()).tools, "forges_commits_patch");
    const result = await tool.execute(
      "test",
      {
        platform: "github",
        owner: "agntn",
        repo: "forges",
        sha: "abc",
        offset: 20,
        maxChars: 1000,
      },
      undefined,
      undefined,
      unusedOmpContext,
    );

    expect(mocks.commits.readPatch).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      { sha: "abc", path: undefined, offset: 20, maxChars: 1000 },
    );
    expect(result.details.result).toMatchObject({ sha: "abc", offset: 20 });
  });

  it("executes release creation through the shared provider operation", async () => {
    const release = {
      id: "945509",
      tag: "v0.17.0",
      name: "v0.17.0",
      body: "notes",
      draft: true,
      prerelease: false,
      author: { login: "aeitwoen" },
      createdAt: "2026-09-19T10:00:00Z",
      publishedAt: "",
      url: "https://gitea.com/gitea/tea/releases/tag/v0.17.0",
    };
    mocks.releases.create.mockResolvedValue(release);
    const tool = requireOmpTool((await registerOmpTools()).tools, "forges_releases_create");
    const result = await tool.execute(
      "test",
      {
        platform: "gitea",
        owner: "gitea",
        repo: "tea",
        tag: "v0.17.0",
        name: "v0.17.0",
        body: "notes",
        ref: "main",
        draft: true,
      },
      undefined,
      undefined,
      unusedOmpContext,
    );

    expect(mocks.createProvider).toHaveBeenCalledWith("gitea", { token: "test-token" });
    expect(mocks.releases.create).toHaveBeenCalledWith(
      { owner: "gitea", repo: "tea" },
      {
        tag: "v0.17.0",
        name: "v0.17.0",
        body: "notes",
        ref: "main",
        draft: true,
        prerelease: undefined,
      },
    );
    expect(result.details).toEqual({ platform: "gitea", result: release });
  });

  it("executes issue creation through the shared provider operation", async () => {
    const tool = requireOmpTool((await registerOmpTools()).tools, "forges_issues_create");
    const result = await tool.execute(
      "test",
      {
        platform: "gitlab",
        owner: "agntn",
        repo: "forges",
        title: "Bug",
        body: "Details",
        labels: ["bug"],
        assignees: ["triager"],
      },
      undefined,
      undefined,
      unusedOmpContext,
    );

    expect(mocks.createProvider).toHaveBeenCalledWith("gitlab", { token: "test-token" });
    expect(mocks.issues.create).toHaveBeenCalledWith(
      { owner: "agntn", repo: "forges" },
      {
        title: "Bug",
        body: "Details",
        labels: ["bug"],
        assignees: ["triager"],
      },
    );
    expect(result.details).toMatchObject({ platform: "gitlab", result: { number: 42 } });
  });
});

describe("Repository context in the system prompt", () => {
  function checkout(origin?: string): string {
    const directory = mkdtempSync(join(tmpdir(), "forges-prompt-"));
    execFileSync("git", ["init", "-q", directory]);
    if (origin) execFileSync("git", ["-C", directory, "remote", "add", "origin", origin]);
    return directory;
  }
  const section =
    '<forges_repository>\nThe working directory is a Git checkout. Its forge remotes, which forges tools reach with these arguments:\n- origin: agntn/forges on GitHub (platform "github", owner "agntn", repo "forges")\n</forges_repository>';

  it("puts the checkout's forge into a Pi prompt section and takes it out again", async () => {
    await registerPiTools();
    const handler = piHandlers.get("before_agent_start");
    if (!handler) throw new Error("No Pi before_agent_start handler");
    const sections: Record<string, string> = { cwd: "/somewhere" };
    const run = (cwd: string) =>
      Reflect.apply(handler, undefined, [
        { systemPrompt: "base", systemPromptOptions: { sections } },
        { cwd },
      ]);

    expect(await run(checkout("git@github.com:agntn/forges.git"))).toBeUndefined();
    expect(`<forges_repository>\n${sections.forges_repository}\n</forges_repository>`).toBe(
      section,
    );

    expect(await run(checkout())).toBeUndefined();
    expect(sections).toEqual({ cwd: "/somewhere" });
  });

  it("keeps the checkout's remotes when Pi forces a system prompt", async () => {
    await registerPiTools();
    const handler = piHandlers.get("before_agent_start");
    if (!handler) throw new Error("No Pi before_agent_start handler");
    const result = await Reflect.apply(handler, undefined, [
      { systemPrompt: "base", systemPromptOptions: { sections: {}, forceSystemPrompt: "base" } },
      { cwd: checkout("git@github.com:agntn/forges.git") },
    ]);

    expect(result).toEqual({ systemPrompt: `base\n\n${section}` });
  });

  it("appends the section to the OMP prompt and leaves a plain directory alone", async () => {
    await registerOmpTools();
    const handler = ompHandlers.get("before_agent_start");
    if (!handler) throw new Error("No OMP before_agent_start handler");
    const run = (cwd: string) =>
      Reflect.apply(handler, undefined, [{ systemPrompt: ["base"] }, { cwd }]);

    expect(await run(checkout("https://github.com/agntn/forges.git"))).toEqual({
      systemPrompt: ["base", section],
    });
    expect(await run(checkout())).toBeUndefined();
  });
});
