import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { loaded, recordSourcesUnder } from "./record-loads.mjs";
import { toAiTools } from "@agntn/tools/ai";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = process.cwd();
const temporaryRoot = await mkdtemp(join(root, ".forges-packed-test-"));
const packageRoot = join(temporaryRoot, "package");
const packageRootUrl = pathToFileURL(`${packageRoot}/`).href;
recordSourcesUnder(packageRootUrl);

/**
 * Load assertions read what the packed package pulled in so far, so the order
 * of the main flow matters: both extensions register first, the server runs
 * next, and only the tool calls at the end may load the GitHub provider.
 */
function loadedPackageModules() {
  return loaded.filter((module) => module.url.startsWith(packageRootUrl));
}

function assertNotLoaded(matches, reason) {
  const offending = loadedPackageModules()
    .filter(matches)
    .map((module) => module.url.slice(packageRootUrl.length));
  assert.deepEqual(offending, [], reason);
}

function assertLoaded(matches, reason) {
  assert(loadedPackageModules().some(matches), reason);
}

/**
 * Matches by the class a module defines: the public name, not the chunk file
 * rolldown picked. Both `class X` and rolldown's `var X = class` count.
 */
function declares(...classes) {
  const names = classes.join("|");
  const pattern = new RegExp(
    String.raw`\bclass\s+(?:${names})\b|\b(?:${names})\s*=\s*class\b`,
    "u",
  );
  return (module) => module.source !== undefined && pattern.test(module.source);
}

