import { describe, expect, it, vi } from "vite-plus/test";
import { createProvider } from "../src/index.ts";

const repo = { owner: "org", repo: "demo" };
const branch = "release/20%";
const path = "/repos/org/demo/branches/release%2F20%25";
const rules = "/repos/org/demo/rules/branches/release%2F20%25";
const next = `<https://api.github.com${rules}?per_page=100&page=2>; rel="next"`;
const summary = {
  name: branch,
  protected: true,
  protection: {
    enabled: true,
    required_status_checks: {
      contexts: ["build"],
      checks: [{ context: "build", app_id: 15368 }],
    },
  },
};
const classic = {
  required_status_checks: { contexts: ["license"] },
  required_pull_request_reviews: { required_approving_review_count: 2 },
};
const approval = (count: number) => ({
  type: "pull_request",
  parameters: { required_approving_review_count: count },
});
const firstPage = [approval(1), ...Array.from({ length: 99 }, () => ({ type: "deletion" }))];

async function read(routes: (url: URL) => Response, token = "token") {
  const github = await createProvider("github", {
    token,
    fetch: async (input) => routes(new URL(input)),
  });
  return github.repos.getBranchRequirements(repo, { branch });
}

describe("GitHub branch requirements", () => {
  it("takes the highest approval count and keeps different apps behind one check name", async () => {
    const result = await read((url) => {
      if (url.pathname === path) return Response.json(summary);
      if (url.pathname === `${path}/protection`) {
        return Response.json({
          ...classic,
          required_status_checks: summary.protection.required_status_checks,
        });
      }
      if (url.pathname !== rules) throw new Error(url.pathname);
      if (url.searchParams.get("page") === "2") {
        return Response.json([
          approval(3),
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [
                { context: "build", integration_id: 15368 },
                { context: "build", integration_id: 42 },
                { context: "never started" },
              ],
            },
          },
        ]);
      }
      return Response.json(firstPage, { headers: { link: next } });
    });
    expect(result).toEqual({
      branch,
      requiredChecks: [
        { name: "build", appId: "15368" },
        { name: "build", appId: "42" },
        { name: "never started", appId: null },
      ],
      requiredWorkflows: [],
      requiredApprovals: 3,
      unavailable: [],
    });
  });

  it("lists required workflows separately even when no status check is named", async () => {
    const file = { repository_id: 42, path: ".github/workflows/ci.yml" };
    const pinned = { ...file, sha: "a".repeat(40) };
    const other = { ...file, repository_id: 7, ref: "refs/heads/main" };
    const result = await read(({ pathname }) => {
      if (pathname === path) return Response.json({ name: branch, protected: false });
      if (pathname !== rules) throw new Error(pathname);
      return Response.json([
        { type: "workflows", parameters: { workflows: [file, pinned] } },
        { type: "workflows", parameters: { workflows: [pinned, other] } },
      ]);
    });
    expect(result).toEqual({
      branch,
      requiredChecks: [],
      requiredWorkflows: [
        { repositoryId: "42", path: file.path, ref: null, sha: null },
        { repositoryId: "42", path: file.path, ref: null, sha: pinned.sha },
        { repositoryId: "7", path: file.path, ref: other.ref, sha: null },
      ],
      requiredApprovals: 0,
      unavailable: [],
    });
  });

  it.each([null, 2])("keeps checks when classic reviews omit the count (minimum %s)", async (n) => {
    const result = await read(({ pathname }) => {
      if (pathname === path) return Response.json(summary);
      if (pathname === rules) return Response.json(n === null ? [] : [approval(n)]);
      return Response.json({
        ...classic,
        required_pull_request_reviews: {
          dismiss_stale_reviews: false,
          require_code_owner_reviews: true,
        },
      });
    });
    expect(result).toEqual({
      branch,
      requiredChecks: [{ name: "license", appId: null }],
      requiredWorkflows: [],
      requiredApprovals: n,
      unavailable: ["branchProtection"],
    });
  });

  it.each(["workflows", "required_status_checks", "pull_request"])(
    "keeps the visible minimum when %s rules omit their parameters",
    async (type) => {
      const result = await read(({ pathname }) => {
        if (pathname === path) return Response.json(summary);
        if (pathname !== rules) return Response.json(classic);
        return Response.json([{ type }, { type }, approval(3)]);
      });
      expect(result).toEqual({
        branch,
        requiredChecks: [{ name: "license", appId: null }],
        requiredWorkflows: [],
        requiredApprovals: 3,
        unavailable: ["rulesets"],
      });
    },
  );

  it("keeps classic checks and approvals when the rulesets are private", async () => {
    const result = await read(({ pathname }) => {
      if (pathname === path) return Response.json(summary);
      if (pathname === rules) return Response.json({ message: "Forbidden" }, { status: 403 });
      return Response.json(classic);
    });
    expect(result).toEqual({
      branch,
      requiredChecks: [{ name: "license", appId: null }],
      requiredWorkflows: [],
      requiredApprovals: 2,
      unavailable: ["rulesets"],
    });
  });

  it.each([403, 404])(
    "keeps the public checks when classic protection returns %i",
    async (status) => {
      const result = await read(({ pathname }) => {
        if (pathname === path) return Response.json(summary);
        if (pathname === rules) return Response.json([]);
        return Response.json({ message: "Not Found" }, { status });
      });
      expect(result).toEqual({
        branch,
        requiredChecks: [{ name: "build", appId: "15368" }],
        requiredWorkflows: [],
        requiredApprovals: null,
        unavailable: ["branchProtection"],
      });
    },
  );

  it("keeps the visible minimum when neither source can be read in full", async () => {
    const result = await read((url) => {
      if (url.pathname === path) return Response.json(summary);
      if (url.pathname !== rules) throw new Error(url.pathname);
      if (url.searchParams.get("page") === "2") return new Response(null, { status: 404 });
      return Response.json(firstPage, { headers: { link: next } });
    }, "");
    expect(result).toEqual({
      branch,
      requiredChecks: [{ name: "build", appId: "15368" }],
      requiredWorkflows: [],
      requiredApprovals: 1,
      unavailable: ["branchProtection", "rulesets"],
    });
  });

  it("keeps a stricter classic rule and any checks named only by context", async () => {
    const result = await read(({ pathname }) => {
      if (pathname === path) return Response.json(summary);
      if (pathname === rules) return Response.json([approval(1)]);
      return Response.json({
        ...classic,
        required_status_checks: {
          contexts: ["build", "license"],
          checks: [{ context: "build", app_id: 15368 }],
        },
      });
    });
    expect(result).toEqual({
      branch,
      requiredChecks: [
        { name: "build", appId: "15368" },
        { name: "license", appId: null },
      ],
      requiredWorkflows: [],
      requiredApprovals: 2,
      unavailable: [],
    });
  });

  it("reads matching rules even when classic protection is off", async () => {
    const result = await read(({ pathname }) => {
      if (pathname === path) return Response.json({ ...summary, protection: { enabled: false } });
      if (pathname === rules) return Response.json([approval(1)]);
      throw new Error(pathname);
    });
    expect(result).toEqual({
      branch,
      requiredChecks: [],
      requiredWorkflows: [],
      requiredApprovals: 1,
      unavailable: [],
    });
  });

  it("reports zero when an unprotected branch has no matching rules", async () => {
    const result = await read(({ pathname }) => {
      if (pathname === path) return Response.json({ name: branch, protected: false });
      if (pathname === rules) return Response.json([]);
      throw new Error(pathname);
    });
    expect(result).toEqual({
      branch,
      requiredChecks: [],
      requiredWorkflows: [],
      requiredApprovals: 0,
      unavailable: [],
    });
  });

  it("doesn't silently stop on a repeated rules page", async () => {
    let pages = 0;
    await expect(
      read(({ pathname }) => {
        if (pathname === path) return Response.json({ name: branch, protected: false });
        if (++pages > 2) throw new Error("Requested the second page again");
        return Response.json(firstPage, { headers: { link: next } });
      }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it("distinguishes no requirements from a generic 404", async () => {
    const result = await read(({ pathname }) => {
      if (pathname === path) return Response.json({ name: branch, protected: true });
      if (pathname === rules) return Response.json([]);
      return Response.json({ message: "Branch not protected" }, { status: 404 });
    });
    expect(result).toEqual({
      branch,
      requiredChecks: [],
      requiredWorkflows: [],
      requiredApprovals: 0,
      unavailable: [],
    });
  });

  it("rejects a missing branch even though the rules route would return an empty list", async () => {
    await expect(
      read(({ pathname }) =>
        pathname === rules ? Response.json([]) : new Response(null, { status: 404 }),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("never combines a renamed branch with rules for its old name", async () => {
    await expect(
      read(() => Response.json({ name: "new", protected: false })),
    ).rejects.toMatchObject({ status: 404 });
  });

  it.each([
    { status: 403, message: "API rate limit exceeded", expected: 429 },
    { status: 401, message: "Bad credentials", expected: 401 },
  ])("doesn't disguise $message as missing permissions", async ({ status, message, expected }) => {
    await expect(
      read(({ pathname }) => {
        if (pathname === path) return Response.json(summary);
        if (pathname === rules) return Response.json([]);
        return Response.json({ message }, { status });
      }),
    ).rejects.toMatchObject({ status: expected, platform: "github" });
  });

  it.each([
    { type: "pull_request", parameters: { required_approving_review_count: -1 } },
    { type: "required_status_checks", parameters: { required_status_checks: false } },
    { type: "workflows", parameters: { workflows: [{ path: "ci.yml" }] } },
  ])("rejects malformed $type parameters", async (rule) => {
    await expect(
      read(({ pathname }) => {
        if (pathname === path) return Response.json({ name: branch, protected: false });
        return Response.json([rule]);
      }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it("refuses an invalid branch and unsupported providers before sending a request", async () => {
    const fetch = vi.fn();
    const github = await createProvider("github", { token: "", fetch });
    const gitlab = await createProvider("gitlab", { token: "", fetch });
    await expect(
      github.repos.getBranchRequirements(repo, { branch: "../main" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(gitlab.repos.getBranchRequirements(repo, { branch })).rejects.toMatchObject({
      status: 501,
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});
