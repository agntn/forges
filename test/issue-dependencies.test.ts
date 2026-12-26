import { describe, expect, it, vi } from "vite-plus/test";
import { createProvider } from "../src/index.ts";

const issue = { owner: "org", repo: "app", number: 7 };
const blocker = { owner: "team", repo: "lib", number: 7 };
const path = "/repos/org/app/issues/7";
const other = "/repos/team/lib/issues/7";
const blockedBy = `${path}/dependencies/blocked_by`;
const next = `<https://api.github.com${blockedBy}?page=3&per_page=1>; rel="next"`;
const target = {
  id: 21,
  number: 7,
  title: "Ship it",
  state: "open",
  user: { login: "dev" },
  labels: [],
  created_at: "2026-10-14T20:19:26Z",
  updated_at: "2026-10-15T20:19:26Z",
  html_url: "https://github.com/org/app/issues/7",
  repository_url: "https://api.github.com/repos/org/app",
};
const dependency = {
  ...target,
  id: 5854994243,
  title: "Build it",
  html_url: "https://github.com/team/lib/issues/7",
  repository_url: "https://api.github.com/repos/team/lib",
};

describe("GitHub issue dependencies", () => {
  it("reads the count straight from the listing and keeps a closed blocker linked", async () => {
    const requests: string[] = [];
    const github = await createProvider("github", {
      token: "test",
      fetch: async (input) => {
        const route = new URL(input).pathname;
        requests.push(route);
        if (route === "/repos/org/app/issues") {
          return Response.json([
            { ...target, issue_dependencies_summary: { blocked_by: 1, total_blocked_by: 1 } },
            { ...target, id: 22, number: 8 },
          ]);
        }
        if (route === path) {
          return Response.json({
            ...target,
            issue_dependencies_summary: { blocked_by: 0, total_blocked_by: 1 },
          });
        }
        return Response.json([{ ...dependency, state: "closed" }]);
      },
    });
    const page = await github.issues.list({ owner: "org", repo: "app" });
    expect(page.items[0]?.openBlockers).toBe(1);
    expect(page.items[1]).not.toHaveProperty("openBlockers");
    expect(requests).toEqual(["/repos/org/app/issues"]);
    expect((await github.issues.get(issue)).openBlockers).toBe(0);
    const links = await github.issues.listDependencies(issue);
    expect(requests).toContain(blockedBy);
    expect(links.items).toMatchObject([
      { repository: "team/lib", number: 7, title: "Build it", state: "closed" },
    ]);
  });

  it("keeps directions separate, even when resuming at the page GitHub named", async () => {
    const github = await createProvider("github", {
      token: "test",
      fetch: async (input) => {
        const { pathname, searchParams } = new URL(input);
        if (pathname === path) return Response.json(target);
        if (pathname === `${path}/dependencies/blocking`) return Response.json([]);
        if (pathname !== blockedBy || searchParams.get("per_page") !== "1") {
          return new Response(null, { status: 404 });
        }
        return searchParams.get("page") === "3"
          ? Response.json([dependency])
          : Response.json([{ ...target, id: 22, number: 8 }], { headers: { link: next } });
      },
    });
    const { items, nextCursor } = await github.issues.listDependencies(issue, { perPage: 1 });
    expect(items[0]?.repository).toBe("org/app");
    const options = { cursor: nextCursor, perPage: 1 };
    await expect(
      github.issues.listDependencies(issue, { ...options, direction: "blocking" }),
    ).rejects.toMatchObject({ status: 400 });
    const second = await github.issues.listDependencies(issue, {
      ...options,
      direction: "blocked_by",
    });
    expect(second.items[0]?.repository).toBe("team/lib");
    expect(second.nextCursor).toBeUndefined();
    expect((await github.issues.listDependencies(issue, { direction: "blocking" })).items).toEqual(
      [],
    );
  });

  it("uses the other repository's REST id in the POST body and the DELETE path", async () => {
    const writes: unknown[] = [];
    let linked = false;
    const github = await createProvider("github", {
      token: "test",
      fetch: async (input, init) => {
        const route = new URL(input).pathname;
        if (route === other) return Response.json(dependency);
        if (init?.method === "POST" || init?.method === "DELETE") {
          writes.push([init.method, route, init.body]);
          linked = init.method === "POST";
        } else if (route === blockedBy) {
          return Response.json([{ ...dependency, state: "closed" }]);
        }
        return Response.json({
          ...target,
          issue_dependencies_summary: { blocked_by: 0, total_blocked_by: Number(linked) },
        });
      },
    });
    expect(await github.issues.get(blocker)).not.toHaveProperty("openBlockers");
    expect((await github.issues.addDependency(issue, blocker)).number).toBe(7);
    await expect(github.issues.addDependency(issue, blocker)).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining("already linked"),
    });
    expect((await github.issues.removeDependency(issue, blocker)).openBlockers).toBe(0);
    expect(writes).toEqual([
      ["POST", blockedBy, '{"issue_id":5854994243}'],
      ["DELETE", `${blockedBy}/5854994243`, undefined],
    ]);
  });

  it("returns the blocked issue even if both writes reply with the same-numbered blocker", async () => {
    let linked = false;
    const github = await createProvider("github", {
      token: "test",
      fetch: async (input, init) => {
        const route = new URL(input).pathname;
        if (route === path) {
          return Response.json({
            ...target,
            issue_dependencies_summary: {
              blocked_by: Number(linked),
              total_blocked_by: Number(linked),
            },
          });
        }
        if (init?.method === "POST" || init?.method === "DELETE") linked = init.method === "POST";
        return Response.json(dependency);
      },
    });
    expect(await github.issues.addDependency(issue, blocker)).toMatchObject({
      url: target.html_url,
      openBlockers: 1,
    });
    expect(await github.issues.removeDependency(issue, blocker)).toMatchObject({
      url: target.html_url,
      openBlockers: 0,
    });
  });

  it("distinguishes a failed read after a committed link from a failed write", async () => {
    let writes = 0;
    const github = await createProvider("github", {
      token: "test",
      fetch: async (input, init) => {
        if (init?.method === "DELETE") writes++;
        if (new URL(input).pathname !== path) return Response.json(dependency);
        return writes ? new Response(null, { status: 403 }) : Response.json(target);
      },
    });
    await expect(github.issues.removeDependency(issue, blocker)).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining("GitHub accepted the link change"),
    });
    expect(writes).toBe(1);
  });

  it.each(["linked", "other", "unreadable"])(
    "checks a concurrent add after a 422 without replaying it: %s",
    async (outcome) => {
      let writes = 0;
      const github = await createProvider("github", {
        token: "test",
        fetch: async (input, init) => {
          const route = new URL(input).pathname;
          if (route === other) return Response.json(dependency);
          if (route === path) return Response.json(target);
          if (init?.method === "POST") {
            writes++;
            return Response.json({ message: "Validation failed" }, { status: 422 });
          }
          if (!writes) return Response.json([]);
          if (outcome === "unreadable") return new Response(null, { status: 403 });
          return Response.json([outcome === "linked" ? dependency : { ...dependency, id: 123 }]);
        },
      });
      const result = github.issues.addDependency(issue, blocker);
      await expect(result).rejects.toMatchObject({
        status: 422,
        message: expect.stringContaining("Validation failed"),
      });
      if (outcome === "linked") await expect(result).rejects.toThrow("already linked as a blocker");
      if (outcome === "other") await expect(result).rejects.not.toThrow("already linked");
      if (outcome === "unreadable") await expect(result).rejects.toThrow("Check whether");
      expect(writes).toBe(1);
    },
  );

  it("finds a duplicate on a later page when the host omits the summary", async () => {
    const writes: string[] = [];
    const github = await createProvider("github", {
      token: "test",
      fetch: async (input, init) => {
        const { pathname, searchParams } = new URL(input);
        if (init?.method === "POST") writes.push(pathname);
        if (pathname === other) return Response.json(dependency);
        if (pathname === path) return Response.json(target);
        return searchParams.get("page") === "3"
          ? Response.json([dependency])
          : Response.json([{ ...dependency, id: 1 }], { headers: { link: next } });
      },
    });
    await expect(github.issues.addDependency(issue, blocker)).rejects.toThrow(/already linked/);
    expect(writes).toEqual([]);
  });

  it.each(["addDependency", "removeDependency"] as const)(
    "cancels %s between the lookups and the write",
    async (action) => {
      const controller = new AbortController();
      const writes: string[] = [];
      const github = await createProvider("github", {
        token: "test",
        fetch: async (input, init) => {
          if (init?.method === "POST" || init?.method === "DELETE") writes.push(input);
          const route = new URL(input).pathname;
          if (route === path) return Response.json(target);
          if (route === (action === "addDependency" ? blockedBy : other)) controller.abort();
          return Response.json(route === other ? dependency : []);
        },
      });
      await expect(
        github.issues[action](issue, { ...blocker, signal: controller.signal }),
      ).rejects.toThrow(/abort/i);
      expect(writes).toEqual([]);
    },
  );

  it("stops a self-link and an unknown direction before any request", async () => {
    const fetch = vi.fn(async () => Response.json(target));
    const github = await createProvider("github", { token: "test", fetch });
    await expect(github.issues.addDependency(issue, { ...issue, owner: "ORG" })).rejects.toThrow(
      /cannot block itself/,
    );
    await expect(
      github.issues.listDependencies(issue, { direction: "../comments" as never }),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([path, other])("won't link a pull request at %s", async (pull) => {
    const writes: string[] = [];
    const github = await createProvider("github", {
      token: "test",
      fetch: async (input, init) => {
        if (init?.method === "POST" || init?.method === "DELETE") writes.push(input);
        const route = new URL(input).pathname;
        if (route === pull) return Response.json({ ...target, pull_request: {} });
        return Response.json(route === path ? target : dependency);
      },
    });
    await expect(github.issues.addDependency(issue, blocker)).rejects.toThrow(/pull request/);
    await expect(github.issues.removeDependency(issue, blocker)).rejects.toThrow(/pull request/);
    expect(writes).toEqual([]);
  });

  it("distinguishes a missing dependency route from a missing issue", async () => {
    const github = await createProvider("github", {
      token: "test",
      baseURL: "https://gitbucket.example.com/api/v3",
      fetch: async (input) => {
        const route = new URL(input).pathname;
        if (route.endsWith(path)) return Response.json(target);
        if (route.endsWith("/repos/org/app")) return Response.json({});
        return new Response(null, { status: 404 });
      },
    });
    await expect(github.issues.listDependencies(issue)).rejects.toMatchObject({
      status: 501,
      message: expect.stringContaining("Issue dependencies"),
    });
    await expect(github.issues.listDependencies({ ...issue, number: 8 })).rejects.toMatchObject({
      status: 404,
    });
  });
});