const executors = (module) => module.url === `${packageRootUrl}dist/tool-operations.mjs`;
const anyProvider = declares(
  "GitHubProvider",
  "GitLabProvider",
  "GiteaProvider",
  "CursorOriginProvider",
);
const gitHubProvider = declares("GitHubProvider");
const otherProviders = declares("GitLabProvider", "GiteaProvider", "CursorOriginProvider");
const environmentKeys = ["FORGES_GITHUB_BASE_URL", "GH_TOKEN", "GITHUB_TOKEN"];
const originalEnvironment = environmentKeys.map((key) => [key, process.env[key]]);
const expectedToolNames = [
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

async function registerPackedExtension(extensionPath, api) {
  const moduleUrl = `${pathToFileURL(extensionPath).href}?packed=${Date.now()}`;
  const extension = await import(moduleUrl);
  const tools = new Map();
  const handlers = new Map();
  await extension.default({
    ...api,
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    on(name, handler) {
      handlers.set(name, handler);
    },
  });
  assert.deepEqual([...tools.keys()], [...expectedToolNames, "forges_checks_watch"]);
  tools.handlers = handlers;
  return tools;
}

const repositoryArgs = { platform: "github", owner: "agntn", repo: "forges" };
const localMergeArgs = {
  cwd: join(temporaryRoot, "checkout"),
  head: "HEAD~1",
  mergeCommit: "HEAD",
  target: "HEAD~1",
  paths: ["file.txt"],
};

function requireTool(tools, name) {
  const tool = tools.get(name);
  assert(tool, `${name} was not registered`);
  return tool;
}

/** Rendering a call row is pure presentation, so it must not reach for the executors. */
function assertRenderedCall(tool, api) {
  const theme = { fg: (_color, text) => text, bold: (text) => text };
  const component = api.typebox
    ? tool.renderCall(repositoryArgs, { isPartial: true, spinnerFrame: 0 }, theme)
    : tool.renderCall(repositoryArgs, theme, { executionStarted: true, isPartial: true });
  assert.match(component.render(120).join("\n"), /Get Repository agntn\/forges/u);
}

async function assertDistributionFallback(tool) {
  await assert.rejects(
    () => tool.execute("packed-test", repositoryArgs, undefined, undefined, {}),
    /Invalid baseUrl for github/,
  );
  assertLoaded(gitHubProvider, "a GitHub call loads the GitHub provider");
  assertNotLoaded(otherProviders, "a GitHub call must not load the other providers");
}

/**
 * The MCP bundle is published too, and it is the only entry that carries the SDK,
 * so a chunk split or a missing dependency would surface here first.
 */
async function assertPackedMcpServer(root) {
  const moduleUrl = `${pathToFileURL(join(root, "dist/mcp.mjs")).href}?packed=${Date.now()}`;
  const { createMcpServer } = await import(moduleUrl);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  const client = new Client({ name: "packed-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  assertNotLoaded(executors, "connecting the server must not load the executors");
  assertNotLoaded(anyProvider, "connecting the server must not load a provider");

  try {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      expectedToolNames,
    );
    const consumer = join(root, "consumer.mjs");
    await writeFile(consumer, 'export * from "@agntn/forges/tools";');
    const { forgesTools, forgesMcpTools } = await import(pathToFileURL(consumer).href);
    const native = forgesTools();
    const text = forgesMcpTools();
    assert.deepEqual(Object.keys(toAiTools(native)), expectedToolNames);
    assert.deepEqual(
      text.map((tool) => tool.name),
      expectedToolNames,
    );
    for (const [index, tool] of native.entries()) {
      assert(tool.output);
      assert(!("output" in text[index]));
      assert.equal(text[index].execute, tool.execute);
      assert.equal(text[index].input, tool.input);
    }
    assertNotLoaded(executors, "listing tools must not load the executors");
    const origin = tools.find((tool) => tool.name === "forges_repos_get");
    assert(origin.inputSchema.properties.platform.enum.includes("cursor-origin"));

    const rejected = await client.callTool({
      name: "forges_repos_get",
      arguments: { platform: "unknown", owner: "agntn", repo: "forges" },
    });
    assert.equal(rejected.isError, true);
    assert.match(
      rejected.content.map((part) => part.text).join(""),
      /^Invalid arguments at \/platform/u,
      "the rejection must come from the core validator",
    );
    assertNotLoaded(executors, "a call rejected by its schema must not load the executors");
    const verified = await client.callTool({
      name: "forges_local_merge_verify",
      arguments: localMergeArgs,
    });
    assert.notEqual(verified.isError, true);
    assertLoaded(executors, "the first valid call loads the executors");
    assert.equal(JSON.parse(verified.content[0].text).result.pathsMatch, false);
    assert.equal(JSON.parse(verified.content[0].text).result.mergeReachable, false);
    const inspected = await client.callTool({
      name: "forges_local_inspect",
      arguments: {
        cwd: localMergeArgs.cwd,
        paths: ["file.txt"],
        historyLimit: 1,
        filesOffset: 0,
        filesLimit: 1,
      },
    });
    assert.notEqual(inspected.isError, true);
    const inspection = JSON.parse(inspected.content[0].text);
    assert.equal(inspection.platform, "local");
    assert.deepEqual(inspection.result.trackedFiles, ["file.txt"]);
    assert.equal(inspection.result.nextFilesOffset, null);
    const exhausted = await client.callTool({
      name: "forges_local_inspect",
      arguments: { cwd: localMergeArgs.cwd, paths: ["file.txt"], filesOffset: 1, filesLimit: 1 },
    });
    assert.notEqual(exhausted.isError, true);
    assert.deepEqual(JSON.parse(exhausted.content[0].text).result.trackedFiles, []);
    assert.deepEqual(inspection.result.status, []);
    assert.equal(inspection.result.commits.length, 1);
    assert.equal(inspection.result.commits[0].subject, "after");
    assertNotLoaded(anyProvider, "local Git verification must not load a provider");
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

const execFileAsync = promisify(execFile);

/** `--help` lists every command without the executors or the SDK, then one command runs. */
async function assertCliStaysLight(root) {
  const hook = new URL("./record-loads.mjs", import.meta.url).href;
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ["--import", hook, join(root, "dist/cli.mjs"), "--help"],
    { cwd: root, encoding: "utf8", env: { ...process.env, FORGES_REPORT_LOADS: "1" } },
  );
  assert.match(stdout, /^ {2}mcp\b/mu, "usage names the mcp command");
  assert.match(stdout, /^ {2}local-merge-verify\b/mu, "usage names a generated tool command");
  const recorded = stderr.match(/@loaded (\[.*\])/u);
  assert(recorded, "the load hook reported nothing");
  const urls = JSON.parse(recorded[1]);
  /* pnpm names a store folder after its peers, so `@agntn+tools@…_@modelcontextprotocol+sdk@…` is no SDK load. */
  const sdk = urls.filter((url) => url.includes("/node_modules/@modelcontextprotocol/"));
  assert.deepEqual(sdk, [], "forges --help must not load the MCP SDK");
  for (const entry of ["dist/mcp.mjs", "dist/tool-operations.mjs"]) {
    const url = pathToFileURL(join(root, entry)).href;
    assert(!urls.includes(url), `forges --help must not load ${entry}`);
  }

  const { stdout: answer } = await execFileAsync(
    process.execPath,
    [
      join(root, "dist/cli.mjs"),
      "local-inspect",
      "--cwd",
      localMergeArgs.cwd,
      "--paths",
      '["file.txt"]',
      "--history-limit",
      "1",
    ],
    { cwd: root, encoding: "utf8" },
  );
  const inspection = JSON.parse(answer);
  assert.equal(inspection.platform, "local");
  assert.deepEqual(inspection.result.trackedFiles, ["file.txt"]);
}

/** @agntn/tools carries its own TypeBox, so dist imports none and inlines none. */
async function assertNoTypebox(root) {
  const distribution = join(root, "dist");
  const files = await readdir(distribution, { recursive: true });
  const importers = [];
  for (const file of files.filter((name) => /\.(?:mjs|d\.mts)$/u.test(name))) {
    const code = await readFile(join(distribution, file), "utf8");
    if (/(?:from|import)\s*\(?\s*["']typebox(?:\/[^"']*)?["']/u.test(code)) importers.push(file);
  }
  assert.deepEqual(importers, [], "dist must take TypeBox from @agntn/tools");
}

/**
 * Runs `mcp` from a built bin under the load hook and returns every module it
 * loaded. stdin closes at once, so the server ends as soon as it has started.
 * An inherited FORGES_DIST is dropped, so only `environment` sets it.
 */
async function mcpLoads(bin, environment = {}, flags = []) {
  const hook = new URL("./record-loads.mjs", import.meta.url).href;
  const { FORGES_DIST: _inherited, ...inherited } = process.env;
  const pending = execFileAsync(process.execPath, [...flags, "--import", hook, bin, "mcp"], {
    cwd: root,
    encoding: "utf8",
    env: { ...inherited, ...environment, FORGES_REPORT_LOADS: "1" },
    timeout: 60_000,
  });
  pending.child.stdin?.end();
  const { stderr } = await pending;
  const recorded = stderr.match(/@loaded (\[.*\])/u);
  assert(recorded, `the load hook reported nothing for ${bin} mcp`);
  return JSON.parse(recorded[1]);
}

/**
 * The checkout's own build serves `mcp` from src/, so a local server takes a
 * change on restart instead of `pnpm build`. FORGES_DIST=1 keeps the bundle, so
 * does a Node that does not strip types, and so does a copy under node_modules,
 * where Node refuses to. The
 * packed bin has no src/ at all; the stdio search run covers it.
 */
async function assertCheckoutBin() {
  const source = pathToFileURL(join(root, "src/")).href;
  const bin = join(root, "dist/cli.mjs");
  const live = await mcpLoads(bin);
  assert(live.includes(`${source}mcp.ts`), "the checkout's mcp serves src/mcp.ts");
  assert(
    !live.includes(pathToFileURL(join(root, "dist/mcp.mjs")).href),
    "the checkout's mcp does not load the bundled server as well",
  );
  const bundled = await mcpLoads(bin, { FORGES_DIST: "1" });
  assert.deepEqual(
    bundled.filter((url) => url.startsWith(source)),
    [],
    "mcp under FORGES_DIST=1 keeps the bundle",
  );
  assert(bundled.includes(pathToFileURL(join(root, "dist/mcp.mjs")).href));
  /* Node 26 strips types unless told not to, and then the bin has to keep the bundle. */
  const unstripped = await mcpLoads(bin, {}, ["--no-experimental-strip-types"]);
  assert.deepEqual(
    unstripped.filter((url) => url.startsWith(source)),
    [],
    "mcp on a Node that does not strip types keeps the bundle",
  );
  assert(unstripped.includes(pathToFileURL(join(root, "dist/mcp.mjs")).href));

  const cache = join(root, "node_modules/.cache");
  await mkdir(cache, { recursive: true });
  const copy = await mkdtemp(join(cache, "forges-bin-"));
  try {
    for (const entry of ["dist", "src", "extensions", "package.json"]) {
      await cp(join(root, entry), join(copy, entry), { recursive: true });
    }
    const installed = await mcpLoads(join(copy, "dist/cli.mjs"));
    const copiedSource = pathToFileURL(join(copy, "src/")).href;
    assert.deepEqual(
      installed.filter((url) => url.startsWith(copiedSource)),
      [],
      "mcp under node_modules keeps the bundle",
    );
    assert(installed.includes(pathToFileURL(join(copy, "dist/mcp.mjs")).href));
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}

/** Lists tools over `bin mcp`; the SDK client defaults to legacy, hence the explicit mode. */
async function listToolsOver(bin, mode, environment = {}) {
  const { FORGES_DIST: _inherited, ...inherited } = process.env;
  const client = new Client(
    { name: "protocol-era", version: "1.0.0" },
    { versionNegotiation: { mode } },
  );
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [bin, "mcp"],
      env: { ...inherited, ...environment },
      stderr: "ignore",
    }),
  );
  try {
    const version = client.getNegotiatedProtocolVersion();
    const subscription = mode === "legacy" ? null : await client.listen({ toolsListChanged: true });
    const { tools } = await client.listTools();
    await subscription?.close();
    return { version, names: tools.map((tool) => tool.name) };
  } finally {
    await client.close();
  }
}

/** Antigravity's opening, raw: the SDK client would stamp the notification itself. */
async function answersAfterBareNotification(bin, environment) {
  const { FORGES_DIST: _inherited, ...inherited } = process.env;
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "raw", version: "0" },
    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
  };
  const opening = [
    { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } },
    { jsonrpc: "2.0", method: "notifications/roots/list_changed", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } },
  ];
  const child = spawn(process.execPath, [bin, "mcp"], {
    env: { ...inherited, ...environment },
    stdio: ["pipe", "pipe", "ignore"],
    /** Silence gets ten seconds, not the whole CI job. */
    timeout: 10_000,
  });
  child.stdin.write(opening.map((message) => `${JSON.stringify(message)}\n`).join(""));
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const message = JSON.parse(line);
      if (message.id === 2) return message;
    }
    throw new Error("forges mcp closed or timed out before answering tools/list");
  } finally {
    child.kill();
  }
}

