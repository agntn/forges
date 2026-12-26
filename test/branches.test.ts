import { describe, expect, it, vi } from "vite-plus/test";
import { createProvider } from "../src/index.ts";

const repo = { owner: "org", repo: "demo" };
const sha = "1".repeat(40);
const other = "2".repeat(40);
const path = "/repos/org/demo";
const next = `<https://api.github.com${path}/branches?per_page=1&page=2>; rel="next"`;

describe("repository branches", () => {
  it("reads the current default on a later page even when two heads share a SHA", async () => {
    let current = "stable";
    const github = await createProvider("github", {
      token: "",
      fetch: async (input) => {
        const url = new URL(input);
        if (url.pathname === path)
          return Response.json({ full_name: "org/demo", default_branch: current });
        if (url.pathname !== `${path}/branches` || url.searchParams.get("per_page") !== "1") {
          return new Response(null, { status: 404 });
        }
        if (url.searchParams.get("page") === "2") {
          return Response.json([{ name: "trunk", commit: { sha }, protected: true }]);
        }
        return Response.json([{ name: "main", commit: { sha }, protected: false }], {
          headers: { link: next },
        });
      },
    });
    const first = await github.repos.listBranches(repo, { perPage: 1 });
    expect(first).toEqual({
      items: [{ name: "main", sha, isDefault: false, isProtected: false }],
      incomplete: true,
      nextCursor: expect.any(String),
    });
    current = "trunk";
    await expect(
      github.repos.listBranches(repo, { perPage: 1, cursor: first.nextCursor }),
    ).resolves.toEqual({
      items: [{ name: "trunk", sha, isDefault: true, isProtected: true }],
      incomplete: false,
    });
  });

  it("doesn't claim 200 branches when GitHub only promised a second page", async () => {
    const github = await createProvider("github", {
      token: "",
      fetch: async (url) =>
        new URL(url).pathname === path
          ? Response.json({ full_name: "org/demo", default_branch: "main" })
          : Response.json([{ name: "main", commit: { sha } }], {
              headers: {
                link: ["next", "last"]
                  .map(
                    (rel) =>
                      `<https://api.github.com${path}/branches?per_page=100&page=2>; rel="${rel}"`,
                  )
                  .join(", "),
              },
            }),
    });
    const first = await github.repos.listBranches(repo, { perPage: 100 });
    expect(first.nextCursor).toBeDefined();
    expect(first.totalCount).toBeUndefined();
  });

  it("keeps the cursor, not the unfiltered total, across a case-sensitive prefix miss", async () => {
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === path) return Response.json({ full_name: "org/demo" });
      if (url.searchParams.get("page") === "2") {
        return Response.json([{ name: "fix/a", commit: { sha: other } }], {
          headers: { "x-total-count": "2" },
        });
      }
      return Response.json([{ name: "Fix/a", commit: { sha } }], {
        headers: { link: next, "x-total-count": "2" },
      });
    });
    const github = await createProvider("github", { token: "", fetch });
    const options = { prefix: "fix/", perPage: 1 };
    const first = await github.repos.listBranches(repo, options);
    expect(first).toEqual({ items: [], incomplete: true, nextCursor: expect.any(String) });
    const continuation = { ...options, cursor: first.nextCursor };
    await expect(
      github.repos.listBranches(repo, { ...continuation, prefix: "Fix/" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      github.repos.listBranches(repo, { ...continuation, perPage: 2 }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      github.repos.listBranches({ ...repo, repo: "fork" }, continuation),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      github.repos.listTags(repo, { cursor: first.nextCursor, perPage: 1 }),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(github.repos.listBranches(repo, continuation)).resolves.toEqual({
      items: [{ name: "fix/a", sha: other, isDefault: null, isProtected: null }],
      incomplete: false,
    });
  });

  it.each([
    { "x-next-page": "2" },
    { link: '</api/v4/projects/8/repository/branches?page=2&per_page=1>; rel="next"' },
  ])("continues a nested GitLab project with only %o", async (headers) => {
    const project = { owner: "org/sub", repo: "demo" };
    const gitlab = await createProvider("gitlab", {
      token: "",
      fetch: async (input) => {
        const url = new URL(input);
        if (url.pathname !== "/api/v4/projects/org%2Fsub%2Fdemo/repository/branches") {
          return Response.json({ message: "no project" }, { status: 404 });
        }
        if (url.searchParams.get("page") === "2") {
          return Response.json([{ name: "trunk", commit: { id: other }, default: true }]);
        }
        return Response.json([{ name: "main", commit: { id: sha }, default: false }], { headers });
      },
    });
    const options = { perPage: 1, prefix: "tr" };
    const first = await gitlab.repos.listBranches(project, options);
    expect(first).toEqual({ items: [], nextCursor: expect.any(String), incomplete: true });
    await expect(
      gitlab.repos.listBranches(project, { ...options, cursor: first.nextCursor }),
    ).resolves.toEqual({
      items: [{ name: "trunk", sha: other, isDefault: true, isProtected: null }],
      incomplete: false,
    });
  });

  it("reports a short GitLab listing without a continuation and uses both row flags", async () => {
    const fetch = vi.fn(async () =>
      Response.json(
        [
          { name: "dev", commit: { id: sha }, default: true, protected: false },
          { name: "release", commit: { id: other }, default: false, protected: true },
        ],
        { headers: { "x-total": "3" } },
      ),
    );
    const gitlab = await createProvider("gitlab", { token: "", fetch });
    await expect(gitlab.repos.listBranches(repo)).resolves.toEqual({
      items: [
        { name: "dev", sha, isDefault: true, isProtected: false },
        { name: "release", sha: other, isDefault: false, isProtected: true },
      ],
      incomplete: true,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps a branch cursor on the same GitLab installation, not just the same host", async () => {
    const fetch = vi.fn(async () => Response.json([], { headers: { "x-next-page": "2" } }));
    const open = (path: string) =>
      createProvider("gitlab", { baseURL: `https://git.example.org/${path}`, token: "", fetch });
    const first = await (await open("alpha")).repos.listBranches(repo);
    const beta = await open("beta");
    await expect(beta.repos.listBranches(repo, { cursor: first.nextCursor })).rejects.toMatchObject(
      {
        status: 400,
      },
    );
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("reports a missing GitLab continuation even after the first page", async () => {
    const gitlab = await createProvider("gitlab", {
      token: "",
      fetch: async (input) => {
        const page = new URL(input).searchParams.get("page");
        return Response.json([{ name: `release/${page}`, commit: { id: sha }, default: false }], {
          headers: { "x-total": "3", "x-per-page": "1", "x-next-page": page === "1" ? "2" : "" },
        });
      },
    });
    const first = await gitlab.repos.listBranches(repo);
    await expect(gitlab.repos.listBranches(repo, { cursor: first.nextCursor })).resolves.toEqual({
      items: [{ name: "release/2", sha, isDefault: false, isProtected: null }],
      incomplete: true,
    });
  });

  it("doesn't turn a missing head or an omitted default into a guess on Gitea", async () => {
    const gitea = await createProvider("gitea", {
      token: "",
      fetch: async (url) =>
        new URL(url).pathname.endsWith("/branches")
          ? Response.json([{ name: "main", protected: false }])
          : Response.json({ full_name: "org/demo", name: "demo", owner: { login: "org" } }),
    });
    await expect(gitea.repos.listBranches(repo)).resolves.toEqual({
      items: [{ name: "main", sha: null, isDefault: null, isProtected: false }],
      incomplete: false,
    });
  });

  it("propagates a failed branch read instead of returning an empty repository", async () => {
    const github = await createProvider("github", {
      token: "",
      fetch: async () => Response.json({ message: "Not Found" }, { status: 404 }),
    });
    await expect(github.repos.listBranches(repo)).rejects.toMatchObject({
      platform: "github",
      status: 404,
    });
  });

  it("refuses an invalid prefix or page size before reading any refs", async () => {
    const fetch = vi.fn();
    const github = await createProvider("github", { token: "", fetch });
    for (const options of [
      { prefix: "" },
      { perPage: 0 },
      { perPage: 101 },
      { perPage: 1.5 },
      { perPage: 1, at: { page: 42 } },
    ]) {
      await expect(github.repos.listBranches(repo, options)).rejects.toMatchObject({ status: 400 });
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});
