import { describe, expect, it, vi } from "vite-plus/test";
import { SourcehutProvider } from "../src/sourcehut.ts";

const repo = { owner: "~alice", repo: "demo" };
const owner = { id: 2, canonicalName: repo.owner, username: "alice" };
const issue = { ...repo, number: 7 };
const sha = "abcd".repeat(10);

function serve(...data: unknown[]) {
  const fetch = vi.fn(async (_input: string, _init?: RequestInit) =>
    Response.json({ data: data.shift() }),
  );
  const provider = new SourcehutProvider({ token: "test", fetch });
  return { provider, fetch };
}

describe("SourceHut services", () => {
  it("crosses a page of tags to reach the next branch", async () => {
    const HEAD = { name: "refs/heads/trunk" };
    const { provider, fetch } = serve(
      {
        user: {
          repository: { HEAD, references: { results: [{ name: "refs/tags/v1" }], cursor: "b2" } },
        },
      },
      {
        user: { repository: { HEAD, references: { results: [{ name: HEAD.name, target: sha }] } } },
      },
    );
    await expect(provider.repos.listBranches(repo, { perPage: 5 })).rejects.toMatchObject({
      status: 501,
    });
    expect(fetch).not.toHaveBeenCalled();
    const first = await provider.repos.listBranches(repo);
    expect(first).toEqual({ items: [], incomplete: true, nextCursor: expect.any(String) });
    await expect(provider.repos.listBranches(repo, { cursor: first.nextCursor })).resolves.toEqual({
      items: [{ name: "trunk", sha, isDefault: true, isProtected: null }],
      incomplete: false,
    });
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body)).variables.cursor).toBe("b2");
  });

  it("uses the public instance for an empty base URL", async () => {
    const { fetch } = serve({ me: owner });
    await new SourcehutProvider({ baseURL: "", token: "test", fetch }).users.authenticated();
    expect(fetch.mock.calls[0]?.[0]).toBe("https://meta.sr.ht/query");
  });

  it("routes each GraphQL read to its service and renews the bearer", async () => {
    const { fetch } = serve(
      {
        user: {
          repository: {
            id: 13,
            owner,
            name: "demo",
            visibility: "PUBLIC",
            HEAD: { name: "refs/heads/main" },
          },
        },
      },
      { me: owner },
      { job: { id: 9, owner, tasks: [{ id: 3, name: "compile", status: "SUCCESS" }] } },
    );
    const provider = new SourcehutProvider({
      baseURL: "https://hut.example/",
      token: () => `token${fetch.mock.calls.length}`,
      fetch,
    });
    await expect(provider.repos.get(repo)).resolves.toMatchObject({
      id: "13",
      fullName: "~alice/demo",
      defaultBranch: "main",
      url: "https://git.hut.example/~alice/demo",
    });
    await expect(provider.users.authenticated()).resolves.toMatchObject({ login: "~alice" });
    await expect(provider.ciRuns.listJobs(repo, { runId: "9" })).resolves.toMatchObject({
      items: [{ id: "3", name: "compile", runId: "9" }],
    });
    expect(
      fetch.mock.calls.map(([url, init]) => [url, new Headers(init?.headers).get("authorization")]),
    ).toEqual([
      ["https://git.hut.example/query", "Bearer token0"],
      ["https://meta.hut.example/query", "Bearer token1"],
      ["https://builds.hut.example/query", "Bearer token2"],
    ]);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      variables: { owner: "alice", name: "demo" },
    });
  });

  it("keeps a ticket separate from a patchset with the same number", async () => {
    const thread = { id: 7, subject: "Fix", submitter: owner };
    const list = { owner, name: "demo" };
    const { provider, fetch } = serve(
      {
        user: {
          tracker: {
            ticket: { ...thread, tracker: list, labels: [], assignees: [], status: "REPORTED" },
          },
        },
      },
      { patchset: { ...thread, list, status: "APPLIED" } },
    );
    await expect(provider.issues.get(issue)).resolves.toMatchObject({
      state: "open",
      url: "https://todo.sr.ht/~alice/demo/7",
    });
    await expect(provider.pullRequests.get(issue)).resolves.toMatchObject({
      merged: true,
      url: "https://lists.sr.ht/~alice/demo/patches/7",
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://todo.sr.ht/query",
      "https://lists.sr.ht/query",
    ]);
  });

  it("continues a repository search without counting matching lines as files", async () => {
    const { provider, fetch } = serve(
      {
        user: {
          repository: {
            codeSearch: {
              totalMatches: 6,
              cursor: "second",
              results: [{ name: "a b", lines: [] }],
            },
          },
        },
      },
      {
        user: {
          repository: {
            codeSearch: { totalMatches: 6, cursor: null, results: [{ name: "c", lines: [] }] },
          },
        },
      },
    );
    const page = await provider.code.search("term", repo);
    expect(page.items).toEqual([
      {
        repository: "~alice/demo",
        path: "a b",
        url: "https://git.sr.ht/~alice/demo/tree/HEAD/item/a%20b",
      },
    ]);
    expect(page.totalCount).toBeUndefined();
    const next = await provider.code.search("term", { ...repo, cursor: page.nextCursor });
    expect(next.items[0]?.path).toBe("c");
    expect(next.nextCursor).toBeUndefined();
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({
      variables: { cursor: "second", query: "term" },
    });
  });

  it("finds a file on the second tree page at the resolved commit", async () => {
    const root = (entries: unknown) => ({
      user: { repository: { revparse_single: { tree: { entries } } } },
    });
    const { provider, fetch } = serve(
      { user: { repository: { revparse_single: { id: sha } } } },
      root({ cursor: "more", results: [{ name: "a", mode: 0o040000, object: { type: "TREE" } }] }),
      root({
        cursor: null,
        results: [{ name: "b", mode: 0o100644, object: { type: "BLOB", size: 2 } }],
      }),
      { user: { repository: { path: { object: { type: "BLOB", size: 2, text: "ok" } } } } },
    );
    await expect(provider.repos.readContents(repo, { path: "b" })).resolves.toMatchObject({
      type: "file",
      sha,
      content: "ok",
    });
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toMatchObject({
      variables: { cursor: "more", revspec: sha },
    });
  });

  it("refuses unsupported operations before a preliminary read", async () => {
    const { provider, fetch } = serve();
    for (const call of [
      () => provider.ciRuns.list(repo),
      () => provider.commits.listChecks(repo, { ref: "main" }),
      () => provider.code.search("term"),
      () => provider.threads.list(issue),
      () => provider.issues.deleteComment(issue, { commentId: "3" }),
      () => provider.releases.update(repo, { tag: "v1", name: "new" }),
      () => provider.issues.create(repo, { title: "new" }),
    ])
      await expect(call()).rejects.toMatchObject({ status: 501, platform: "sourcehut" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["path", "since", "until"])("does not silently ignore %s", async (field) => {
    const { provider, fetch } = serve();
    await expect(provider.commits.list(repo, { [field]: "2026-01-01" })).rejects.toMatchObject({
      status: 501,
      message: expect.stringContaining(field),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not send an empty bearer", async () => {
    const { fetch } = serve();
    await expect(new SourcehutProvider({ token: "", fetch }).repos.get(repo)).rejects.toMatchObject(
      { status: 401, platform: "sourcehut" },
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["http://hut.example", "https://git.hut.example", "https://hut.example/query"])(
    "rejects a non-root instance %s",
    (baseURL) => {
      expect(() => new SourcehutProvider({ baseURL })).toThrow(/instance root/);
    },
  );
});