/** A 2026 client gets an answer and a 2025 one still gets in, from every build. */
async function assertProtocolEras() {
  const builds = [
    { from: "the checkout's source", bin: join(root, "dist/cli.mjs"), environment: {} },
    {
      from: "the checkout's bundle",
      bin: join(root, "dist/cli.mjs"),
      environment: { FORGES_DIST: "1" },
    },
    { from: "the packed bin", bin: join(packageRoot, "dist/cli.mjs"), environment: {} },
  ];
  for (const build of builds) {
    const modern = await listToolsOver(build.bin, { pin: "2026-07-28" }, build.environment);
    assert.equal(modern.version, "2026-07-28", `${build.from} answers a client pinned to 2026`);
    assert.deepEqual(modern.names, expectedToolNames, `${build.from} lists tools to 2026`);
    const legacy = await listToolsOver(build.bin, "legacy", build.environment);
    assert.match(legacy.version, /^2025-/u, `${build.from} still opens a 2025 client`);
    assert.deepEqual(legacy.names, expectedToolNames, `${build.from} lists tools to 2025`);
    const opened = await answersAfterBareNotification(build.bin, build.environment);
    assert.equal(
      opened.result?.resultType,
      "complete",
      `${build.from} stays on 2026 after a notification without a version`,
    );
  }
}

