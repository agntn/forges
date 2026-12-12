import { describe, expect, it, vi } from "vite-plus/test";
import { CursorOriginProvider } from "../src/cursor-origin.ts";

const repo = { owner: "acme", repo: "rocket" };
const pull = { ...repo, number: 7 };
const sha = "abcd".repeat(10);
const root = "https://api.cursor.com/v1/origin/repos/acme/rocket";
const since = "2026-01-01T00:00:00.000Z";

function serve(...data: unknown[]) {
  const fetch = vi.fn(async (_input: string, _init?: RequestInit) => Response.json(data.shift()));
  const provider = new CursorOriginProvider({
    token: () => `token${fetch.mock.calls.length}`,
    fetch,
  });
  return { provider, fetch };
}

describe("Cursor Origin", () => {
  it("uses the API host and asks for a fresh bearer on each request", async () => {
    const response = {
      id: "repo_1",
      name: repo.repo,
      owner: { slug: repo.owner },
      defaultBranch: "main",
      visibility: "private",
      cloneUrl: "https://origin.cursor.com/git/acme/rocket.git",
    };
    const { provider, fetch } = serve(response, response);
    await expect(provider.repos.get(repo)).resolves.toMatchObject({
      fullName: "acme/rocket",
      private: true,
      cloneUrl: response.cloneUrl,
      defaultBranch: "main",
    });
    await provider.repos.get(repo);
    expect(
      fetch.mock.calls.map(([url, init]) => [url, new Headers(init?.headers).get("authorization")]),
    ).toEqual([
      [root, "Bearer token0"],
      [root, "Bearer token1"],
    ]);
  });

  it("keeps the branch and date when following an opaque commit token", async () => {
    const { provider, fetch } = serve(
      { commits: [{ sha, commit: { message: "first" } }], nextPageToken: "a+/=" },
      { commits: [] },
    );
    const options = { ref: "topic/test", since, perPage: 1 };
    const first = await provider.commits.list(repo, options);
    expect(first.items).toMatchObject([{ sha, message: "first" }]);
    const next = await provider.commits.list(repo, { ...options, cursor: first.nextCursor });
    expect(next.nextCursor).toBeUndefined();
    const url = new URL(fetch.mock.calls[1]![0]);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      sha: options.ref,
      since,
      pageSize: "1",
      pageToken: "a+/=",
    });
  });

  it("reads a nested file at the commit, not at the subtree SHA", async () => {
    const tree = { tree: [{ path: "src", type: "tree", sha: "tree1" }] };
    const files = { tree: [{ path: "a.ts", type: "blob", size: 2, sha: "blob1" }] };
    const { provider, fetch } = serve(
      { sha },
      tree,
      files,
      { path: "src/a.ts", content: "b2s=" },
      tree,
      files,
    );
    await expect(provider.repos.readContents(repo, { path: "src/a.ts" })).resolves.toMatchObject({
      type: "file",
      sha,
      content: "ok",
    });
    expect(fetch.mock.calls[2]?.[0]).toBe(`${root}/git/trees/tree1`);
    expect(new URL(fetch.mock.calls[3]![0]).searchParams.get("ref")).toBe(sha);
    await expect(
      provider.repos.readContents(repo, { path: "src", ref: sha }),
    ).resolves.toMatchObject({
      type: "directory",
      entries: [{ path: "src/a.ts", name: "a.ts", size: 2 }],
    });
  });

  it("distinguishes a capped directory from a missing file", async () => {
    const partial = { tree: [{ path: "a", type: "blob" }], truncated: true };
    const { provider } = serve(partial, partial, partial, partial, { tree: [] });
    await expect(provider.repos.readContents(repo, { ref: sha, path: "" })).resolves.toMatchObject({
      entries: [{ path: "a" }],
      entriesComplete: null,
    });
    for (const path of ["b", "src/b"]) {
      await expect(provider.repos.readContents(repo, { ref: sha, path })).rejects.toMatchObject({
        status: 422,
      });
    }
    await expect(
      provider.repos.searchFile(repo, { ref: sha, path: "b", query: "needle" }),
    ).resolves.toMatchObject({ sha, complete: false, skipped: "unreadable" });
    await expect(provider.repos.readContents(repo, { ref: sha, path: "b" })).rejects.toMatchObject({
      status: 404,
    });
  });

  it("pages the single array of matching refs", async () => {
    const tags = [
      { ref: "refs/tags/v2", object: { type: "commit", sha } },
      { ref: "refs/tags/v1", object: { type: "tag", sha: "abc" } },
    ];
    const { provider, fetch } = serve(tags, tags, { object: { type: "commit", sha } });
    const first = await provider.repos.listTags(repo, { perPage: 1 });
    expect(first.items).toEqual([{ name: "v2", sha }]);
    const last = await provider.repos.listTags(repo, { perPage: 1, cursor: first.nextCursor });
    expect(last.items).toEqual([{ name: "v1", sha }]);
    expect(fetch.mock.calls[2]?.[0]).toBe(`${root}/git/tags/abc`);
    expect(last.nextCursor).toBeUndefined();
  });

  it("does not pass a tree off as a commit or follow a tag cycle", async () => {
    const object = { type: "tag", sha };
    const { provider } = serve(
      [{ ref: "refs/tags/tree", object: { type: "tree", sha } }],
      [{ ref: "refs/tags/loop", object }],
      { object },
    );
    expect((await provider.repos.listTags(repo)).items).toEqual([{ name: "tree", sha: null }]);
    await expect(provider.repos.listTags(repo)).rejects.toMatchObject({ status: 502 });
  });

  it("maps string pull numbers, branches and a merged head", async () => {
    const { provider } = serve({
      pullRequests: [
        {
          number: "7",
          title: "ship",
          merged: true,
          mergeCommitSha: sha,
          head: { ref: "topic", sha },
          base: { ref: "main" },
          author: { user: { handle: "alice" } },
        },
      ],
    });
    const page = await provider.pullRequests.list(repo, { state: "all" });
    expect(page.items).toMatchObject([
      {
        number: 7,
        merged: true,
        sourceBranch: "topic",
        targetBranch: "main",
        headSha: sha,
        mergeCommitSha: sha,
        author: { login: "alice" },
      },
    ]);
  });

  it("pages comments and reviews together by time", async () => {
    const comments = {
      comments: Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, createdAt: since })),
      nextPageToken: "more",
    };
    const rest = { comments: [{ id: "c30", createdAt: since }] };
    const reviews = {
      reviews: [{ id: "r", submittedAt: "2026-01-02T00:00:00Z", verdict: "approve" }],
    };
    const { provider } = serve(comments, reviews, rest, comments, reviews, rest);
    const first = await provider.pullRequests.listEvents(pull, { perPage: 30 });
    expect(first.items.map(({ id }) => id)).toEqual(comments.comments.map(({ id }) => id));
    const last = await provider.pullRequests.listEvents(pull, {
      perPage: 30,
      cursor: first.nextCursor,
    });
    expect(last.items).toMatchObject([{ id: "c30" }, { id: "r" }]);
    expect(last.nextCursor).toBeUndefined();
  });

  it("refuses unsupported reads and filters without contacting Origin", async () => {
    const { provider, fetch } = serve();
    for (const call of [
      () => provider.issues.list(repo),
      () => provider.issues.get(pull),
      () => provider.issues.listEvents(pull),
      () => provider.issues.create(repo, { title: "new" }),
      () => provider.issues.listComments(pull),
      () => provider.threads.list(pull),
      () => provider.users.authenticated(),
      () => provider.repos.list("acme"),
      () => provider.releases.list(repo),
      () => provider.ciRuns.list(repo),
      () => provider.pullRequests.listComments(pull, { since }),
      () => provider.commits.list(repo, { until: since }),
      () => provider.commits.list(repo, { path: "src" }),
    ])
      await expect(call()).rejects.toMatchObject({ status: 501, platform: "cursor-origin" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requires an Origin token for reads", async () => {
    const { fetch } = serve();
    await expect(new CursorOriginProvider({ fetch }).repos.get(repo)).rejects.toMatchObject({
      status: 401,
      platform: "cursor-origin",
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});