async function assertPackedCursorOrigin() {
  const { createProvider } = await import(`${packageRootUrl}dist/index.mjs`);
  const provider = await createProvider("cursor-origin", {
    token: "test-origin-token",
    fetch: async (input, init) => {
      const url = new URL(input);
      assert.equal(url.origin, "https://api.cursor.com");
      assert.equal(url.pathname, "/v1/origin/repos/team/project");
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer test-origin-token");
      return Response.json({
        id: "repo-1",
        owner: { slug: "team" },
        name: "project",
        defaultBranch: "trunk",
        visibility: "private",
      });
    },
  });
  const { CursorOriginProvider } = await import(`${packageRootUrl}dist/cursor-origin.mjs`);
  assert(provider instanceof CursorOriginProvider);
  const repo = await provider.repos.get({ owner: "team", repo: "project" });
  assert.equal(repo.fullName, "team/project");
  assert.equal(repo.defaultBranch, "trunk");
}

async function assertPackedCommitSearch(piTools, ompTools, root = packageRoot) {
  const identity = { name: "Contributor", email: "test@example.com", date: "2026-09-20T00:00:00Z" };
  const raw = {
    sha: "abc123",
    html_url: "https://github.com/other/project/commit/abc123",
    repository: { full_name: "other/project" },
    commit: { message: "Snapshot iteration", author: identity, committer: identity },
    parents: [],
  };
  const requests = [];
  const http = createServer((request, response) => {
    requests.push(request.url);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ items: [raw], total_count: 1200, incomplete_results: false }));
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  try {
    const address = http.address();
    assert(address && typeof address !== "string");
    process.env.FORGES_GITHUB_BASE_URL = `http://127.0.0.1:${address.port}`;
    const operations = await import(pathToFileURL(join(root, "dist/tool-operations.mjs")).href);
    operations.resetPinnedProviders();
    const { createProvider } = await import(pathToFileURL(join(root, "dist/index.mjs")).href);
    const { createMcpServer } = await import(pathToFileURL(join(root, "dist/mcp.mjs")).href);
    const server = createMcpServer();
    const client = new Client({ name: "commit-search", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      const provider = await createProvider("github", {
        token: "",
        baseURL: process.env.FORGES_GITHUB_BASE_URL,
      });
      const expected = await provider.commits.search("author:contributor", { perPage: 1 });
      assert.equal(expected.items[0].repository, "other/project");
      assert.equal(expected.totalCount, 1200);
      assert.equal(expected.incomplete, true);
      assert.equal(expected.resultLimit, 1000);
      /* The model text drops a committer that repeats the author; details keep it. */
      const modelResult = JSON.parse(
        JSON.stringify({
          ...expected,
          items: expected.items.map(({ committer: _committer, ...row }) => row),
        }),
      );
      const args = { platform: "github", query: "author:contributor", perPage: 1 };
      for (const tools of [piTools, ompTools]) {
        const answer = await requireTool(tools, "forges_commits_search").execute(
          "search",
          args,
          undefined,
          undefined,
          {},
        );
        assert.deepEqual(answer.details.result, expected);
        assert.deepEqual(JSON.parse(answer.content[0].text).result, modelResult);
      }
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const answer = await client.callTool({ name: "forges_commits_search", arguments: args });
      assert.notEqual(answer.isError, true);
      assert.deepEqual(JSON.parse(answer.content[0].text).result, modelResult);
      assert.equal(requests.length, 4);
      for (const request of requests) {
        const url = new URL(request, process.env.FORGES_GITHUB_BASE_URL);
        assert.equal(url.pathname, "/search/commits");
        assert.equal(url.searchParams.get("q"), "author:contributor");
      }
    } finally {
      await Promise.all([client.close(), server.close()]);
      operations.resetPinnedProviders();
    }
  } finally {
    await new Promise((resolve, reject) =>
      http.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

async function assertPackedPrSearch(piTools, ompTools) {
  const raw = {
    id: 123,
    number: 4,
    title: "Fix search",
    body: "Full body",
    state: "open",
    labels: [],
    user: { login: "contributor" },
    created_at: "2026-09-20T00:00:00Z",
    updated_at: "2026-09-21T00:00:00Z",
    html_url: "https://github.com/other/project/pull/4",
    pull_request: {},
    draft: false,
  };
  const requests = [];
  const http = createServer((request, response) => {
    requests.push(request.url);
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Link", '<https://api.github.com/search/issues?page=2>; rel="next"');
    response.end(
      JSON.stringify({
        items: [
          { ...raw, repository_url: "https://api.github.com/repos/other/project" },
          { ...raw, repository_url: "https://api.github.com/repos/second/repo" },
        ],
        total_count: 1200,
        incomplete_results: false,
      }),
    );
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const operations = await import(
    pathToFileURL(join(packageRoot, "dist/tool-operations.mjs")).href
  );
  const client = new Client({ name: "pr-search-cli", version: "1.0.0" });
  try {
    const address = http.address();
    assert(address && typeof address !== "string");
    const baseURL = `http://127.0.0.1:${address.port}`;
    process.env.FORGES_GITHUB_BASE_URL = baseURL;
    operations.resetPinnedProviders();
    const { createProvider } = await import(
      pathToFileURL(join(packageRoot, "dist/index.mjs")).href
    );
    const provider = await createProvider("github", { token: "", baseURL });
    const query = "author:contributor created:>=2026-09-01";
    const options = { perPage: 2, sort: "created", order: "desc" };
    const full = await provider.pullRequests.searchGlobal(query, options);
    assert.deepEqual(
      full.items.map((item) => item.repository),
      ["other/project", "second/repo"],
    );
    assert.equal(full.totalCount, 1200);
    assert.equal(full.incomplete, true);
    assert.equal(full.resultLimit, 1000);
    assert.equal(typeof full.nextCursor, "string");
    const expected = { ...full, items: full.items.map(({ body: _body, ...item }) => item) };
    const args = { platform: "github", query, ...options };
    for (const tools of [piTools, ompTools]) {
      const tool = requireTool(tools, "forges_pull_requests_search_global");
      const answer = await tool.execute("search", args, undefined, undefined, {});
      assert.deepEqual(answer.details.result, expected);
      assert.deepEqual(
        JSON.parse(answer.content[0].text).result,
        JSON.parse(JSON.stringify(expected)),
      );
    }
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(packageRoot, "dist/cli.mjs"), "mcp"],
        env: { ...process.env, GH_TOKEN: "", FORGES_GITHUB_BASE_URL: baseURL },
        stderr: "pipe",
      }),
    );
    const discovery = await client.listTools();
    const tool = discovery.tools.find((item) => item.name === "forges_pull_requests_search_global");
    assert(tool);
    assert.equal(tool.inputSchema.required, undefined);
    assert.equal(tool.inputSchema.properties.author.type, "string");
    assert.equal(tool.inputSchema.properties.platform.default, "github");
    const answer = await client.callTool({ name: tool.name, arguments: args });
    assert.notEqual(answer.isError, true);
    assert.deepEqual(
      JSON.parse(answer.content[0].text).result,
      JSON.parse(JSON.stringify(expected)),
    );
    const invalid = await client.callTool({
      name: tool.name,
      arguments: { ...args, sort: "bogus" },
    });
    assert.equal(invalid.isError, true);
    assert.equal(requests.length, 4);
    for (const request of requests) {
      const url = new URL(request, baseURL);
      assert.equal(url.pathname, "/search/issues");
      assert.equal(url.searchParams.get("q"), `${query} is:pr`);
      assert.equal(url.searchParams.get("sort"), "created");
      assert.equal(url.searchParams.get("order"), "desc");
    }
  } finally {
    await client.close();
    operations.resetPinnedProviders();
    await new Promise((resolve, reject) =>
      http.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

async function assertPackedIssueSearch(piTools, ompTools) {
  const raw = {
    id: 228,
    number: 228,
    title: "Add issue search across repositories",
    body: "Full body",
    state: "open",
    labels: [{ name: "bug" }],
    user: { login: "aeitwoen" },
    created_at: "2026-10-04T00:00:00Z",
    updated_at: "2026-10-04T00:00:00Z",
    html_url: "https://github.com/agntn/forges/issues/228",
  };
  const requests = [];
  const http = createServer((request, response) => {
    requests.push(request.url);
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify({
        items: [
          { ...raw, repository_url: "https://api.github.com/repos/agntn/forges" },
          { ...raw, repository_url: "https://api.github.com/repos/agntn/keys" },
          { ...raw, pull_request: {}, repository_url: "https://api.github.com/repos/agntn/web" },
        ],
        total_count: 3,
        incomplete_results: false,
      }),
    );
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const operations = await import(
    pathToFileURL(join(packageRoot, "dist/tool-operations.mjs")).href
  );
  const client = new Client({ name: "issue-search-cli", version: "1.0.0" });
  try {
    const address = http.address();
    assert(address && typeof address !== "string");
    const baseURL = `http://127.0.0.1:${address.port}`;
    process.env.FORGES_GITHUB_BASE_URL = baseURL;
    operations.resetPinnedProviders();
    const args = { owner: "agntn", state: "open", labels: ["bug"] };
    const repositories = ["agntn/forges", "agntn/keys"];
    for (const tools of [piTools, ompTools]) {
      const tool = requireTool(tools, "forges_issues_search_global");
      const answer = await tool.execute("search", args, undefined, undefined, {});
      assert.deepEqual(
        answer.details.result.items.map((item) => item.repository),
        repositories,
      );
      assert.equal(answer.details.result.incomplete, true);
      assert(!answer.content[0].text.includes("Full body"));
    }
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(packageRoot, "dist/cli.mjs"), "mcp"],
        env: { ...process.env, GH_TOKEN: "", FORGES_GITHUB_BASE_URL: baseURL },
        stderr: "pipe",
      }),
    );
    const answer = await client.callTool({ name: "forges_issues_search_global", arguments: args });
    assert.notEqual(answer.isError, true);
    assert.deepEqual(
      JSON.parse(answer.content[0].text).result.items.map((item) => item.repository),
      repositories,
    );
    assert.equal(requests.length, 3);
    for (const request of requests) {
      assert.equal(
        new URL(request, baseURL).searchParams.get("q"),
        'is:issue is:open label:"bug" user:agntn',
      );
    }
  } finally {
    await client.close();
    operations.resetPinnedProviders();
    await new Promise((resolve, reject) =>
      http.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

process.env.FORGES_GITHUB_BASE_URL = "not-a-url";
process.env.GH_TOKEN = "";
delete process.env.GITHUB_TOKEN;

try {
  await mkdir(localMergeArgs.cwd);
  const git = (args) =>
    execFileAsync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
      { cwd: localMergeArgs.cwd },
    );
  await git(["init", "-q"]);
  await git(["config", "user.name", "Test"]);
  await git(["config", "user.email", "test@example.com"]);
  for (const value of ["before", "after"]) {
    await writeFile(join(localMergeArgs.cwd, "file.txt"), value);
    await git(["add", "file.txt"]);
    await git(["commit", "-qm", value]);
  }
  const piExtensionDirectory = join(packageRoot, "extensions/pi");
  const ompExtensionDirectory = join(packageRoot, "extensions/omp");
  const archive = join(temporaryRoot, "forges.tgz");
  await execFileAsync("pnpm", ["pack", "--out", archive]);
  await execFileAsync("tar", ["-xzf", archive, "-C", temporaryRoot]);

  await assertNoTypebox(packageRoot);
  await assertCliStaysLight(packageRoot);
  /* The adapter hands OMP the wire schema through `Type.Unsafe`; the host keeps it as it came. */
  const ompApi = {
    typebox: { Type: { Unsafe: (schema) => schema } },
    setLabel() {},
  };
  const [piTools, ompTools] = await Promise.all([
    registerPackedExtension(join(piExtensionDirectory, "forges.ts"), {}),
    registerPackedExtension(join(ompExtensionDirectory, "forges.ts"), ompApi),
  ]);
  assertNotLoaded(executors, "registering the extensions must not load the executors");
  const piTool = requireTool(piTools, "forges_repos_get");
  const ompTool = requireTool(ompTools, "forges_repos_get");
  assertRenderedCall(piTool, {});
  assertRenderedCall(ompTool, ompApi);
  assertNotLoaded(executors, "rendering a call must not load the executors");
  await execFileAsync("git", [
    "-C",
    localMergeArgs.cwd,
    "remote",
    "add",
    "origin",
    "git@github.com:agntn/forges.git",
  ]);
  const brokenBaseUrl = process.env.FORGES_GITHUB_BASE_URL;
  delete process.env.FORGES_GITHUB_BASE_URL;
  const piSections = {};
  await piTools.handlers.get("before_agent_start")(
    { systemPrompt: "", systemPromptOptions: { sections: piSections } },
    { cwd: localMergeArgs.cwd },
  );
  assert.match(piSections.forges_repository, /origin: agntn\/forges on GitHub/);
  const ompPrompt = await ompTools.handlers.get("before_agent_start")(
    { systemPrompt: ["base"] },
    { cwd: localMergeArgs.cwd },
  );
  assert.match(ompPrompt.systemPrompt.at(-1), /^<forges_repository>\n[^]*agntn\/forges/);
  process.env.FORGES_GITHUB_BASE_URL = brokenBaseUrl;
  assertNotLoaded(executors, "the repository section must not load the executors");
  await assertPackedMcpServer(packageRoot);
  for (const tools of [piTools, ompTools]) {
    const answer = await requireTool(tools, "forges_local_merge_verify").execute(
      "local",
      localMergeArgs,
      undefined,
      undefined,
      {},
    );
    assert.equal(answer.details.platform, "local");
    assert.equal(answer.details.result.pathsMatch, false);
    assert.equal(answer.details.result.mergeReachable, false);
    const inspection = await requireTool(tools, "forges_local_inspect").execute(
      "inspect",
      {
        cwd: localMergeArgs.cwd,
        paths: ["file.txt"],
        historyLimit: 1,
        filesOffset: 0,
        filesLimit: 1,
      },
      undefined,
      undefined,
      {},
    );
    assert.equal(inspection.details.platform, "local");
    assert.deepEqual(inspection.details.result.trackedFiles, ["file.txt"]);
    assert.equal(inspection.details.result.nextFilesOffset, null);
    const exhausted = await requireTool(tools, "forges_local_inspect").execute(
      "inspect-next",
      { cwd: localMergeArgs.cwd, paths: ["file.txt"], filesOffset: 1, filesLimit: 1 },
      undefined,
      undefined,
      {},
    );
    assert.deepEqual(exhausted.details.result.trackedFiles, []);
    assert.deepEqual(inspection.details.result.status, []);
    assert.equal(inspection.details.result.commits.length, 1);
    assert.equal(inspection.details.result.commits[0].subject, "after");
    assert.deepEqual(JSON.parse(inspection.content[0].text), inspection.details);
  }
  assertNotLoaded(anyProvider, "local extension calls must not load a provider");
  await assertDistributionFallback(piTool);
  await assertDistributionFallback(ompTool);
  await assertCheckoutBin();
  await assertProtocolEras();
  await assertPackedCommitSearch(piTools, ompTools);
  await assertPackedPrSearch(piTools, ompTools);
  await assertPackedCursorOrigin();
  await assertPackedIssueSearch(piTools, ompTools);
  await assert.rejects(assertPackedCommitSearch(piTools, ompTools, join(packageRoot, "missing")), {
    code: "ERR_MODULE_NOT_FOUND",
  });
} finally {
  for (const [key, value] of originalEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(temporaryRoot, { recursive: true, force: true });
}

console.log(
  `Packed Pi and OMP extensions loaded dist/tool-operations.mjs on first call; packed dist/mcp.mjs served ${expectedToolNames.length} tools before loading them; forges --help stayed off the MCP SDK and a generated command answered; the checkout's dist/cli.mjs served mcp from src/`,
);
