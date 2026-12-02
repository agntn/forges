/**
 * Gitea/Forgejo provider tests
 * Verifies API mapping, `limit` pagination param, and null-safe field handling
 */

import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import { GiteaProvider } from "../src/providers/gitea.ts";
import type { Provider } from "../src/provider.ts";
import { NotFoundError } from "../src/errors.ts";

// -- Mock HTTP layer --

const mockRawResponse = {
  data: [] as unknown[],
  headers: new Headers(),
  status: 200,
};

const mockClient = vi.fn().mockResolvedValue({});

function textStream(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

vi.mock("../src/http.ts", () => ({
  toFetchError: (error: unknown) => error,
  forgeFetch: vi.fn(),
  credentialScope: () => "test-scope",
  createForgeClient: vi.fn(() => mockClient),
  rawFetch: vi.fn(async (_client: unknown, _url: string, _opts?: unknown) => ({
    ...mockRawResponse,
  })),
}));

vi.mock("../src/cache.ts", () => ({
  cachedFetch: vi.fn(
    async (client: (...args: unknown[]) => unknown, url: string, opts?: unknown) =>
      opts ? client(url, opts) : client(url),
  ),
}));

vi.mock("forges/gitea", async () => {
  const { forgeOptions, sharedForge } = await import("./support/forge.ts");
  return {
    gitea: (options: unknown) => {
      forgeOptions.push(options);
      return sharedForge("gitea", "gitea.com");
    },
  };
});

vi.mock("forges/forgejo", async () => {
  const { forgeOptions, sharedForge } = await import("./support/forge.ts");
  return {
    forgejo: (options: unknown) => {
      forgeOptions.push(options);
      return sharedForge("forgejo", "codeberg.org");
    },
  };
});

// Import mocked modules to control them
import { rawFetch } from "../src/http.ts";
import { cachedFetch } from "../src/cache.ts";
import { cursorFor } from "./support/cursor.ts";
import {
  failing,
  forgeOptions,
  iterable,
  listing,
  raws,
  ownerRef,
  repoRef,
  sharedForge,
} from "./support/forge.ts";
import { FetchError } from "../src/errors.ts";

const forge = sharedForge("gitea", "gitea.com");

const mockedRawFetch = vi.mocked(rawFetch);
const mockedCachedFetch = vi.mocked(cachedFetch);

// -- Gitea API fixture data --

function giteaUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 42,
    login: "testuser",
    full_name: "Test User",
    email: "test@example.com",
    avatar_url: "https://gitea.com/avatars/42",
    is_admin: false,
    description: "Just testing",
    location: "Warsaw",
    website: "https://testuser.dev",
    followers_count: 2,
    following_count: 1,
    created: "2020-01-01T00:00:00Z",
    html_url: "https://gitea.com/testuser",
    ...overrides,
  };
}

function giteaOwner(overrides: Record<string, unknown> = {}) {
  return {
    login: "testowner",
    avatar_url: "https://gitea.com/avatars/1",
    ...overrides,
  };
}

function giteaRepo(overrides: Record<string, unknown> = {}) {
  return {
    id: 100,
    name: "test-repo",
    full_name: "testowner/test-repo",
    description: "A test repository",
    private: false,
    default_branch: "main",
    html_url: "https://gitea.com/testowner/test-repo",
    clone_url: "https://gitea.com/testowner/test-repo.git",
    fork: false,
    parent: null,
    permissions: { admin: false, push: false, pull: true },
    owner: giteaOwner(),
    ...overrides,
  };
}

function giteaCiRun(overrides: Record<string, unknown> = {}) {
  return {
    id: 400,
    path: "test.yml@refs/heads/main",
    event: "push",
    head_branch: "main",
    head_sha: "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38",
    status: "completed",
    conclusion: "cancelled",
    html_url: "https://gitea.com/testowner/test-repo/actions/runs/400",
    ...overrides,
  };
}

function giteaIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: 200,
    number: 1,
    title: "Test issue",
    body: "Issue body text",
    state: "open",
    labels: [{ id: 1, name: "bug" }],
    user: giteaUser(),
    assignees: [giteaUser({ login: "triager" })],
    created_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-01-02T00:00:00Z",
    html_url: "https://gitea.com/testowner/test-repo/issues/1",
    ...overrides,
  };
}

function giteaPullRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: 300,
    number: 5,
    title: "Test PR",
    body: "PR body text",
    state: "open",
    labels: [{ id: 2, name: "enhancement" }],
    user: giteaUser(),
    assignees: [giteaUser({ login: "maintainer" })],
    created_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-01-02T00:00:00Z",
    html_url: "https://gitea.com/testowner/test-repo/pulls/5",
    head: {
      ref: "feature-branch",
      label: "testowner:feature-branch",
      sha: "42190a2e08172b2d2e3f63f7b848231ec566b08f",
    },
    base: { ref: "main", label: "testowner:main" },
    merged: false,
    draft: false,
    merge_commit_sha: "not-a-landed-commit",
    mergeable: true,
    ...overrides,
  };
}

function giteaReviewComment(overrides: Record<string, unknown> = {}) {
  return {
    id: 11,
    body: "Please rename this",
    user: giteaUser(),
    html_url: "https://gitea.com/testowner/test-repo/pulls/5#issuecomment-11",
    created_at: "2024-01-03T00:00:00Z",
    path: "src/main.ts",
    position: 8,
    original_position: 8,
    resolver: null,
    ...overrides,
  };
}

function giteaComment(overrides: Record<string, unknown> = {}) {
  return {
    id: 21,
    body: "Same here on 1.22",
    user: giteaUser(),
    html_url: "https://gitea.com/testowner/test-repo/issues/1#issuecomment-21",
    issue_url: "https://gitea.com/testowner/test-repo/issues/1",
    pull_request_url: "",
    created_at: "2024-01-04T00:00:00Z",
    updated_at: "2024-01-04T01:00:00Z",
    ...overrides,
  };
}

function makeHeaders(extra: Record<string, string> = {}): Headers {
  return new Headers(extra);
}

function makeFetchError(status: number): FetchError {
  const error = new FetchError(`HTTP ${status}`);
  error.status = status;
  error.statusCode = status;
  error.response = Object.assign(new Response(null, { status }), { _data: undefined });
  return error;
}

function linkHeader(page: number, link: { limit: number; base?: string }): string {
  const { limit, base = "https://gitea.com/api/v1/users/testowner/repos" } = link;
  return `<${base}?page=${page}&limit=${limit}>; rel="next"`;
}

// -- Tests --

describe("Gitea Provider", () => {
  let provider: Provider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockedRawFetch.mockReset();
    mockedRawFetch.mockImplementation(async () => ({ ...mockRawResponse }));
    mockClient.mockReset();
    mockClient.mockResolvedValue({});
    mockedCachedFetch.mockReset();
    mockedCachedFetch.mockImplementation(async (client, { url, ...options }) =>
      Object.keys(options).length > 0 ? client(url, options) : client(url),
    );
    provider = new GiteaProvider({ token: "test-token" });
  });

  describe("issues.transfer", () => {
    it.each([false, "not_applicable"])(
      "answers 501 before reading the issue when support is %s",
      async (support) => {
        forge.capabilities.threads.transfer = support;
        try {
          await expect(
            provider.issues.transfer(
              { owner: "o", repo: "r", number: 1 },
              { owner: "o", repo: "s" },
            ),
          ).rejects.toMatchObject({ status: 501, platform: "gitea" });
          expect(mockClient).not.toHaveBeenCalled();
          expect(forge.threads.get).not.toHaveBeenCalled();
        } finally {
          forge.capabilities.threads.transfer = true;
        }
      },
    );
  });

  describe("code.search", () => {
    it("fails explicitly because the provider has no code-search endpoint", async () => {
      await expect(provider.code.search("Provider")).rejects.toMatchObject({ status: 501 });
      expect(mockedRawFetch).not.toHaveBeenCalled();
      expect(mockClient).not.toHaveBeenCalled();
    });
  });

  describe("provider setup", () => {
    async function openedWith(baseURL: string | undefined): Promise<unknown> {
      forge.repos.get.mockResolvedValueOnce({ raw: giteaRepo() });
      await new GiteaProvider({ baseURL, token: "test-token" }).repos.get({
        owner: "o",
        repo: "r",
      });
      return forgeOptions.at(-1);
    }

    it("opens Gitea on gitea.com with the token on the first request", async () => {
      expect(await openedWith(undefined)).toMatchObject({
        baseUrl: "https://gitea.com/api/v1",
        auth: { type: "token", token: "test-token" },
      });
    });

    it.each([
      ["", "https://gitea.com/api/v1"],
      ["https://gitea.example.com", "https://gitea.example.com/api/v1"],
      ["https://gitea.example.com/forgejo/", "https://gitea.example.com/forgejo/api/v1"],
      ["https://gitea.example.com/api/v1", "https://gitea.example.com/api/v1"],
      ["https://gitea.example.com/forgejo/api/v1", "https://gitea.example.com/forgejo/api/v1"],
      [
        "https://gitea.example.com/custom/api/v1/proxy",
        "https://gitea.example.com/custom/api/v1/proxy/api/v1",
      ],
    ])("hands %j to forges as the API base %j", async (baseURL, api) => {
      expect(await openedWith(baseURL)).toMatchObject({ baseUrl: api });
    });

    it("opens Forgejo for Codeberg", async () => {
      const codeberg = sharedForge("forgejo", "codeberg.org");
      codeberg.repos.get.mockResolvedValueOnce({ raw: giteaRepo() });

      await new GiteaProvider({ baseURL: "https://codeberg.org", token: "" }).repos.get({
        owner: "o",
        repo: "r",
      });

      expect(codeberg.repos.get).toHaveBeenCalledOnce();
      expect(forgeOptions.at(-1)).toMatchObject({
        baseUrl: "https://codeberg.org/api/v1",
        auth: { type: "anonymous" },
      });
    });
  });

  // --- repos ---

  describe("repos.list", () => {
    it("moves offset times to UTC and reports no push time", async () => {
      forge.repos.byOwner.mockReturnValueOnce(
        listing({
          items: raws(
            giteaRepo({
              created_at: "2022-11-06T07:24:57+01:00",
              updated_at: "2026-12-02T20:25:34+01:00",
            }),
          ),
        }),
      );

      const [repo] = (await provider.repos.list("testowner")).items;

      expect(repo?.createdAt).toBe("2022-11-06T06:24:57.000Z");
      expect(repo?.updatedAt).toBe("2026-12-02T19:25:34.000Z");
      expect(repo).not.toHaveProperty("pushedAt");
    });

    it("lists an owner's repositories through forges", async () => {
      forge.repos.byOwner.mockReturnValueOnce(
        listing({
          items: raws(
            giteaRepo(),
            giteaRepo({ id: 101, name: "repo-2", full_name: "testowner/repo-2" }),
          ),
          total: 2,
        }),
      );

      const result = await provider.repos.list("testowner", { perPage: 50 });

      expect(forge.repos.byOwner).toHaveBeenCalledWith(ownerRef(forge, "testowner"), {
        perPage: 50,
      });
      expect(result.items[0]).toEqual({
        id: "100",
        name: "test-repo",
        fullName: "testowner/test-repo",
        description: "A test repository",
        private: false,
        defaultBranch: "main",
        url: "https://gitea.com/testowner/test-repo",
        cloneUrl: "https://gitea.com/testowner/test-repo.git",
        isFork: false,
        parent: null,
        viewerPermission: "read",
        merge: null,
        owner: { login: "testowner", avatarUrl: "https://gitea.com/avatars/1" },
      });
      expect(result.items[1].id).toBe("101");
      expect(result.totalCount).toBe(2);
    });

    it("resolves a relative next link on the API origin, so its cursor works", async () => {
      forge.repos.byOwner
        .mockReturnValueOnce(
          listing({
            items: raws(giteaRepo()),
            cursor: { nextUrl: "/api/v1/users/testowner/repos?page=2" },
          }),
        )
        .mockReturnValueOnce(listing({ items: [] }));

      const first = await provider.repos.list("testowner");
      await provider.repos.list("testowner", { cursor: first.nextCursor });

      expect(forge.repos.byOwner).toHaveBeenLastCalledWith(ownerRef(forge, "testowner"), {
        perPage: 30,
        cursor: { nextUrl: "https://gitea.com/api/v1/users/testowner/repos?page=2" },
      });
    });

    it("hands the next page URL back as a cursor", async () => {
      forge.repos.byOwner.mockReturnValueOnce(
        listing({
          items: raws(giteaRepo()),
          cursor: { nextUrl: "https://gitea.com/api/v1/users/testowner/repos?page=2" },
        }),
      );

      const result = await provider.repos.list("testowner");

      expect(result.nextCursor).toEqual(expect.any(String));
    });

    it("refuses a next page URL rewritten by hand, before the token goes anywhere", async () => {
      forge.repos.byOwner.mockReturnValueOnce(
        listing({
          items: raws(giteaRepo()),
          cursor: { nextUrl: "https://gitea.com/api/v1/users/testowner/repos?page=2" },
        }),
      );
      const { nextCursor } = await provider.repos.list("testowner");
      const { m: _m, ...body } = JSON.parse(Buffer.from(nextCursor!, "base64url").toString());
      const forged = Buffer.from(
        JSON.stringify({ ...body, u: "https://gitea.com/api/v1/user/emails" }),
      ).toString("base64url");

      await expect(provider.repos.list("testowner", { cursor: forged })).rejects.toMatchObject({
        status: 400,
      });
      expect(forge.repos.byOwner).toHaveBeenCalledTimes(1);
    });

    it("reads an anonymous cursor back in a fresh provider, never one stripped of its MAC", async () => {
      const url = "https://gitea.com/api/v1/users/testowner/repos?page=2";
      forge.repos.byOwner
        .mockReturnValueOnce(listing({ items: raws(giteaRepo()), cursor: { nextUrl: url } }))
        .mockReturnValueOnce(listing({ items: [] }));
      const { nextCursor } = await new GiteaProvider({ token: "" }).repos.list("testowner");
      const { m: _m, ...body } = JSON.parse(Buffer.from(nextCursor!, "base64url").toString());
      const unsigned = Buffer.from(JSON.stringify(body)).toString("base64url");
      const another = new GiteaProvider({ token: "" });

      await expect(another.repos.list("testowner", { cursor: unsigned })).rejects.toMatchObject({
        status: 400,
      });
      await another.repos.list("testowner", { cursor: nextCursor });
      expect(forge.repos.byOwner).toHaveBeenLastCalledWith(expect.anything(), {
        perPage: 30,
        cursor: { nextUrl: url },
      });
    });
    it("won't take a cursor from another instance on the same host", async () => {
      const url = "https://git.example.com/a/api/v1/users/testowner/repos?page=2";
      forge.repos.byOwner
        .mockReturnValueOnce(listing({ items: raws(giteaRepo()), cursor: { nextUrl: url } }))
        .mockReturnValueOnce(listing({ items: [] }));
      const token = "test-token";
      const first = new GiteaProvider({ baseURL: "https://git.example.com/a", token });
      const { nextCursor } = await first.repos.list("testowner");
      const other = new GiteaProvider({ baseURL: "https://git.example.com/b", token });

      await expect(other.repos.list("testowner", { cursor: nextCursor })).rejects.toMatchObject({
        status: 400,
      });
      await first.repos.list("testowner", { cursor: nextCursor });
      expect(forge.repos.byOwner).toHaveBeenCalledTimes(2);
    });
  });

  describe("contributionTemplates", () => {
    function contentFile(path: string, content: string) {
      const name = path.split("/").at(-1) ?? path;
      return {
        type: "file",
        name,
        path,
        content: Buffer.from(content).toString("base64"),
        encoding: "base64",
      };
    }

    it("keeps same-name issue templates distinct by their provider paths", async () => {
      const first = "---\nname: Bug\nabout: Root template\n---\nRoot body\n";
      mockClient.mockImplementation(async (url: string) => {
        if (url === "/repos/testowner/test-repo") return giteaRepo();
        if (url === "/repos/testowner/test-repo/issue_templates") {
          return [
            {
              name: "Bug",
              title: "",
              about: "Root template",
              labels: [],
              assignees: [],
              ref: "refs/heads/",
              content: "Root body\n",
              body: [],
              file_name: "ISSUE_TEMPLATE/bug.md",
            },
            {
              name: "Bug",
              title: "",
              about: "Gitea template",
              labels: [],
              assignees: [],
              ref: "refs/heads/",
              content: "Gitea body\n",
              body: [],
              file_name: ".gitea/ISSUE_TEMPLATE/bug.md",
            },
          ];
        }
        if (url === "/repos/testowner/test-repo/contents/ISSUE_TEMPLATE/bug.md") {
          return contentFile("ISSUE_TEMPLATE/bug.md", first);
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const page = await provider.contributionTemplates.list(
        { owner: "testowner", repo: "test-repo" },
        { kind: "issue" },
      );

      expect(page.items.map(({ key }) => key)).toEqual([
        "ISSUE_TEMPLATE/bug.md",
        ".gitea/ISSUE_TEMPLATE/bug.md",
      ]);
      expect(page.items.every(({ inherited }) => !inherited)).toBe(true);

      const template = await provider.contributionTemplates.get(
        { owner: "testowner", repo: "test-repo" },
        { kind: "issue", key: page.items[0]!.key },
      );
      expect(template.content).toBe(first);
    });

    it("returns no pull-request template after the bounded candidate set misses", async () => {
      mockClient.mockImplementation(async (url: string) => {
        if (url === "/repos/testowner/test-repo") return giteaRepo();
        if (url.startsWith("/repos/testowner/test-repo/contents/")) {
          throw makeFetchError(404);
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const page = await provider.contributionTemplates.list(
        { owner: "testowner", repo: "test-repo" },
        { kind: "pull_request" },
      );

      expect(page.items).toEqual([]);
      expect(mockClient).toHaveBeenCalledTimes(19);
    });

    it("stops at the first pull-request template candidate", async () => {
      const body = "Describe the change.\n";
      mockClient.mockImplementation(async (url: string) => {
        if (url === "/repos/testowner/test-repo") return giteaRepo();
        if (
          url === "/repos/testowner/test-repo/contents/PULL_REQUEST_TEMPLATE.md" ||
          url === "/repos/testowner/test-repo/contents/PULL_REQUEST_TEMPLATE.yaml" ||
          url === "/repos/testowner/test-repo/contents/PULL_REQUEST_TEMPLATE.yml"
        ) {
          throw makeFetchError(404);
        }
        if (url === "/repos/testowner/test-repo/contents/pull_request_template.md") {
          return contentFile("pull_request_template.md", body);
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const page = await provider.contributionTemplates.list(
        { owner: "testowner", repo: "test-repo" },
        { kind: "pull_request" },
      );

      expect(page.items).toEqual([
        {
          kind: "pull_request",
          key: "pull_request_template.md",
          name: "pull_request_template",
          scope: "repository",
          inherited: false,
          sourceRepository: "testowner/test-repo",
          sourcePath: "pull_request_template.md",
          sourceRef: "main",
        },
      ]);
      expect(
        mockClient.mock.calls.some(([url]) =>
          String(url).includes(".gitea/PULL_REQUEST_TEMPLATE.md"),
        ),
      ).toBe(false);
    });
  });

  describe("repos.get", () => {
    const unsupported = () =>
      Object.assign(new Error("repos.get needs a newer Gitea"), {
        name: "UnsupportedOperationError",
      });

    it("lets calls that hit an unknown version share one refresh, then retries each", async () => {
      let finish = () => {};
      forge.refreshCapabilities.mockImplementationOnce(
        () => new Promise((resolve) => (finish = () => resolve({}))),
      );
      forge.repos.get
        .mockRejectedValueOnce(unsupported())
        .mockRejectedValueOnce(unsupported())
        .mockResolvedValueOnce({ raw: giteaRepo() })
        .mockResolvedValueOnce({ raw: giteaRepo() });

      const both = Promise.all([
        provider.repos.get({ owner: "testowner", repo: "test-repo" }),
        provider.repos.get({ owner: "testowner", repo: "test-repo" }),
      ]);
      await vi.waitFor(() => expect(forge.repos.get).toHaveBeenCalledTimes(2));
      finish();

      expect((await both).map((repo) => repo.name)).toEqual(["test-repo", "test-repo"]);
      expect(forge.refreshCapabilities).toHaveBeenCalledTimes(1);
    });

    it("takes a refusal at its word once the version is known", async () => {
      forge.repos.get
        .mockRejectedValueOnce(unsupported())
        .mockResolvedValueOnce({ raw: giteaRepo() });
      await provider.repos.get({ owner: "testowner", repo: "test-repo" });
      forge.repos.get.mockRejectedValueOnce(unsupported());

      await expect(
        provider.repos.get({ owner: "testowner", repo: "test-repo" }),
      ).rejects.toMatchObject({
        status: 501,
      });
      expect(forge.refreshCapabilities).toHaveBeenCalledTimes(1);
    });

    it("returns a mapped repository", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: giteaRepo() });

      const result = await provider.repos.get({ owner: "testowner", repo: "test-repo" });

      expect(result.id).toBe("100");
      expect(result.fullName).toBe("testowner/test-repo");
      expect(result.owner.login).toBe("testowner");
      expect(result.isFork).toBe(false);
      expect(result.parent).toBeNull();
      expect(result.viewerPermission).toBe("read");
      expect(forge.repos.get).toHaveBeenCalledWith(
        repoRef(forge, { owner: "testowner", name: "test-repo" }),
      );
    });

    it("maps a fork parent and write permission", async () => {
      forge.repos.get.mockResolvedValueOnce({
        raw: giteaRepo({
          fork: true,
          parent: {
            full_name: "upstream/test-repo",
            html_url: "https://gitea.com/upstream/test-repo",
          },
          permissions: { admin: false, push: true, pull: true },
        }),
      });

      const result = await provider.repos.get({ owner: "testowner", repo: "test-repo" });

      expect(result).toMatchObject({
        isFork: true,
        parent: {
          fullName: "upstream/test-repo",
          url: "https://gitea.com/upstream/test-repo",
        },
        viewerPermission: "write",
      });
    });

    it("keeps omitted viewer permissions unknown", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: giteaRepo({ permissions: undefined }) });

      const result = await provider.repos.get({ owner: "testowner", repo: "test-repo" });

      expect(result.viewerPermission).toBeNull();
    });

    it("maps merge settings the way gitea.com reports them without push access", async () => {
      forge.repos.get.mockResolvedValueOnce({
        raw: giteaRepo({
          permissions: { admin: false, push: false, pull: true },
          allow_merge_commits: false,
          allow_rebase: false,
          allow_rebase_explicit: false,
          allow_squash_merge: true,
          allow_fast_forward_only_merge: true,
          default_merge_style: "squash",
          default_delete_branch_after_merge: true,
        }),
      });

      const result = await provider.repos.get({ owner: "gitea", repo: "helm-gitea" });

      expect(result.merge).toEqual({
        methods: ["squash"],
        defaultMethod: "squash",
        squashTitle: null,
        squashMessage: null,
        deleteBranchOnMerge: true,
      });
    });

    it("lists every shared method Codeberg allows and leaves out a style without one", async () => {
      forge.repos.get
        .mockResolvedValueOnce({
          raw: giteaRepo({
            allow_merge_commits: true,
            allow_rebase: true,
            allow_squash_merge: true,
            default_merge_style: "squash",
            default_delete_branch_after_merge: true,
          }),
        })
        .mockResolvedValueOnce({
          raw: giteaRepo({
            allow_merge_commits: true,
            allow_rebase: true,
            allow_squash_merge: true,
            default_merge_style: "rebase-merge",
            default_delete_branch_after_merge: false,
          }),
        });

      const forgejo = await provider.repos.get({ owner: "forgejo", repo: "forgejo" });
      const rebaseMerge = await provider.repos.get({ owner: "forgejo", repo: "forgejo" });

      expect(forgejo.merge).toMatchObject({
        methods: ["merge", "squash", "rebase"],
        defaultMethod: "squash",
      });
      expect(rebaseMerge.merge).toMatchObject({
        defaultMethod: null,
        deleteBranchOnMerge: false,
      });
    });

    it("allows no method and no default once pull requests are off", async () => {
      forge.repos.get.mockResolvedValueOnce({
        raw: giteaRepo({
          has_pull_requests: false,
          allow_merge_commits: false,
          allow_rebase: false,
          allow_squash_merge: false,
          default_merge_style: "merge",
          default_delete_branch_after_merge: false,
        }),
      });

      const result = await provider.repos.get({ owner: "testowner", repo: "test-repo" });

      expect(result.merge).toMatchObject({ methods: [], defaultMethod: null });
    });

    it("keeps merge settings unknown when a server leaves the flags out", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: giteaRepo({ allow_squash_merge: true }) });

      const result = await provider.repos.get({ owner: "testowner", repo: "test-repo" });

      expect(result.merge).toBeNull();
    });

    it("reads current viewer permission on every call", async () => {
      mockedCachedFetch.mockResolvedValue(giteaRepo());
      forge.repos.get.mockResolvedValueOnce({ raw: giteaRepo() }).mockResolvedValueOnce({
        raw: giteaRepo({ permissions: { admin: false, push: true, pull: true } }),
      });

      await provider.repos.get({ owner: "testowner", repo: "test-repo" });
      const repository = await provider.repos.get({ owner: "testowner", repo: "test-repo" });

      expect(repository.viewerPermission).toBe("write");
      expect(forge.repos.get).toHaveBeenCalledTimes(2);
      expect(mockedCachedFetch).not.toHaveBeenCalled();
    });

    it("hands names with spaces and hashes to forges, which encodes them", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: giteaRepo() });

      await provider.repos.get({ owner: "test owner", repo: "test#repo" });

      expect(forge.repos.get).toHaveBeenCalledWith(
        repoRef(forge, { owner: "test owner", name: "test#repo" }),
      );
    });

    it.each(["", ".", "..", "../admin", "team/admin", "team\\admin", "%2e%2e", "%2Fadmin"])(
      "rejects unsafe repository path segment %j before transport",
      async (segment) => {
        await expect(
          provider.repos.get({ owner: segment, repo: "test-repo" }),
        ).rejects.toMatchObject({
          status: 400,
          message: expect.stringContaining("Owner must be one path segment"),
        });
        expect(forge.repos.get).not.toHaveBeenCalled();
      },
    );
  });

  // --- CI runs ---

  describe("repos.listTags", () => {
    const giteaTag = {
      name: "v6.3",
      message:
        "v6.3\n\nHere is everything that changed from the last release: https://codeberg.org/Codeberg/pages-server/compare/v6.2.1...v6.3",
      id: "f09b82340464ab2a168a858a0ea4f1de0fefea06",
      commit: {
        url: "https://codeberg.org/api/v1/repos/Codeberg/pages-server/git/commits/f09b82340464ab2a168a858a0ea4f1de0fefea06",
        sha: "838a5bda92846725034218500ea1f498eb2e5d6f",
        created: "2025-07-03T23:00:11+02:00",
      },
      zipball_url: "https://codeberg.org/Codeberg/pages-server/archive/v6.3.zip",
      tarball_url: "https://codeberg.org/Codeberg/pages-server/archive/v6.3.tar.gz",
      archive_download_count: { zip: 25, tar_gz: 43 },
    };

    it("lists tags with the peeled commit, not the tag object", async () => {
      forge.contents.tags.mockReturnValueOnce(
        listing({
          items: raws(giteaTag),
          total: 36,
          cursor: {
            nextUrl: "https://codeberg.org/api/v1/repos/Codeberg/pages-server/tags?page=2",
          },
        }),
      );

      const result = await provider.repos.listTags(
        { owner: "Codeberg", repo: "pages-server" },
        { perPage: 1 },
      );

      expect(forge.contents.tags).toHaveBeenCalledWith(
        repoRef(forge, { owner: "Codeberg", name: "pages-server" }),
        {
          perPage: 1,
        },
      );
      expect(result).toEqual({
        items: [{ name: "v6.3", sha: "838a5bda92846725034218500ea1f498eb2e5d6f" }],
        totalCount: 36,
        nextCursor: expect.any(String),
      });
    });
  });

  describe("repos.listLabels", () => {
    it("lists the repository's own labels with their counted pages", async () => {
      forge.repos.labels.mockReturnValueOnce(
        listing({
          items: [
            {
              name: "backport/v1.19",
              colour: "bfe5bf",
              description: "Scheduled for backport to Forgejo v1.19",
              raw: {},
            },
          ],
          total: 107,
          cursor: { nextUrl: "https://codeberg.org/api/v1/repos/forgejo/forgejo/labels?page=2" },
        }),
      );

      const result = await provider.repos.listLabels(
        { owner: "forgejo", repo: "forgejo" },
        { perPage: 1 },
      );

      expect(forge.repos.labels).toHaveBeenCalledWith(
        repoRef(forge, { owner: "forgejo", name: "forgejo" }),
        { perPage: 1 },
      );
      expect(result).toEqual({
        items: [
          {
            name: "backport/v1.19",
            color: "bfe5bf",
            description: "Scheduled for backport to Forgejo v1.19",
          },
        ],
        totalCount: 107,
        nextCursor: expect.any(String),
      });
    });
  });

  describe("repos.listTree", () => {
    const sha = "308810cdd17e3edf928d38c5d410acf2c7aa7618";
    const page = (paths: string[], more: boolean) => ({
      sha: "01248c28d6d72d90c128a085c8b5123871e800e0",
      truncated: more,
      page: 1,
      total_count: 28,
      tree: paths.map((path) => ({ path, mode: "100644", type: "blob", size: 2048 })),
    });

    it("pages the tree on Gitea, one commit for the whole walk", async () => {
      mockClient
        .mockResolvedValueOnce({ sha })
        .mockResolvedValueOnce(page(["main_test.go", "run.go"], true))
        .mockResolvedValueOnce(page(["run_job.go"], false));
      const repo = { owner: "forgejo", repo: "forgejo" };

      const first = await provider.repos.listTree(repo, {
        ref: "v11.0.0",
        path: "models/actions",
        perPage: 2,
      });
      const second = await provider.repos.listTree(repo, {
        ref: "v11.0.0",
        path: "models/actions",
        perPage: 2,
        cursor: first.nextCursor,
      });

      expect(mockClient).toHaveBeenNthCalledWith(1, "/repos/forgejo/forgejo/git/commits/v11.0.0", {
        query: { stat: "false", files: "false", verification: "false" },
      });
      expect(mockClient).toHaveBeenNthCalledWith(
        3,
        `/repos/forgejo/forgejo/git/trees/${sha}:models%2Factions`,
        { query: { recursive: "true", page: 2, per_page: 2 } },
      );
      expect(first).toMatchObject({
        items: [
          { path: "models/actions/main_test.go", type: "file", size: 2048 },
          { path: "models/actions/run.go", type: "file", size: 2048 },
        ],
        totalCount: 28,
        sha,
        truncated: false,
      });
      expect(second).toMatchObject({ items: [{ path: "models/actions/run_job.go" }], sha });
      expect(second.nextCursor).toBeUndefined();
    });

    it("turns the 400 for a path that isn't a directory into a 404", async () => {
      const error = makeFetchError(400);
      mockClient.mockRejectedValueOnce(error);

      await expect(
        provider.repos.listTree({ owner: "forgejo", repo: "forgejo" }, { ref: sha, path: "nope" }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe("repos.readContents", () => {
    const sha = "180e6101d078152f14b018fdb908c821c16cb091";
    const giteaFile = (content: string | Uint8Array) => ({
      type: "file",
      name: "README.md",
      path: "README.md",
      size: Buffer.from(content).length,
      encoding: "base64",
      content: Buffer.from(content).toString("base64"),
    });

    it("resolves HEAD without commit stats and reads the file at that commit", async () => {
      mockClient.mockResolvedValueOnce({ sha }).mockResolvedValueOnce(giteaFile("Forgejo\n"));

      const file = await provider.repos.readContents(
        { owner: "forgejo", repo: "forgejo" },
        { path: "README.md" },
      );

      expect(mockClient).toHaveBeenNthCalledWith(1, "/repos/forgejo/forgejo/git/commits/HEAD", {
        query: { stat: "false", files: "false", verification: "false" },
      });
      expect(mockClient).toHaveBeenNthCalledWith(2, "/repos/forgejo/forgejo/contents/README.md", {
        query: { ref: sha },
      });
      expect(file).toMatchObject({ type: "file", sha, content: "Forgejo\n", binary: false });
    });

    it("labels invalid UTF-8 as binary", async () => {
      mockClient
        .mockResolvedValueOnce({ sha })
        .mockResolvedValueOnce(giteaFile(Uint8Array.from([0xff, 0xfe, 0x41])));

      await expect(
        provider.repos.readContents({ owner: "forgejo", repo: "forgejo" }, { path: "README.md" }),
      ).resolves.toMatchObject({ binary: true, content: "", size: 3 });
    });

    it("lists a directory with sizes for files only", async () => {
      mockClient.mockResolvedValueOnce([
        { type: "file", name: "color.go", path: "modules/log/color.go", size: 1968 },
        { type: "symlink", name: "latest", path: "modules/log/latest", size: 9 },
      ]);

      await expect(
        provider.repos.readContents(
          { owner: "forgejo", repo: "forgejo" },
          { path: "modules/log", ref: sha },
        ),
      ).resolves.toEqual({
        type: "directory",
        path: "modules/log",
        sha,
        entries: [
          { name: "color.go", path: "modules/log/color.go", type: "file", size: 1968 },
          { name: "latest", path: "modules/log/latest", type: "symlink", size: null },
        ],
        entriesComplete: true,
      });
      expect(mockClient).toHaveBeenCalledTimes(1);
    });

    it("refuses a submodule as unreadable", async () => {
      mockClient.mockResolvedValueOnce({ type: "submodule", name: "sub", path: "sub", size: 0 });

      await expect(
        provider.repos.readContents(
          { owner: "forgejo", repo: "forgejo" },
          { path: "sub", ref: sha },
        ),
      ).rejects.toMatchObject({ status: 422 });
    });
  });

  describe("ciRuns jobs", () => {
    const rawJob = {
      id: 105912189006,
      run_id: 9876,
      name: "test",
      status: "completed",
      conclusion: "failure",
      started_at: "2026-09-19T14:27:10Z",
      completed_at: "2026-09-19T14:27:16Z",
      html_url: "https://gitea.com/testowner/test-repo/actions/runs/9876/jobs/0",
      steps: [
        {
          number: 1,
          name: "Set up job",
          status: "completed",
          conclusion: "success",
          started_at: "2026-09-19T14:27:10Z",
          completed_at: "2026-09-19T14:27:15Z",
        },
        {
          number: 2,
          name: "Test",
          status: "completed",
          conclusion: "failure",
          started_at: "2026-09-19T14:27:15Z",
          completed_at: "2026-09-19T14:27:16Z",
        },
      ],
    };
    const jobLog = [
      "2026-09-19T14:27:10.1000000Z Current runner version: '2.337.0'",
      "2026-09-19T14:27:15.2000000Z ##[group]Run npm test",
      "2026-09-19T14:27:15.9000000Z ##[error]Process completed with exit code 1.",
      "",
    ].join("\n");

    it("lists the jobs of one run with their steps", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: { total_count: 1, jobs: [rawJob] },
        headers: makeHeaders(),
        status: 200,
      });

      const result = await provider.ciRuns.listJobs(
        { owner: "testowner", repo: "test-repo" },
        {
          runId: "9876",
          cursor: cursorFor("ciRuns.listJobs", {
            page: 2,
            subject: ["testowner", "test-repo", "9876"],
            filters: {
              perPage: 10,
            },
          }),
          perPage: 10,
        },
      );

      expect(mockedRawFetch).toHaveBeenCalledWith(expect.anything(), {
        url: "/repos/testowner/test-repo/actions/runs/9876/jobs",
        query: { page: "2", limit: "10" },
      });
      expect(result.items).toEqual([
        {
          id: "105912189006",
          runId: "9876",
          name: "test",
          status: "completed",
          conclusion: "failure",
          startedAt: "2026-09-19T14:27:10Z",
          completedAt: "2026-09-19T14:27:16Z",
          url: "https://gitea.com/testowner/test-repo/actions/runs/9876/jobs/0",
          steps: [
            expect.objectContaining({ number: 1, name: "Set up job", conclusion: "success" }),
            expect.objectContaining({ number: 2, name: "Test", conclusion: "failure" }),
          ],
        },
      ]);
      expect(result.totalCount).toBe(1);
    });

    it("keeps paging when the server clamps limit and sends no Link", async () => {
      const page = (count: number) => ({
        data: { total_count: 123, jobs: Array.from({ length: count }, () => rawJob) },
        headers: makeHeaders(),
        status: 200,
      });
      mockedRawFetch
        .mockResolvedValueOnce(page(50))
        .mockResolvedValueOnce(page(50))
        .mockResolvedValueOnce(page(23))
        .mockResolvedValueOnce(page(0));

      const pages = [];
      for (
        let cursor: string | undefined, first = true;
        first || cursor !== undefined;
        first = false
      ) {
        const result = await provider.ciRuns.listJobs(
          { owner: "testowner", repo: "test-repo" },
          { runId: "9876", cursor, perPage: 100 },
        );
        pages.push(result.items.length);
        cursor = result.nextCursor;
      }

      expect(pages).toEqual([50, 50, 23, 0]);
    });

    describe("on Forgejo, which answers with a bare array", () => {
      /* Rows as Codeberg served forgejo/website run 7529583 on Forgejo 16. */
      const forgejoJobs = [
        {
          id: 13806279,
          run_id: 7529583,
          attempt: 1,
          handle: "ed7d28f5-82db-48be-ac19-329535cfd3bc",
          repo_id: 73168,
          owner_id: 70422,
          name: "publish",
          needs: null,
          runs_on: ["docker"],
          task_id: 10189305,
          status: "success",
        },
        {
          id: 13806282,
          run_id: 7529583,
          attempt: 1,
          handle: "79c11142-cb51-4b71-947b-261ace239cef",
          repo_id: 73168,
          owner_id: 70422,
          name: "sync",
          needs: ["publish"],
          runs_on: ["docker"],
          task_id: 10189365,
          status: "running",
        },
      ];

      it("maps every job of the run", async () => {
        mockedRawFetch.mockResolvedValueOnce({
          data: forgejoJobs,
          headers: makeHeaders(),
          status: 200,
        });

        const result = await provider.ciRuns.listJobs(
          { owner: "forgejo", repo: "website" },
          { runId: "7529583" },
        );

        expect(result).toEqual({
          items: [
            {
              id: "13806279",
              runId: "7529583",
              name: "publish",
              status: "completed",
              conclusion: "success",
              startedAt: null,
              completedAt: null,
              url: "",
              steps: [],
            },
            {
              id: "13806282",
              runId: "7529583",
              name: "sync",
              status: "in_progress",
              conclusion: null,
              startedAt: null,
              completedAt: null,
              url: "",
              steps: [],
            },
          ],
          totalCount: 2,
        });
      });

      it("cuts the page itself, since the route ignores limit and page", async () => {
        mockedRawFetch
          .mockResolvedValueOnce({ data: forgejoJobs, headers: makeHeaders(), status: 200 })
          .mockResolvedValueOnce({ data: forgejoJobs, headers: makeHeaders(), status: 200 });

        const first = await provider.ciRuns.listJobs(
          { owner: "forgejo", repo: "website" },
          { runId: "7529583", perPage: 1 },
        );
        const second = await provider.ciRuns.listJobs(
          { owner: "forgejo", repo: "website" },
          {
            runId: "7529583",
            cursor: cursorFor("ciRuns.listJobs", {
              page: 2,
              subject: ["forgejo", "website", "7529583"],
              filters: {
                perPage: 1,
              },
            }),
            perPage: 1,
          },
        );

        expect(first.items.map((job) => job.name)).toEqual(["publish"]);
        expect(first).toMatchObject({
          totalCount: 2,
          nextCursor: cursorFor("ciRuns.listJobs", {
            page: 2,
            subject: ["forgejo", "website", "7529583"],
            filters: {
              perPage: 1,
            },
          }),
        });
        expect(second.items.map((job) => job.name)).toEqual(["sync"]);
        expect(second).toMatchObject({ totalCount: 2 });
      });

      it.each([
        [{ perPage: 0 }, "perPage must be an integer from 1 to 100"],
        [{ perPage: 101 }, "perPage must be an integer from 1 to 100"],
        [
          {
            cursor: cursorFor("ciRuns.listJobs", { page: 0 }),
          },
          expect.stringContaining("cursor is not one"),
        ],
      ])("refuses %o before the local cut pages forever", async (options, message) => {
        await expect(
          provider.ciRuns.listJobs(
            { owner: "forgejo", repo: "website" },
            { runId: "7529583", ...options },
          ),
        ).rejects.toMatchObject({ status: 400, message });
        expect(mockedRawFetch).not.toHaveBeenCalled();
      });

      it("trusts Link when the host does page the route", async () => {
        mockedRawFetch.mockResolvedValueOnce({
          data: [forgejoJobs[1]],
          headers: makeHeaders({
            Link: '<https://codeberg.org/api/v1/repos/forgejo/website/actions/runs/7529583/jobs?page=1&limit=1>; rel="prev"',
          }),
          status: 200,
        });

        const result = await provider.ciRuns.listJobs(
          { owner: "forgejo", repo: "website" },
          {
            runId: "7529583",
            cursor: cursorFor("ciRuns.listJobs", {
              page: 2,
              subject: ["forgejo", "website", "7529583"],
              filters: {
                perPage: 1,
              },
            }),
            perPage: 1,
          },
        );

        expect(result.items.map((job) => job.name)).toEqual(["sync"]);
        expect(result.nextCursor).toBeUndefined();
      });
    });

    it("reads a job log with the failing step first", async () => {
      mockClient.mockResolvedValueOnce(rawJob).mockResolvedValueOnce(new Response(jobLog).body);

      const log = await provider.ciRuns.readJobLog(
        { owner: "testowner", repo: "test-repo" },
        { jobId: "105912189006" },
      );

      expect(mockClient).toHaveBeenNthCalledWith(
        1,
        "/repos/testowner/test-repo/actions/jobs/105912189006",
      );
      expect(mockClient).toHaveBeenNthCalledWith(
        2,
        "/repos/testowner/test-repo/actions/jobs/105912189006/logs",
        { responseType: "stream" },
      );
      expect(log.content).toBe(
        [
          "--- step 2 Test: failure",
          "##[group]Run npm test",
          "##[error]Process completed with exit code 1.",
          "--- step 1 Set up job: success",
          "Current runner version: '2.337.0'",
          "",
        ].join("\n"),
      );
      expect(log).toMatchObject({ jobId: "105912189006", started: true, nextOffset: null });
    });

    it("says a queued job has no log without asking for one", async () => {
      mockClient.mockResolvedValueOnce({
        ...rawJob,
        status: "queued",
        conclusion: null,
        steps: [],
      });

      const log = await provider.ciRuns.readJobLog(
        { owner: "testowner", repo: "test-repo" },
        { jobId: "105912189006" },
      );

      expect(mockClient).toHaveBeenCalledTimes(1);
      expect(log).toMatchObject({ started: false, status: "queued", content: "", length: 0 });
    });

    it("rejects a job id that is not a number before any request", async () => {
      await expect(
        provider.ciRuns.readJobLog(
          { owner: "testowner", repo: "test-repo" },
          { jobId: "1/../../hooks" },
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(mockClient).not.toHaveBeenCalled();
    });

    it("maps a missing job to NotFoundError once its log is missing too", async () => {
      mockClient
        .mockRejectedValueOnce(makeFetchError(404))
        .mockRejectedValueOnce(makeFetchError(404));

      await expect(
        provider.ciRuns.readJobLog(
          { owner: "testowner", repo: "test-repo" },
          { jobId: "105912189006" },
        ),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(mockClient).toHaveBeenLastCalledWith(
        "/repos/testowner/test-repo/actions/jobs/105912189006/logs",
        { responseType: "stream" },
      );
    });

    describe("on Forgejo", () => {
      /* Job 404651 as code.forgejo.org served it on 17.0.0-dev: steps, no times of its own. */
      const forgejoJob = {
        id: 404651,
        run_id: 195585,
        attempt: 1,
        handle: "1d54b6c0-c3f6-4051-9319-e453350bd015",
        repo_id: 276,
        owner_id: 3,
        name: "test",
        html_url:
          "https://code.forgejo.org/forgejo/release-notes-assistant/actions/runs/797/jobs/0/attempt/1",
        needs: null,
        runs_on: ["docker"],
        task_id: 328359,
        status: "failure",
        steps: [
          ["Set up job", "success", "22:02:44", "22:02:45"],
          [
            "https://data.forgejo.org/actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803",
            "success",
            "22:02:45",
            "22:02:46",
          ],
          [
            "https://data.forgejo.org/actions/setup-go@924ae3a1cded613372ab5595356fb5720e22ba16",
            "success",
            "22:02:46",
            "22:02:58",
          ],
          ["make fmt", "success", "22:02:58", "22:02:59"],
          ["make lint", "success", "22:02:59", "22:03:02"],
          ["make spell", "success", "22:03:02", "22:03:03"],
          ["make check", "failure", "22:03:03", "22:04:36"],
          ["Complete job", "failure", "22:04:36", "22:04:39"],
        ].map(([name, status, started, stopped], number) => ({
          number,
          name,
          status,
          started: `2026-10-03T${started}Z`,
          stopped: `2026-10-03T${stopped}Z`,
        })),
      };
      const forgejoLog = [
        "2026-10-03T22:02:45.0362116Z Runner 5a43e12b-0d29-4802-a9b1-0d86f7f944d1 (version:v13.1.0) received task 328359 of job test, triggered by event: pull_request",
        "2026-10-03T22:02:45.5689049Z ⭐ Run Main https://data.forgejo.org/actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803",
        "2026-10-03T22:03:06.3050386Z Processing triggers for libc-bin (2.41-12+deb13u4) ...",
        "2026-10-03T22:04:06.7193769Z curl: (22) The requested URL returned error: 504",
        "2026-10-03T22:04:37.1322728Z 🏁  Job failed",
        "",
      ].join("\n");
      /* Lines of forgejo/website job 13806279 as Codeberg served them on Forgejo 16. */
      const codebergLog = [
        "2026-10-06T22:42:01.1432808Z Runner 99799607-3c8d-4aec-b3b3-91b3219e1ef2 (version:v13.1.0) received task 10189305 of job publish, triggered by event: push",
        "2026-10-06T22:42:02.7662203Z ⭐ Run Main https://data.forgejo.org/actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
        "2026-10-06T22:43:39.8084439Z   ✅  Success - Post https://data.forgejo.org/actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
        "2026-10-06T22:43:39.8245057Z 🏁  Job succeeded",
        "",
      ].join("\n");

      it("splits the log by the steps of the job route", async () => {
        mockClient
          .mockResolvedValueOnce(forgejoJob)
          .mockResolvedValueOnce(new Response(forgejoLog).body);

        const log = await provider.ciRuns.readJobLog(
          { owner: "forgejo", repo: "release-notes-assistant" },
          { jobId: "404651" },
        );

        expect(log).toMatchObject({
          name: "test",
          status: "completed",
          conclusion: "failure",
          started: true,
        });
        expect(log.content.split("\n").slice(0, 5)).toEqual([
          "--- step 6 make check: failure",
          "Processing triggers for libc-bin (2.41-12+deb13u4) ...",
          "curl: (22) The requested URL returned error: 504",
          "--- step 7 Complete job: failure",
          "🏁  Job failed",
        ]);
      });

      it("says a job no runner took has no log", async () => {
        mockClient.mockResolvedValueOnce({
          ...forgejoJob,
          task_id: 0,
          status: "waiting",
          steps: [],
        });

        const log = await provider.ciRuns.readJobLog(
          { owner: "forgejo", repo: "release-notes-assistant" },
          { jobId: "404651" },
        );

        expect(mockClient).toHaveBeenCalledTimes(1);
        expect(log).toMatchObject({ started: false, status: "waiting", content: "" });
      });

      it("reads the log of a job a runner took before any step reports a time", async () => {
        const steps = forgejoJob.steps.map((step) => ({ ...step, started: null, stopped: null }));
        mockClient
          .mockResolvedValueOnce({ ...forgejoJob, status: "cancelled", steps })
          .mockResolvedValueOnce(new Response(forgejoLog).body);

        const log = await provider.ciRuns.readJobLog(
          { owner: "forgejo", repo: "release-notes-assistant" },
          { jobId: "404651" },
        );

        expect(log).toMatchObject({ started: true, conclusion: "cancelled" });
        expect(log.content).toContain("curl: (22) The requested URL returned error: 504");
      });

      it("reads a running job whose task wrote no log yet as started and empty", async () => {
        mockClient
          .mockResolvedValueOnce({ ...forgejoJob, status: "running" })
          .mockRejectedValueOnce(makeFetchError(404));

        const log = await provider.ciRuns.readJobLog(
          { owner: "forgejo", repo: "release-notes-assistant" },
          { jobId: "404651" },
        );

        expect(log).toMatchObject({ started: true, status: "in_progress", content: "" });
      });

      it("answers NotFoundError for a finished job whose log is gone", async () => {
        mockClient.mockResolvedValueOnce(forgejoJob).mockRejectedValueOnce(makeFetchError(404));

        await expect(
          provider.ciRuns.readJobLog(
            { owner: "forgejo", repo: "release-notes-assistant" },
            { jobId: "404651" },
          ),
        ).rejects.toBeInstanceOf(NotFoundError);
      });

      it("reads the log in order where the job route is missing", async () => {
        mockClient
          .mockRejectedValueOnce(makeFetchError(404))
          .mockResolvedValueOnce(new Response(codebergLog).body);

        const log = await provider.ciRuns.readJobLog(
          { owner: "forgejo", repo: "website" },
          { jobId: "13806279" },
        );

        expect(mockClient).toHaveBeenLastCalledWith(
          "/repos/forgejo/website/actions/jobs/13806279/logs",
          { responseType: "stream" },
        );
        expect(log).toMatchObject({
          jobId: "13806279",
          name: "publish",
          status: "completed",
          conclusion: "success",
          started: true,
        });
        expect(log.content).toBe(
          [
            "Runner 99799607-3c8d-4aec-b3b3-91b3219e1ef2 (version:v13.1.0) received task 10189305 of job publish, triggered by event: push",
            "⭐ Run Main https://data.forgejo.org/actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
            "  ✅  Success - Post https://data.forgejo.org/actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
            "🏁  Job succeeded",
            "",
          ].join("\n"),
        );
      });

      it("reads a failure from the banner above the runner's last words", async () => {
        /* The tail of forgejo/website job 14053326 on Codeberg. */
        const failed = [
          "2026-10-12T04:34:40.1179651Z \u{1F3C1}  Job failed",
          "2026-10-12T04:34:42.9383058Z Job 'preview' failed",
          "",
        ].join("\n");
        mockClient
          .mockRejectedValueOnce(makeFetchError(404))
          .mockResolvedValueOnce(new Response(failed).body);

        const log = await provider.ciRuns.readJobLog(
          { owner: "forgejo", repo: "website" },
          { jobId: "14053326" },
        );

        expect(log).toMatchObject({ status: "completed", conclusion: "failure" });
      });

      it("reads the header and banner Gitea act_runner writes", async () => {
        /* Lines as act_runner's setupLines and job executor print them. */
        const actRunner = [
          "2026-10-06T22:42:01.0000000Z docker-runner(version:v0.6.1)",
          "2026-10-06T22:42:01.0000000Z ::group::Runner Information",
          "2026-10-06T22:42:01.0000000Z Task: 10189305",
          "2026-10-06T22:42:01.0000000Z Job: publish",
          "2026-10-06T22:43:39.0000000Z Job cancelled",
          "",
        ].join("\n");
        mockClient
          .mockRejectedValueOnce(makeFetchError(404))
          .mockResolvedValueOnce(new Response(actRunner).body);

        const log = await provider.ciRuns.readJobLog(
          { owner: "forgejo", repo: "website" },
          { jobId: "13806279" },
        );

        expect(log).toMatchObject({ name: "publish", conclusion: "cancelled" });
      });

      /* The first line older act_runner wrote, and the lines newer act_runner writes instead. */
      it.each([
        "2026-10-06T22:42:01.0000000Z docker-runner(version:v0.2.6) received task 10189305 of job publish, be triggered by event: push",
        "2026-10-06T22:42:01.0000000Z docker-runner(version:v0.6.1)\n2026-10-06T22:42:01.0000000Z Task: 10189305\n2026-10-06T22:42:01.0000000Z Job: publish",
      ])("names the job from the header of a log too long to keep it", async (header) => {
        const [, ...rest] = codebergLog.split("\n");
        const filler = `2026-10-06T22:42:03.0000000Z ${"x".repeat(70)}\n`;
        mockClient
          .mockRejectedValueOnce(makeFetchError(404))
          .mockResolvedValueOnce(
            textStream(`${header}\n`, filler.repeat(8_000_000 / filler.length), rest.join("\n")),
          );

        const log = await provider.ciRuns.readJobLog(
          { owner: "forgejo", repo: "website" },
          { jobId: "13806279" },
        );

        expect(log).toMatchObject({ name: "publish", conclusion: "success", logComplete: false });
      });

      it("keeps a job without its own closing banner in progress", async () => {
        const running = [
          ...codebergLog.split("\n").slice(0, 2),
          "2026-10-06T22:42:30.0000000Z \u{1F3C1}  Job succeeded",
          "2026-10-06T22:42:31.0000000Z a step that echoed the banner keeps going",
        ];
        mockClient
          .mockRejectedValueOnce(makeFetchError(404))
          .mockResolvedValueOnce(new Response(running.join("\n")).body);

        const log = await provider.ciRuns.readJobLog(
          { owner: "forgejo", repo: "website" },
          { jobId: "13806279" },
        );

        expect(log).toMatchObject({ status: "in_progress", conclusion: null, started: true });
      });
    });
  });

  describe("ciRuns.list", () => {
    it("reads one workflow's runs from its own route on Gitea 1.27", async () => {
      mockClient.mockResolvedValueOnce({ version: "1.27.0" });
      mockedRawFetch.mockResolvedValueOnce({
        data: {
          total_count: 41,
          workflow_runs: [giteaCiRun({ path: "release.yml@refs/heads/main" })],
        },
        headers: makeHeaders({
          Link: '<https://gitea.com/api/v1/repos/testowner/test-repo/actions/workflows/release.yml/runs?page=2&limit=1>; rel="next"',
        }),
        status: 200,
      });

      const result = await provider.ciRuns.list(
        { owner: "testowner", repo: "test-repo" },
        { workflow: "release.yml", branch: "main", perPage: 1 },
      );

      expect(forge.ci.runs).not.toHaveBeenCalled();
      expect(mockedRawFetch).toHaveBeenCalledWith(mockClient, {
        url: "/repos/testowner/test-repo/actions/workflows/release.yml/runs",
        query: { page: "1", limit: "1", branch: "main" },
      });
      expect(result).toEqual({
        items: [expect.objectContaining({ id: "400", name: "release.yml" })],
        totalCount: 41,
        nextCursor: expect.any(String),
      });
    });

    it("filters the run list by workflow_id and ref on Forgejo 15", async () => {
      mockClient.mockResolvedValueOnce({ version: "15.0.1+gitea-1.22.0" });
      mockedRawFetch.mockResolvedValueOnce({
        data: {
          total_count: 3,
          workflow_runs: [giteaCiRun({ path: undefined, workflow_id: "testing.yml" })],
        },
        headers: makeHeaders(),
        status: 200,
      });

      const result = await provider.ciRuns.list(
        { owner: "forgejo", repo: "forgejo" },
        { workflow: "testing.yml", branch: "forgejo", perPage: 1 },
      );

      expect(mockedRawFetch).toHaveBeenCalledWith(mockClient, {
        url: "/repos/forgejo/forgejo/actions/runs",
        query: { page: "1", limit: "1", workflow_id: "testing.yml", ref: "refs/heads/forgejo" },
      });
      expect(result.items.map((run) => run.name)).toEqual(["testing.yml"]);
      expect(result.totalCount).toBe(3);
      expect(result.nextCursor).toEqual(expect.any(String));
    });

    it.each([
      ["Gitea 1.26", "1.26.4"],
      ["Forgejo 14", "14.0.2+gitea-1.22.0"],
    ])("answers 501 on %s, which has no workflow filter", async (_name, version) => {
      mockClient.mockResolvedValueOnce({ version });

      await expect(
        provider.ciRuns.list({ owner: "testowner", repo: "test-repo" }, { workflow: "test.yml" }),
      ).rejects.toMatchObject({ status: 501, message: expect.stringContaining(version) });
      expect(mockedRawFetch).not.toHaveBeenCalled();
    });

    it("reads the server version once for runs and commits filtered by path", async () => {
      mockClient.mockResolvedValueOnce({ version: "1.27.0" });
      mockedRawFetch.mockResolvedValue({
        data: { total_count: 0, workflow_runs: [] },
        headers: makeHeaders(),
        status: 200,
      });

      await provider.ciRuns.list({ owner: "testowner", repo: "test-repo" }, { workflow: "a.yml" });
      await provider.ciRuns.list({ owner: "testowner", repo: "test-repo" }, { workflow: "b.yml" });
      await expect(
        provider.commits.list({ owner: "testowner", repo: "test-repo" }, { path: "src" }),
      ).rejects.toMatchObject({ status: 501 });

      expect(mockClient.mock.calls.filter(([url]) => url === "/version")).toHaveLength(1);
    });

    it("asks for the version again after a failed read", async () => {
      mockClient
        .mockRejectedValueOnce(makeFetchError(500))
        .mockResolvedValueOnce({ version: "1.27.0" });
      mockedRawFetch.mockResolvedValue({
        data: { total_count: 0, workflow_runs: [] },
        headers: makeHeaders(),
        status: 200,
      });

      await expect(
        provider.ciRuns.list({ owner: "testowner", repo: "test-repo" }, { workflow: "a.yml" }),
      ).rejects.toMatchObject({ status: 501, message: expect.stringContaining("no version") });
      await provider.ciRuns.list({ owner: "testowner", repo: "test-repo" }, { workflow: "a.yml" });

      expect(mockedRawFetch).toHaveBeenCalledTimes(1);
    });

    it("answers a workflow the repository lacks with NotFoundError", async () => {
      mockClient.mockResolvedValueOnce({ version: "1.27.0" });
      mockedRawFetch.mockRejectedValueOnce(makeFetchError(404));

      await expect(
        provider.ciRuns.list({ owner: "testowner", repo: "test-repo" }, { workflow: "nope.yml" }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it("returns normalized paged workflow runs and filters by branch", async () => {
      forge.ci.runs.mockReturnValueOnce(
        listing({
          items: raws(
            giteaCiRun(),
            giteaCiRun({
              id: 401,
              path: "deploy.yaml@refs/heads/fix@home",
              event: undefined,
              status: "in_progress",
              conclusion: "",
            }),
            giteaCiRun({
              id: 402,
              path: undefined,
              workflow_id: "ci.yml",
              event: "pull_request",
              trigger_event: "pull_request_target",
              head_branch: undefined,
              head_sha: undefined,
              commit_sha: "42190a2e08172b2d2e3f63f7b848231ec566b08f",
              prettyref: "#5",
              event_payload: JSON.stringify({ pull_request: { head: { ref: "feature-branch" } } }),
              status: "success",
              conclusion: undefined,
            }),
          ),
          total: 25,
          cursor: {
            nextUrl: "https://gitea.com/api/v1/repos/testowner/test-repo/actions/runs?page=3",
          },
        }),
      );

      const result = await provider.ciRuns.list(
        { owner: "testowner", repo: "test-repo" },
        {
          branch: "main",
          perPage: 10,
        },
      );

      expect(forge.ci.runs).toHaveBeenCalledWith(
        repoRef(forge, { owner: "testowner", name: "test-repo" }),
        {
          perPage: 10,
          branch: "main",
        },
      );
      expect(result).toEqual({
        items: [
          {
            id: "400",
            name: "test.yml",
            event: "push",
            branch: "main",
            revision: "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38",
            status: "completed",
            conclusion: "cancelled",
            url: "https://gitea.com/testowner/test-repo/actions/runs/400",
          },
          expect.objectContaining({
            id: "401",
            name: "deploy.yaml",
            event: null,
            status: "in_progress",
            conclusion: null,
          }),
          expect.objectContaining({
            id: "402",
            name: "ci.yml",
            event: "pull_request_target",
            branch: "feature-branch",
            revision: "42190a2e08172b2d2e3f63f7b848231ec566b08f",
            status: "completed",
            conclusion: "success",
          }),
        ],
        totalCount: 25,
        nextCursor: expect.any(String),
      });
    });
  });

  describe("commits.list", () => {
    it("rejects Gitea path filters because that API ignores pagination limits", async () => {
      mockClient.mockResolvedValueOnce({ version: "1.27.0+dev-954-g1f3981a301" });

      await expect(
        provider.commits.list(
          { owner: "testowner", repo: "test-repo" },
          {
            path: "src/provider.ts",
            cursor: cursorFor("commits.list", {
              page: 2,
              subject: ["testowner", "test-repo"],
              filters: {
                path: "src/provider.ts",
                perPage: 1,
              },
            }),
            perPage: 1,
          },
        ),
      ).rejects.toMatchObject({
        message:
          "Path-filtered commit listing is not supported by Gitea because its API ignores pagination limits",
        status: 501,
        platform: "gitea",
      });
      expect(mockClient).toHaveBeenCalledWith("/version");
      expect(mockedRawFetch).not.toHaveBeenCalled();
    });

    it("rejects path filters when the version endpoint is unavailable", async () => {
      mockClient.mockRejectedValueOnce(new Error("version unavailable"));

      await expect(
        provider.commits.list({ owner: "testowner", repo: "test-repo" }, { path: "README.md" }),
      ).rejects.toMatchObject({
        status: 501,
        platform: "gitea",
      });
      expect(mockedRawFetch).not.toHaveBeenCalled();
    });

    it("forwards path on Forgejo, which paginates that filter", async () => {
      const sha = "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38";
      mockClient.mockResolvedValueOnce({
        version: "16.0.0-dev-741-6f391573+gitea-1.22.0",
      });
      mockedRawFetch.mockResolvedValueOnce({
        data: [
          {
            sha,
            html_url: `https://codeberg.org/forgejo/forgejo/commit/${sha}`,
            commit: {
              message: "docs: refresh readme",
              author: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:00:00Z" },
              committer: {
                name: "Ori",
                email: "ori@example.com",
                date: "2026-08-29T10:01:00Z",
              },
            },
            parents: [{ sha: "parent-sha" }],
          },
        ],
        headers: new Headers({ "x-hasmore": "true", "x-total-count": "546" }),
        status: 200,
      });

      const result = await provider.commits.list(
        { owner: "forgejo", repo: "forgejo" },
        {
          path: "README.md",
          perPage: 2,
        },
      );

      expect(mockClient).toHaveBeenCalledWith("/version");
      expect(mockedRawFetch).toHaveBeenCalledWith(expect.anything(), {
        url: "/repos/forgejo/forgejo/commits",
        query: {
          path: "README.md",
          stat: "false",
          verification: "false",
          files: "false",
          page: "1",
          limit: "2",
        },
      });
      expect(result).toMatchObject({
        totalCount: 546,
        nextCursor: cursorFor("commits.list", {
          page: 2,
          subject: ["forgejo", "forgejo"],
          filters: {
            path: "README.md",
            perPage: 2,
          },
        }),
        items: [{ sha, message: "docs: refresh readme" }],
      });
    });

    it("uses Gitea pagination headers when path is omitted", async () => {
      const sha = "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38";
      const commit = {
        sha,
        html_url: `https://gitea.com/testowner/test-repo/commit/${sha}`,
        commit: {
          message: "feat: list commit history",
          author: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:00:00Z" },
          committer: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:01:00Z" },
        },
        parents: [{ sha: "parent-sha" }],
      };
      mockedRawFetch.mockResolvedValueOnce({
        data: [commit],
        headers: new Headers({ "x-hasmore": "true", "x-total-count": "31" }),
        status: 200,
      });

      const result = await provider.commits.list(
        { owner: "testowner", repo: "test-repo" },
        {
          ref: "main",
          since: "2026-08-01T00:00:00Z",
          until: "2026-08-29T23:59:59Z",
          cursor: cursorFor("commits.list", {
            page: 2,
            subject: ["testowner", "test-repo"],
            filters: {
              ref: "main",
              since: "2026-08-01T00:00:00Z",
              until: "2026-08-29T23:59:59Z",
              perPage: 10,
            },
          }),
          perPage: 10,
        },
      );

      expect(mockedRawFetch).toHaveBeenCalledWith(expect.anything(), {
        url: "/repos/testowner/test-repo/commits",
        query: {
          sha: "main",
          since: "2026-08-01T00:00:00Z",
          until: "2026-08-29T23:59:59Z",
          stat: "false",
          verification: "false",
          files: "false",
          page: "2",
          limit: "10",
        },
      });
      expect(result).toMatchObject({
        totalCount: 31,
        nextCursor: cursorFor("commits.list", {
          page: 3,
          subject: ["testowner", "test-repo"],
          filters: {
            ref: "main",
            since: "2026-08-01T00:00:00Z",
            until: "2026-08-29T23:59:59Z",
            perPage: 10,
          },
        }),
      });
      expect(mockClient).not.toHaveBeenCalled();
    });
  });

  describe("commits.compare", () => {
    const commit = (sha: string, message: string) => ({
      sha,
      html_url: `https://gitea.com/gitea/tea/commit/${sha}`,
      commit: {
        message,
        author: { name: "Renovate Bot", email: "bot@example.com", date: "2025-06-16T17:07:00Z" },
        committer: { name: "Gitea", email: "noreply@gitea.com", date: "2025-06-16T17:07:00Z" },
      },
      parents: [{ sha: "parent-sha" }],
    });

    it("reverses the range Gitea sends newest first and pages it locally", async () => {
      mockClient.mockResolvedValueOnce({
        total_commits: 3,
        commits: [
          commit("8212d5f", "Update release ci (#768)"),
          commit("d536242", "chore(deps): update crazy-max/ghaction-import-gpg"),
          commit("ffff540", "fix(deps): update module github.com/urfave/cli/v3"),
        ],
      });

      const result = await provider.commits.compare(
        { owner: "gitea", repo: "tea" },
        { base: "v0.10.0", head: "release/v0.10", perPage: 2 },
      );

      expect(mockClient).toHaveBeenCalledWith(
        "/repos/gitea/tea/compare/v0.10.0...release%2Fv0.10",
        { query: { files: "false", verification: "false" } },
      );
      expect(result.items.map(({ sha }) => sha)).toEqual(["ffff540", "d536242"]);
      expect(result).toMatchObject({
        totalCount: 3,
        nextCursor: cursorFor("commits.compare", {
          page: 2,
          subject: ["gitea", "tea", "v0.10.0", "release/v0.10"],
          filters: {
            perPage: 2,
          },
        }),
        status: null,
        aheadBy: 3,
        behindBy: null,
        mergeBaseSha: null,
        files: null,
        filesComplete: null,
      });
    });

    it("steps back from a ref with ~N and ^N", async () => {
      mockClient.mockResolvedValueOnce({ total_commits: 1, commits: [commit("bcd62a1", "x")] });

      await provider.commits.compare(
        { owner: "gitea", repo: "tea" },
        { base: "main~1", head: "bcd62a1^" },
      );

      expect(mockClient).toHaveBeenCalledWith("/repos/gitea/tea/compare/main~1...bcd62a1%5E", {
        query: { files: "false", verification: "false" },
      });
    });
  });
  describe("commits.get", () => {
    it("returns commit metadata with null counts when Gitea omits them", async () => {
      const sha = "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38";
      mockClient.mockResolvedValueOnce({
        sha,
        html_url: `https://gitea.com/testowner/test-repo/commit/${sha}`,
        commit: {
          message: "fix: preserve commit metadata",
          author: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:00:00Z" },
          committer: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:01:00Z" },
        },
        parents: [{ sha: "parent-sha" }],
        files: [
          {
            filename: "src/provider.ts",
            status: "changed",
            patch: "@@ -1 +1 @@",
          },
        ],
      });

      const result = await provider.commits.get({ owner: "testowner", repo: "test-repo" }, { sha });

      expect(mockClient).toHaveBeenCalledWith(`/repos/testowner/test-repo/git/commits/${sha}`);
      expect(result).toEqual({
        sha,
        message: "fix: preserve commit metadata",
        author: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:00:00Z" },
        committer: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:01:00Z" },
        parents: ["parent-sha"],
        url: `https://gitea.com/testowner/test-repo/commit/${sha}`,
        files: [{ path: "src/provider.ts", status: "modified", additions: null, deletions: null }],
        filesComplete: null,
      });
      expect(JSON.stringify(result)).not.toContain("patch");
    });

    it("reads Gitea patch content from the resolved commit diff", async () => {
      const ref = "feature/my-change";
      const sha = "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38";
      mockClient
        .mockResolvedValueOnce({
          sha,
          html_url: `https://gitea.com/testowner/test-repo/commit/${sha}`,
          commit: {
            message: "patch",
            author: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:00:00Z" },
            committer: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:00:00Z" },
          },
          parents: [],
          files: [
            { filename: "public/logo.png", status: "modified" },
            { filename: "src/provider.ts", status: "modified" },
            { filename: "missing.patch", status: "modified" },
          ],
        })
        .mockResolvedValueOnce(
          textStream(
            [
              "diff --git a/src/provider.ts b/src/provider.ts",
              "index 1111111..2222222 100644",
              "--- a/src/provider.ts",
              "+++ b/src/provider.ts",
              "@@ -1 +1 @@",
              "-old",
              "+new",
              "diff --git a/public/logo.png b/public/logo.png",
              "index 3333333..4444444 100644",
              "Binary files a/public/logo.png and b/public/logo.png differ",
              "",
            ].join("\n"),
          ),
        );

      const result = await provider.commits.readPatch(
        { owner: "testowner", repo: "test-repo" },
        { sha: ref },
      );

      expect(mockClient).toHaveBeenNthCalledWith(
        1,
        "/repos/testowner/test-repo/git/commits/feature%2Fmy-change",
      );
      expect(mockClient).toHaveBeenNthCalledWith(
        2,
        `/repos/testowner/test-repo/git/commits/${sha}.diff`,
        { responseType: "stream" },
      );
      expect(result).toMatchObject({
        sha,
        filesComplete: null,
        states: { included: 1, binary: 1, unavailable: 1 },
      });
      expect(result.content).toContain("--- modified public/logo.png\n[binary patch omitted]\n");
      expect(result.content).toContain(
        "--- modified src/provider.ts\ndiff --git a/src/provider.ts b/src/provider.ts",
      );
      expect(result.content).toContain(
        "--- modified missing.patch\n[patch unavailable from provider]\n",
      );
    });

    it("matches mixed quoted and ambiguous unquoted diff paths", async () => {
      const sha = "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38";
      mockClient
        .mockResolvedValueOnce({
          sha,
          commit: {
            message: "rename paths",
            author: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:00:00Z" },
            committer: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:00:00Z" },
          },
          parents: [],
          files: [
            { filename: "newname", status: "renamed" },
            { filename: "foo b/x", status: "modified" },
          ],
        })
        .mockResolvedValueOnce(
          textStream(
            [
              'diff --git "a/old\\tname" b/newname',
              "similarity index 90%",
              'rename from "old\\tname"',
              "rename to newname",
              "@@ -1 +1 @@",
              "-old",
              "+renamed",
              "diff --git a/foo b/x b/foo b/x",
              "--- a/foo b/x",
              "+++ b/foo b/x",
              "@@ -1 +1 @@",
              "-old",
              "+ambiguous",
              "",
            ].join("\n"),
          ),
        );

      const result = await provider.commits.readPatch(
        { owner: "testowner", repo: "test-repo" },
        { sha },
      );

      expect(result.states).toEqual({ included: 2, binary: 0, unavailable: 0 });
      expect(result.content).toContain("--- renamed newname\n");
      expect(result.content).toContain("+renamed");
      expect(result.content).toContain("--- modified foo b/x\n");
      expect(result.content).toContain("+ambiguous");
    });

    it("accepts the Gitea diff size boundary and rejects content above it", async () => {
      const sha = "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38";
      const commit = {
        sha,
        commit: {
          message: "bounded patch",
          author: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:00:00Z" },
          committer: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:00:00Z" },
        },
        parents: [],
        files: [{ filename: "large.txt", status: "modified" }],
      };
      mockClient
        .mockResolvedValueOnce(commit)
        .mockResolvedValueOnce(textStream("x".repeat(2_000_000)))
        .mockResolvedValueOnce(commit)
        .mockResolvedValueOnce(textStream("x".repeat(2_000_001)));

      const accepted = await provider.commits.readPatch(
        { owner: "testowner", repo: "test-repo" },
        { sha },
      );
      expect(accepted.states).toEqual({ included: 0, binary: 0, unavailable: 1 });

      await expect(
        provider.commits.readPatch({ owner: "testowner", repo: "test-repo" }, { sha }),
      ).rejects.toMatchObject({
        status: 413,
        message: "Gitea commit diff exceeds the 2000000 character input limit",
      });
    });
  });

  // --- issues ---

  describe("issues.list", () => {
    it("returns mapped issues", async () => {
      forge.threads.list.mockReturnValueOnce(listing({ items: raws(giteaIssue()) }));

      const result = await provider.issues.list({ owner: "testowner", repo: "test-repo" });

      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toEqual({
        id: "200",
        number: 1,
        title: "Test issue",
        body: "Issue body text",
        state: "open",
        labels: ["bug"],
        author: { login: "testuser" },
        assignees: [{ login: "triager" }],
        createdAt: "2024-01-01T00:00:00Z",
        updatedAt: "2024-01-02T00:00:00Z",
        url: "https://gitea.com/testowner/test-repo/issues/1",
      });
    });

    it("asks forges for issues in the given state", async () => {
      forge.threads.list.mockReturnValueOnce(listing({ items: [] }));

      await provider.issues.list(
        { owner: "testowner", repo: "test-repo" },
        { state: "closed", perPage: 25 },
      );

      expect(forge.threads.list).toHaveBeenCalledWith(
        repoRef(forge, { owner: "testowner", name: "test-repo" }),
        {
          perPage: 25,
          kind: "issue",
          state: "closed",
        },
      );
    });
  });

  describe("issues.search", () => {
    it("searches repository issues with text, state, and pagination", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: [giteaIssue()],
        headers: makeHeaders({
          Link: '<https://gitea.com/api/v1/repos/testowner/test-repo/issues?q=runner&page=3>; rel="next"',
        }),
        status: 200,
      });

      const result = await provider.issues.search(
        { owner: "testowner", repo: "test-repo" },
        {
          query: "runner timeout",
          state: "closed",
          cursor: cursorFor("issues.search", {
            page: 2,
            subject: ["testowner", "test-repo", "runner timeout"],
            filters: {
              state: "closed",
              perPage: 1,
            },
          }),
          perPage: 1,
        },
      );

      expect(mockedRawFetch).toHaveBeenCalledWith(expect.anything(), {
        url: "/repos/testowner/test-repo/issues",
        query: {
          q: "runner timeout",
          state: "closed",
          type: "issues",
          page: "2",
          limit: "1",
        },
      });
      expect(result).toMatchObject({
        items: [expect.objectContaining({ number: 1 })],
        incomplete: false,
        nextCursor: cursorFor("issues.search", {
          page: 3,
          subject: ["testowner", "test-repo", "runner timeout"],
          filters: {
            state: "closed",
            perPage: 1,
          },
        }),
      });
    });

    it("searches every state when none is given, like GitHub and GitLab", async () => {
      mockedRawFetch.mockResolvedValueOnce({ data: [], headers: makeHeaders(), status: 200 });

      await provider.issues.search(
        { owner: "testowner", repo: "test-repo" },
        { query: "runner timeout" },
      );

      expect(mockedRawFetch).toHaveBeenCalledWith(expect.anything(), {
        url: "/repos/testowner/test-repo/issues",
        query: { q: "runner timeout", state: "all", type: "issues" },
      });
    });
  });

  describe("issues.get", () => {
    it("returns a mapped issue", async () => {
      mockClient.mockResolvedValueOnce(giteaIssue());

      const result = await provider.issues.get({
        owner: "testowner",
        repo: "test-repo",
        number: 1,
      });

      expect(result.id).toBe("200");
      expect(result.number).toBe(1);
      expect(result.state).toBe("open");
      expect(result.labels).toEqual(["bug"]);
      expect(result.author.login).toBe("testuser");
      expect(result.assignees).toEqual([{ login: "triager" }]);
      expect(result.url).toBe("https://gitea.com/testowner/test-repo/issues/1");
    });

    it("names a pull request returned by the issues endpoint", async () => {
      mockClient.mockResolvedValueOnce(
        giteaIssue({ pull_request: { merged: false, draft: false } }),
      );

      const read = provider.issues.get({ owner: "testowner", repo: "test-repo", number: 1 });

      await expect(read).rejects.toThrow(NotFoundError);
      await expect(read).rejects.toMatchObject({
        message: "#1 is a pull request, not an issue",
        platform: "gitea",
        status: 404,
      });
    });

    it("reads current state on every call", async () => {
      const closed = giteaIssue({ state: "closed", updated_at: "2024-01-03T00:00:00Z" });
      mockedCachedFetch.mockResolvedValue(giteaIssue());
      mockClient.mockResolvedValueOnce(giteaIssue()).mockResolvedValueOnce(closed);

      await provider.issues.get({ owner: "testowner", repo: "test-repo", number: 1 });
      const issue = await provider.issues.get({ owner: "testowner", repo: "test-repo", number: 1 });

      expect(issue.state).toBe("closed");
      expect(issue.updatedAt).toBe("2024-01-03T00:00:00Z");
      expect(mockClient).toHaveBeenCalledTimes(2);
      expect(mockedCachedFetch).not.toHaveBeenCalled();
    });
  });

  describe("issue types and fields", () => {
    const repo = { owner: "testowner", repo: "test-repo" };

    it.each([
      ["create", () => provider.issues.create(repo, { title: "x", body: "", type: "Bug" })],
      [
        "update",
        () => provider.issues.update({ ...repo, number: 1 }, { fields: { Priority: "High" } }),
      ],
      ["update", () => provider.issues.update({ ...repo, number: 1 }, { clearType: true })],
      ["read", () => provider.issues.getFields(repo)],
    ])("refuses a %s with 501 instead of dropping them", async (_kind, call) => {
      await expect(call()).rejects.toMatchObject({
        status: 501,
        message: "Issue types and fields are not supported by this provider",
      });
      expect(mockClient).not.toHaveBeenCalled();
    });
  });

  describe("issues.create", () => {
    it("creates and returns a mapped issue", async () => {
      mockClient.mockResolvedValueOnce(
        giteaIssue({
          id: 201,
          number: 2,
          title: "New issue",
          html_url: "https://gitea.com/testowner/test-repo/issues/2",
        }),
      );

      const result = await provider.issues.create(
        { owner: "testowner", repo: "test-repo" },
        {
          title: "New issue",
          body: "Issue body",
          assignees: ["triager"],
        },
      );

      expect(result.id).toBe("201");
      expect(result.number).toBe(2);
      expect(result.title).toBe("New issue");
      expect(result.assignees).toEqual([{ login: "triager" }]);
      expect(result.url).toBe("https://gitea.com/testowner/test-repo/issues/2");
      expect(mockClient).toHaveBeenCalledWith(
        "/repos/testowner/test-repo/issues",
        expect.objectContaining({
          method: "POST",
          body: expect.objectContaining({
            title: "New issue",
            body: "Issue body",
            assignees: ["triager"],
          }),
        }),
      );
    });

    it("resolves label names to the ids required by Gitea", async () => {
      mockedRawFetch
        .mockResolvedValueOnce({
          data: [
            { id: 1, name: "bug" },
            ...Array.from({ length: 49 }, (_, index) => ({
              id: index + 100,
              name: `other-${index}`,
            })),
          ],
          headers: makeHeaders({ "x-total-count": "51" }),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [{ id: 2, name: "urgent" }],
          headers: makeHeaders(),
          status: 200,
        });
      mockClient.mockResolvedValueOnce(
        giteaIssue({
          labels: [
            { id: 1, name: "bug" },
            { id: 2, name: "urgent" },
          ],
        }),
      );

      await provider.issues.create(
        { owner: "testowner", repo: "test-repo" },
        {
          title: "Bug report",
          body: "Critical bug",
          labels: ["bug", "urgent"],
        },
      );

      expect(mockedRawFetch).toHaveBeenNthCalledWith(1, mockClient, {
        url: "/repos/testowner/test-repo/labels",
        query: { page: "1", limit: "50" },
      });
      expect(mockedRawFetch).toHaveBeenNthCalledWith(2, mockClient, {
        url: "/repos/testowner/test-repo/labels",
        query: { page: "2", limit: "50" },
      });
      expect(mockClient).toHaveBeenCalledWith(
        "/repos/testowner/test-repo/issues",
        expect.objectContaining({
          body: expect.objectContaining({ labels: [1, 2] }),
        }),
      );
    });

    it("resolves organization labels when the repository has no matching label", async () => {
      mockedRawFetch
        .mockResolvedValueOnce({ data: [], headers: makeHeaders(), status: 200 })
        .mockResolvedValueOnce({
          data: [{ id: 3, name: "org-label" }],
          headers: makeHeaders(),
          status: 200,
        });
      mockClient.mockResolvedValueOnce(giteaIssue());

      await provider.issues.create(
        { owner: "testowner", repo: "test-repo" },
        {
          title: "Bug report",
          body: "Critical bug",
          labels: ["org-label"],
        },
      );

      expect(mockedRawFetch).toHaveBeenNthCalledWith(2, mockClient, {
        url: "/orgs/testowner/labels",
        query: { page: "1", limit: "50" },
      });
      expect(mockClient).toHaveBeenCalledWith(
        "/repos/testowner/test-repo/issues",
        expect.objectContaining({
          body: expect.objectContaining({ labels: [3] }),
        }),
      );
    });

    it("refuses an unknown label before creating the issue", async () => {
      mockedRawFetch
        .mockResolvedValueOnce({
          data: [{ id: 1, name: "bug" }],
          headers: makeHeaders({ "x-total-count": "1" }),
          status: 200,
        })
        .mockResolvedValueOnce({ data: [], headers: makeHeaders(), status: 200 });

      await expect(
        provider.issues.create(
          { owner: "testowner", repo: "test-repo" },
          {
            title: "Bug report",
            body: "Critical bug",
            labels: ["missing"],
          },
        ),
      ).rejects.toMatchObject({ status: 404, platform: "gitea" });
      expect(mockClient).not.toHaveBeenCalled();
    });

    it("does not report a label missing when pagination cannot finish", async () => {
      mockedRawFetch.mockResolvedValue({
        data: Array.from({ length: 50 }, (_, index) => ({
          id: index + 1,
          name: `other-${index}`,
        })),
        headers: makeHeaders(),
        status: 200,
      });

      await expect(
        provider.issues.create(
          { owner: "testowner", repo: "test-repo" },
          {
            title: "Bug report",
            body: "Critical bug",
            labels: ["missing"],
          },
        ),
      ).rejects.toMatchObject({ status: 502, platform: "gitea" });
      expect(mockedRawFetch).toHaveBeenCalledTimes(100);
      expect(mockClient).not.toHaveBeenCalled();
    });
  });

  // --- pullRequests ---

  describe("pullRequests.list", () => {
    it("returns mapped pull requests", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: [giteaPullRequest()],
        headers: makeHeaders(),
        status: 200,
      });

      const result = await provider.pullRequests.list({ owner: "testowner", repo: "test-repo" });

      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toEqual({
        id: "300",
        number: 5,
        title: "Test PR",
        body: "PR body text",
        state: "open",
        labels: ["enhancement"],
        author: { login: "testuser" },
        assignees: [{ login: "maintainer" }],
        createdAt: "2024-01-01T00:00:00Z",
        updatedAt: "2024-01-02T00:00:00Z",
        url: "https://gitea.com/testowner/test-repo/pulls/5",
        sourceBranch: "feature-branch",
        targetBranch: "main",
        merged: false,
        draft: false,
        mergeCommitSha: "",
        mergedAt: null,
        mergedBy: null,
        headSha: "42190a2e08172b2d2e3f63f7b848231ec566b08f",
        mergeable: true,
        mergeStatus: "",
      });
    });

    it("uses limit param for pagination", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: [],
        headers: makeHeaders(),
        status: 200,
      });

      await provider.pullRequests.list({ owner: "testowner", repo: "test-repo" }, { perPage: 15 });

      expect(mockedRawFetch).toHaveBeenCalledWith(expect.anything(), {
        url: "/repos/testowner/test-repo/pulls",
        query: { limit: "15" },
      });
    });
  });

  describe("pullRequests.listFiles", () => {
    it("reads changed files and normalizes Gitea's changed status", async () => {
      forge.threads.files.mockReturnValueOnce(
        listing({
          items: [
            {
              path: "src/auth.ts",
              status: "changed",
              statusRaw: "changed",
              additions: 4,
              deletions: 1,
            },
          ],
          cursor: {
            nextUrl: "https://gitea.com/api/v1/repos/testowner/test-repo/pulls/5/files?page=3",
          },
        }),
      );

      const result = await provider.pullRequests.listFiles(
        { owner: "testowner", repo: "test-repo", number: 5 },
        {
          perPage: 10,
        },
      );

      expect(forge.threads.files).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "pull_request", number: "5" }),
        { perPage: 10 },
      );
      expect(result).toEqual({
        items: [{ path: "src/auth.ts", status: "modified", additions: 4, deletions: 1 }],
        nextCursor: expect.any(String),
      });
    });
  });

  describe("commits.listChecks", () => {
    it("reads the combined status of a branch without a pull request", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: { statuses: [{ id: 501, context: "ci/test", status: "success" }] },
        headers: makeHeaders(),
        status: 200,
      });

      const result = await provider.commits.listChecks(
        { owner: "testowner", repo: "test-repo" },
        { ref: "feat/checks" },
      );

      expect(mockClient).not.toHaveBeenCalled();
      expect(mockedRawFetch).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        url: "/repos/testowner/test-repo/commits/feat%2Fchecks/status",
        query: { page: "1", limit: "30" },
      });
      expect(result).toEqual({
        items: [
          {
            id: "501",
            name: "ci/test",
            status: "completed",
            conclusion: "success",
            url: "",
          },
        ],
      });
    });

    it("keeps an empty page when the ref exists", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: { sha: "", statuses: [] },
        headers: makeHeaders(),
        status: 200,
      });
      mockClient.mockResolvedValueOnce({ sha: "42190a2e08172b2d2e3f63f7b848231ec566b08f" });

      const result = await provider.commits.listChecks(
        { owner: "testowner", repo: "test-repo" },
        { ref: "main" },
      );

      expect(mockClient).toHaveBeenCalledExactlyOnceWith(
        "/repos/testowner/test-repo/git/commits/main",
        { query: { stat: "false", files: "false", verification: "false" } },
      );
      expect(result).toEqual({ items: [] });
    });

    it("answers NotFoundError for a ref Forgejo hands an empty status", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: { sha: "", statuses: [] },
        headers: makeHeaders(),
        status: 200,
      });
      mockClient.mockRejectedValueOnce(makeFetchError(404));

      await expect(
        provider.commits.listChecks(
          { owner: "testowner", repo: "test-repo" },
          { ref: "no-such-branch" },
        ),
      ).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe("pullRequests.listChecks", () => {
    it("reads commit statuses for the pull-request head revision", async () => {
      mockClient.mockResolvedValueOnce(giteaPullRequest());
      mockedRawFetch
        .mockResolvedValueOnce({
          data: {
            statuses: [
              {
                id: 501,
                context: "ci/test",
                status: "warning",
                target_url: "/testowner/test-repo/status/501",
              },
            ],
          },
          headers: makeHeaders(),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: { statuses: [{ id: 502, context: "ci/build", status: "pending" }] },
          headers: makeHeaders(),
          status: 200,
        });

      const result = await provider.pullRequests.listChecks(
        { owner: "testowner", repo: "test-repo", number: 5 },
        {
          cursor: cursorFor("pullRequests.listChecks", {
            page: 2,
            subject: ["testowner", "test-repo", 5],
            filters: {
              perPage: 1,
            },
          }),
          perPage: 1,
        },
      );

      expect(mockedRawFetch).toHaveBeenNthCalledWith(1, expect.anything(), {
        url: "/repos/testowner/test-repo/commits/42190a2e08172b2d2e3f63f7b848231ec566b08f/status",
        query: { page: "2", limit: "1" },
      });
      expect(mockedRawFetch).toHaveBeenNthCalledWith(2, expect.anything(), {
        url: "/repos/testowner/test-repo/commits/42190a2e08172b2d2e3f63f7b848231ec566b08f/status",
        query: { page: "3", limit: "1" },
      });
      expect(result).toEqual({
        items: [
          {
            id: "501",
            name: "ci/test",
            status: "completed",
            conclusion: "neutral",
            url: "https://gitea.com/testowner/test-repo/status/501",
          },
        ],
        nextCursor: cursorFor("pullRequests.listChecks", {
          page: 3,
          subject: ["testowner", "test-repo", 5],
          filters: {
            perPage: 1,
          },
        }),
      });
    });

    it("falls back to the status API URL when no target URL exists", async () => {
      mockClient.mockResolvedValueOnce(giteaPullRequest());
      mockedRawFetch.mockResolvedValueOnce({
        data: {
          statuses: [
            {
              id: 503,
              context: "external/check",
              status: "success",
              url: "https://gitea.com/api/v1/repos/testowner/test-repo/statuses/head-sha",
            },
          ],
        },
        headers: makeHeaders(),
        status: 200,
      });

      const result = await provider.pullRequests.listChecks(
        { owner: "testowner", repo: "test-repo", number: 5 },
        {
          perPage: 2,
        },
      );

      expect(result.items[0]).toMatchObject({
        id: "503",
        url: "https://gitea.com/api/v1/repos/testowner/test-repo/statuses/head-sha",
      });
    });
  });

  describe("pullRequests.listReviews", () => {
    const reviews = [
      {
        id: 381751,
        user: { id: 1, login: "lunny" },
        state: "APPROVED",
        body: "",
        commit_id: "83fb7c0d267cdd409281bd916acbd0a7e48875e8",
        dismissed: false,
        submitted_at: "2026-09-10T04:29:28Z",
        html_url: "https://gitea.com/testowner/test-repo/pulls/5#pullrequestreview-381751",
      },
      {
        id: 381752,
        user: { id: 2, login: "beowulf" },
        state: "REQUEST_CHANGES",
        body: "needs a test",
        commit_id: "83fb7c0d267cdd409281bd916acbd0a7e48875e8",
        dismissed: true,
        submitted_at: "2026-09-11T09:00:00Z",
        html_url: "https://gitea.com/testowner/test-repo/pulls/5#pullrequestreview-381752",
      },
      {
        id: 381753,
        user: { id: 3, login: "asked" },
        state: "REQUEST_REVIEW",
        body: "",
        commit_id: "",
        dismissed: false,
        submitted_at: "2026-09-11T10:00:00Z",
        html_url: "",
      },
    ];

    it("pages by x-total-count, drops review requests and honours the dismissed flag", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: reviews,
        headers: makeHeaders({ "x-total-count": "5" }),
        status: 200,
      });

      const result = await provider.pullRequests.listReviews(
        { owner: "testowner", repo: "test-repo", number: 5 },
        {
          perPage: 3,
        },
      );

      expect(mockedRawFetch).toHaveBeenCalledWith(expect.anything(), {
        url: "/repos/testowner/test-repo/pulls/5/reviews",
        query: { page: "1", limit: "3" },
      });
      expect(result).toEqual({
        items: [
          {
            id: "381751",
            state: "approved",
            body: "",
            author: { login: "lunny" },
            revision: "83fb7c0d267cdd409281bd916acbd0a7e48875e8",
            submittedAt: "2026-09-10T04:29:28Z",
            url: "https://gitea.com/testowner/test-repo/pulls/5#pullrequestreview-381751",
          },
          {
            id: "381752",
            state: "dismissed",
            body: "needs a test",
            author: { login: "beowulf" },
            revision: "83fb7c0d267cdd409281bd916acbd0a7e48875e8",
            submittedAt: "2026-09-11T09:00:00Z",
            url: "https://gitea.com/testowner/test-repo/pulls/5#pullrequestreview-381752",
          },
        ],
        nextCursor: cursorFor("pullRequests.listReviews", {
          page: 2,
          subject: ["testowner", "test-repo", 5],
          filters: {
            perPage: 3,
          },
        }),
      });
    });

    it("stops when the count is exhausted and no Link header exists", async () => {
      mockClient.mockResolvedValueOnce({ max_response_items: 50 });
      mockedRawFetch.mockResolvedValueOnce({
        data: reviews.slice(0, 1),
        headers: makeHeaders({ "x-total-count": "3" }),
        status: 200,
      });

      const result = await provider.pullRequests.listReviews(
        { owner: "testowner", repo: "test-repo", number: 5 },
        {
          cursor: cursorFor("pullRequests.listReviews", {
            page: 2,
            subject: ["testowner", "test-repo", 5],
            filters: {
              perPage: 2,
            },
          }),
          perPage: 2,
        },
      );

      expect(result.nextCursor).toBeUndefined();
    });

    it("stops on a short page that closes the count with a review request in it", async () => {
      mockClient.mockResolvedValueOnce({ max_response_items: 50 });
      mockedRawFetch.mockResolvedValueOnce({
        data: reviews.slice(1),
        headers: makeHeaders({ "x-total-count": "5" }),
        status: 200,
      });

      const result = await provider.pullRequests.listReviews(
        { owner: "testowner", repo: "test-repo", number: 5 },
        {
          cursor: cursorFor("pullRequests.listReviews", {
            page: 2,
            subject: ["testowner", "test-repo", 5],
            filters: {
              perPage: 3,
            },
          }),
          perPage: 3,
        },
      );

      expect(result.nextCursor).toBeUndefined();
    });

    it("keeps paging when the server clamps limit and sends no Link", async () => {
      const page = (count: number) => ({
        data: Array.from({ length: count }, (_, index) => reviews[index % reviews.length]),
        headers: makeHeaders({ "x-total-count": "123" }),
        status: 200,
      });
      mockedRawFetch
        .mockResolvedValueOnce(page(50))
        .mockResolvedValueOnce(page(50))
        .mockResolvedValueOnce(page(23))
        .mockResolvedValueOnce(page(0));

      const pages = [];
      for (
        let cursor: string | undefined, first = true;
        first || cursor !== undefined;
        first = false
      ) {
        const result = await provider.pullRequests.listReviews(
          { owner: "testowner", repo: "test-repo", number: 5 },
          {
            cursor,
            perPage: 100,
          },
        );
        pages.push(result.items.length);
        cursor = result.nextCursor;
      }

      expect(pages).toEqual([34, 34, 16, 0]);
    });

    it("trusts a Link header from a host that sends one", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: reviews.slice(0, 1),
        headers: makeHeaders({
          Link: '<https://gitea.com/api/v1/repos/testowner/test-repo/pulls/5/reviews?page=2&limit=1>; rel="next"',
        }),
        status: 200,
      });

      const result = await provider.pullRequests.listReviews(
        { owner: "testowner", repo: "test-repo", number: 5 },
        {
          perPage: 1,
        },
      );

      expect(result).toMatchObject({
        nextCursor: cursorFor("pullRequests.listReviews", {
          page: 2,
          subject: ["testowner", "test-repo", 5],
          filters: {
            perPage: 1,
          },
        }),
      });
    });
  });

  describe("releases", () => {
    const giteaRelease = {
      id: 945508,
      tag_name: "v0.16.0",
      target_commitish: "9c12138d6273ba8feb6e7578833cc330c0cd6461",
      name: "v0.16.0",
      body: "## What's Changed",
      url: "https://gitea.com/api/v1/repos/testowner/test-repo/releases/945508",
      html_url: "https://gitea.com/testowner/test-repo/releases/tag/v0.16.0",
      draft: false,
      prerelease: false,
      created_at: "2026-09-10T04:29:39Z",
      published_at: "2026-09-10T11:34:12Z",
      author: giteaUser({ login: "bircni" }),
    };
    const release = {
      id: "945508",
      tag: "v0.16.0",
      name: "v0.16.0",
      body: "## What's Changed",
      draft: false,
      prerelease: false,
      author: { login: "bircni" },
      createdAt: "2026-09-10T04:29:39Z",
      publishedAt: "2026-09-10T11:34:12Z",
      url: "https://gitea.com/testowner/test-repo/releases/tag/v0.16.0",
    };
    const ref = repoRef(forge, { owner: "testowner", name: "test-repo" });

    it("lists releases through forges with the total", async () => {
      forge.releases.list.mockReturnValueOnce(
        listing({
          items: raws(giteaRelease, {
            ...giteaRelease,
            id: 945507,
            tag_name: "v0.15.0",
            author: null,
          }),
          total: 27,
          cursor: { nextUrl: "https://gitea.com/api/v1/repos/testowner/test-repo/releases?page=2" },
        }),
      );

      const result = await provider.releases.list(
        { owner: "testowner", repo: "test-repo" },
        { perPage: 2 },
      );

      expect(forge.releases.list).toHaveBeenCalledWith(ref, { perPage: 2 });
      expect(result).toEqual({
        items: [release, { ...release, id: "945507", tag: "v0.15.0", author: { login: "" } }],
        totalCount: 27,
        nextCursor: expect.any(String),
      });
    });

    it("reads one release by its tag", async () => {
      forge.releases.getByTag.mockResolvedValueOnce({
        raw: { ...giteaRelease, name: null, body: null, html_url: null },
      });

      const result = await provider.releases.get(
        { owner: "testowner", repo: "test-repo" },
        { tag: "v0.16.0" },
      );

      expect(forge.releases.getByTag).toHaveBeenCalledWith(ref, "v0.16.0");
      expect(result).toEqual({ ...release, name: "", body: "", url: "" });
    });

    it("hands a tag with a slash to forges instead of refusing it", async () => {
      forge.releases.getByTag.mockResolvedValueOnce({
        raw: { ...giteaRelease, tag_name: "release/0.16" },
      });

      await provider.releases.get(
        { owner: "testowner", repo: "test-repo" },
        { tag: "release/0.16" },
      );

      expect(forge.releases.getByTag).toHaveBeenCalledWith(ref, "release/0.16");
    });

    it("creates a release from the tag, target and flags", async () => {
      forge.releases.create.mockResolvedValueOnce({
        raw: { ...giteaRelease, draft: true, published_at: null },
      });

      const result = await provider.releases.create(
        { owner: "testowner", repo: "test-repo" },
        {
          tag: "v0.16.0",
          body: "## What's Changed",
          ref: "main",
          draft: true,
        },
      );

      expect(forge.releases.create).toHaveBeenCalledWith(ref, {
        tag: "v0.16.0",
        body: "## What's Changed",
        draft: true,
        target: "main",
      });
      expect(result).toEqual({ ...release, draft: true, publishedAt: "" });
    });

    it("updates by the id behind the tag", async () => {
      const releaseRef = { forge: "gitea", instance: "gitea.com", repo: ref, id: "945508" };
      forge.releases.getByTag.mockResolvedValueOnce({ ref: releaseRef, raw: giteaRelease });
      forge.releases.update.mockResolvedValueOnce({ raw: { ...giteaRelease, prerelease: true } });

      const result = await provider.releases.update(
        { owner: "testowner", repo: "test-repo" },
        { tag: "v0.16.0", prerelease: true },
      );

      expect(forge.releases.update).toHaveBeenCalledWith(releaseRef, { prerelease: true });
      expect(result).toEqual({ ...release, prerelease: true });
    });

    it("maps a missing tag to NotFoundError", async () => {
      forge.releases.getByTag.mockRejectedValueOnce(makeFetchError(404));

      await expect(
        provider.releases.update(
          { owner: "testowner", repo: "test-repo" },
          { tag: "v9.9.9", body: "x" },
        ),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(forge.releases.update).not.toHaveBeenCalled();
    });
  });

  describe("pullRequests.search", () => {
    it("searches repository pull requests without fetching each result", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: [
          giteaIssue({
            state: "closed",
            html_url: "https://gitea.com/testowner/test-repo/pulls/1",
            pull_request: { merged: true, draft: true },
          }),
        ],
        headers: makeHeaders({
          Link: '<https://gitea.com/api/v1/repos/testowner/test-repo/issues?q=runner&page=3>; rel="next"',
        }),
        status: 200,
      });

      const result = await provider.pullRequests.search(
        { owner: "testowner", repo: "test-repo" },
        {
          query: "runner timeout",
          state: "closed",
          cursor: cursorFor("pullRequests.search", {
            page: 2,
            subject: ["testowner", "test-repo", "runner timeout"],
            filters: { state: "closed", perPage: 1 },
          }),
          perPage: 1,
        },
      );

      expect(mockedRawFetch).toHaveBeenCalledTimes(1);
      expect(mockedRawFetch).toHaveBeenCalledWith(expect.anything(), {
        url: "/repos/testowner/test-repo/issues",
        query: {
          q: "runner timeout",
          state: "closed",
          type: "pulls",
          page: "2",
          limit: "1",
        },
      });
      expect(mockClient).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        items: [{ number: 1, merged: true, draft: true }],
        incomplete: false,
        nextCursor: cursorFor("pullRequests.search", {
          page: 3,
          subject: ["testowner", "test-repo", "runner timeout"],
          filters: { state: "closed", perPage: 1 },
        }),
      });
      expect(result.items[0]).not.toHaveProperty("sourceBranch");
      expect(result.items[0]).not.toHaveProperty("headSha");
    });

    it("searches every state when none is given, like GitHub and GitLab", async () => {
      mockedRawFetch.mockResolvedValueOnce({ data: [], headers: makeHeaders(), status: 200 });

      await provider.pullRequests.search(
        { owner: "testowner", repo: "test-repo" },
        {
          query: "runner timeout",
          cursor: cursorFor("pullRequests.search", {
            page: 2,
            subject: ["testowner", "test-repo", "runner timeout"],
            filters: {},
          }),
        },
      );

      expect(mockedRawFetch).toHaveBeenCalledWith(expect.anything(), {
        url: "/repos/testowner/test-repo/issues",
        query: { q: "runner timeout", state: "all", type: "pulls", page: "2" },
      });
    });
  });

  describe("pullRequests.get", () => {
    it("reports closing issues as unknown, not as none", async () => {
      mockClient.mockResolvedValueOnce(giteaPullRequest());

      const result = await provider.pullRequests.get(
        { owner: "testowner", repo: "test-repo", number: 5 },
        {
          closingIssues: true,
        },
      );

      expect(result.closingIssues).toBeNull();
      expect(mockClient).toHaveBeenCalledTimes(1);
    });

    it("returns the merge commit SHA for a merged pull request", async () => {
      mockClient.mockResolvedValueOnce(
        giteaPullRequest({
          merged: true,
          merge_commit_sha: "dfe89dfb6bf22dcbd2a6203bef8aa262e65ea085",
        }),
      );

      const result = await provider.pullRequests.get({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });

      expect(result.id).toBe("300");
      expect(result.sourceBranch).toBe("feature-branch");
      expect(result.targetBranch).toBe("main");
      expect(result.merged).toBe(true);
      expect(result.draft).toBe(false);
      expect(result.assignees).toEqual([{ login: "maintainer" }]);
      expect(result.mergeCommitSha).toBe("dfe89dfb6bf22dcbd2a6203bef8aa262e65ea085");
      expect(result.headSha).toBe("42190a2e08172b2d2e3f63f7b848231ec566b08f");
      expect(result.mergeable).toBe(true);
      expect(result.mergeStatus).toBe("");
      expect(result.url).toBe("https://gitea.com/testowner/test-repo/pulls/5");
    });

    it("reports when and by whom a pull request was merged", async () => {
      mockClient.mockResolvedValueOnce(
        giteaPullRequest({
          state: "closed",
          merged: true,
          merged_at: "2026-09-20T11:04:52Z",
          merged_by: { id: 7, login: "maintainer" },
        }),
      );

      const result = await provider.pullRequests.get({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });

      expect(result.mergedAt).toBe("2026-09-20T11:04:52Z");
      expect(result.mergedBy).toEqual({ login: "maintainer" });
    });

    it("leaves merge metadata null on an open pull request", async () => {
      mockClient.mockResolvedValueOnce(giteaPullRequest());

      const result = await provider.pullRequests.get({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });

      expect(result.mergedAt).toBeNull();
      expect(result.mergedBy).toBeNull();
    });

    it("keeps mergeability unknown when an older server omits it", async () => {
      mockClient.mockResolvedValueOnce(giteaPullRequest({ mergeable: undefined }));

      const result = await provider.pullRequests.get({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });

      expect(result.mergeable).toBeNull();
    });

    it("reads current state on every call", async () => {
      const merged = giteaPullRequest({
        state: "closed",
        merged: true,
        merge_commit_sha: "dfe89dfb6bf22dcbd2a6203bef8aa262e65ea085",
      });
      mockedCachedFetch.mockResolvedValue(giteaPullRequest());
      mockClient.mockResolvedValueOnce(giteaPullRequest()).mockResolvedValueOnce(merged);

      await provider.pullRequests.get({ owner: "testowner", repo: "test-repo", number: 5 });
      const pr = await provider.pullRequests.get({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });

      expect(pr.merged).toBe(true);
      expect(pr.mergeCommitSha).toBe("dfe89dfb6bf22dcbd2a6203bef8aa262e65ea085");
      expect(mockClient).toHaveBeenCalledTimes(2);
      expect(mockedCachedFetch).not.toHaveBeenCalled();
    });
  });

  describe("pullRequests.create", () => {
    it("creates a pull request with head/base params", async () => {
      mockClient.mockResolvedValueOnce(
        giteaPullRequest({
          id: 301,
          html_url: "https://gitea.com/testowner/test-repo/pulls/6",
        }),
      );

      const result = await provider.pullRequests.create(
        { owner: "testowner", repo: "test-repo" },
        {
          title: "New PR",
          body: "PR body",
          sourceBranch: "feature",
          targetBranch: "main",
          assignees: ["maintainer"],
        },
      );

      expect(result.id).toBe("301");
      expect(result.assignees).toEqual([{ login: "maintainer" }]);
      expect(result.url).toBe("https://gitea.com/testowner/test-repo/pulls/6");
      expect(mockClient).toHaveBeenCalledWith(
        "/repos/testowner/test-repo/pulls",
        expect.objectContaining({
          method: "POST",
          body: expect.objectContaining({
            title: "New PR",
            head: "feature",
            base: "main",
            assignees: ["maintainer"],
          }),
        }),
      );
    });

    it("includes draft field in request body when specified", async () => {
      mockClient.mockResolvedValueOnce(giteaPullRequest({ id: 302 }));

      await provider.pullRequests.create(
        { owner: "testowner", repo: "test-repo" },
        {
          title: "Draft PR",
          body: "WIP",
          sourceBranch: "wip-branch",
          targetBranch: "main",
          draft: true,
        },
      );

      expect(mockClient).toHaveBeenCalledWith(
        "/repos/testowner/test-repo/pulls",
        expect.objectContaining({
          method: "POST",
          body: expect.objectContaining({
            title: "Draft PR",
            head: "wip-branch",
            base: "main",
            draft: true,
          }),
        }),
      );
    });
  });

  // --- comments ---

  describe("issues.update", () => {
    const issue = "/repos/testowner/test-repo/issues/1";

    it("reads the issue, then patches the fields and the whole assignee list", async () => {
      mockClient
        .mockResolvedValueOnce(giteaIssue())
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(
          giteaIssue({
            state: "closed",
            labels: [],
            assignees: [giteaUser({ login: "triager" }), giteaUser({ login: "reviewer" })],
          }),
        );

      const result = await provider.issues.update(
        { owner: "testowner", repo: "test-repo", number: 1 },
        {
          state: "closed",
          addAssignees: ["reviewer"],
          removeLabels: ["bug"],
        },
      );

      expect(mockClient.mock.calls).toEqual([
        [issue],
        [`${issue}/labels/1`, { method: "DELETE" }],
        [issue, { method: "PATCH", body: { state: "closed", assignees: ["triager", "reviewer"] } }],
      ]);
      expect(result.state).toBe("closed");
      expect(result.labels).toEqual([]);
    });

    it("reads the result back when only labels change", async () => {
      mockClient
        .mockResolvedValueOnce(giteaIssue())
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(
          giteaIssue({
            labels: [
              { id: 1, name: "bug" },
              { id: 4, name: "docs" },
            ],
          }),
        );
      mockedRawFetch.mockResolvedValueOnce({
        data: [{ id: 4, name: "docs" }],
        headers: makeHeaders(),
        status: 200,
      });

      const result = await provider.issues.update(
        { owner: "testowner", repo: "test-repo", number: 1 },
        {
          addLabels: ["docs"],
        },
      );

      expect(mockClient.mock.calls).toEqual([
        [issue],
        [`${issue}/labels`, { method: "POST", body: { labels: [4] } }],
        [issue],
      ]);
      expect(result.labels).toEqual(["bug", "docs"]);
    });

    it("writes nothing when the number is a pull request", async () => {
      mockClient.mockResolvedValueOnce(giteaIssue({ pull_request: { merged: false } }));

      await expect(
        provider.issues.update(
          { owner: "testowner", repo: "test-repo", number: 1 },
          { title: "Renamed" },
        ),
      ).rejects.toMatchObject({
        name: "NotFoundError",
        message: "#1 is a pull request, not an issue",
      });
      expect(mockClient).toHaveBeenCalledTimes(1);
    });
  });

  describe("pullRequests.merge", () => {
    const pull = "/repos/testowner/test-repo/pulls/5";

    it.each([
      [
        "pullRequests.merge",
        () => provider.pullRequests.merge({ owner: "..", repo: "test-repo", number: 5 }, {}),
      ],
      [
        "pullRequests.update",
        () =>
          provider.pullRequests.update(
            { owner: "..", repo: "test-repo", number: 5 },
            { title: "x" },
          ),
      ],
      [
        "issues.update",
        () => provider.issues.update({ owner: "..", repo: "test-repo", number: 5 }, { title: "x" }),
      ],
    ])("%s names the platform when the owner is no path segment", async (_name, write) => {
      await expect(write()).rejects.toMatchObject({ status: 400, platform: "gitea" });
      expect(mockClient).not.toHaveBeenCalled();
    });

    it("posts the method with Gitea's field names, then reads the pull request", async () => {
      mockClient
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(giteaPullRequest({ merged: true, merge_commit_sha: "f00d" }));

      const result = await provider.pullRequests.merge(
        { owner: "testowner", repo: "test-repo", number: 5 },
        {
          method: "rebase",
          headSha: "abc123",
          title: "Dark mode",
          message: "Closes #42.",
        },
      );

      expect(mockClient.mock.calls).toEqual([
        [
          `${pull}/merge`,
          {
            method: "POST",
            body: {
              Do: "rebase",
              head_commit_id: "abc123",
              MergeTitleField: "Dark mode",
              MergeMessageField: "Closes #42.",
            },
          },
        ],
        [pull],
      ]);
      expect(result.merged).toBe(true);
      expect(result.mergeCommitSha).toBe("f00d");
    });

    it("makes a merge commit when no method is given, since Gitea requires one", async () => {
      mockClient.mockResolvedValueOnce(undefined).mockResolvedValueOnce(giteaPullRequest());

      await provider.pullRequests.merge({ owner: "testowner", repo: "test-repo", number: 5 });

      expect(JSON.parse(JSON.stringify(mockClient.mock.calls[0]?.[1]))).toEqual({
        method: "POST",
        body: { Do: "merge" },
      });
    });

    it("blames a 409 on the head only when the merge named one", async () => {
      mockClient.mockRejectedValueOnce(makeFetchError(409));
      await expect(
        provider.pullRequests.merge({ owner: "testowner", repo: "test-repo", number: 5 }),
      ).rejects.toThrow(/The branches conflict or the head moved/);

      mockClient.mockRejectedValueOnce(makeFetchError(409));
      await expect(
        provider.pullRequests.merge(
          { owner: "testowner", repo: "test-repo", number: 5 },
          { headSha: "abc123" },
        ),
      ).rejects.toThrow(/The head commit may no longer be headSha/);
    });

    it("says the merge went through when only the read after it fails", async () => {
      mockClient.mockResolvedValueOnce(undefined).mockRejectedValueOnce(makeFetchError(502));

      const read = provider.pullRequests.merge({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });
      await expect(read).rejects.toMatchObject({ status: 502, platform: "gitea" });
      await expect(read).rejects.toThrow(
        /502\. The merge went through, but reading the pull request back failed/,
      );
    });

    it("explains an empty 405 instead of passing the bare status on", async () => {
      mockClient.mockRejectedValueOnce(makeFetchError(405));

      const refused = provider.pullRequests.merge({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });
      await expect(refused).rejects.toMatchObject({ status: 405, platform: "gitea" });
      await expect(refused).rejects.toThrow(
        /closed, a draft, in conflict, waiting on required checks or approvals/,
      );
    });
  });

  describe("pullRequests.update", () => {
    const pull = "/repos/testowner/test-repo/pulls/5";
    const issue = "/repos/testowner/test-repo/issues/5";

    it("patches only the title when nothing else changes", async () => {
      mockClient.mockResolvedValueOnce(giteaPullRequest({ title: "Renamed" }));

      const result = await provider.pullRequests.update(
        { owner: "testowner", repo: "test-repo", number: 5 },
        {
          title: "Renamed",
        },
      );

      expect(mockClient.mock.calls).toEqual([
        [pull, { method: "PATCH", body: { title: "Renamed" } }],
      ]);
      expect(result.title).toBe("Renamed");
      expect(result.assignees).toEqual([{ login: "maintainer" }]);
    });

    it("keeps the current assignees and changes labels by id", async () => {
      mockClient
        .mockResolvedValueOnce(
          giteaPullRequest({
            labels: [
              { id: 2, name: "enhancement" },
              { id: 3, name: "stale" },
            ],
          }),
        )
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(
          giteaPullRequest({
            state: "closed",
            labels: [
              { id: 2, name: "enhancement" },
              { id: 1, name: "bug" },
            ],
            assignees: [giteaUser({ login: "maintainer" }), giteaUser({ login: "reviewer" })],
          }),
        );
      mockedRawFetch.mockResolvedValueOnce({
        data: [{ id: 1, name: "bug" }],
        headers: makeHeaders(),
        status: 200,
      });

      const result = await provider.pullRequests.update(
        { owner: "testowner", repo: "test-repo", number: 5 },
        {
          state: "closed",
          addAssignees: ["reviewer"],
          addLabels: ["bug"],
          removeLabels: ["stale", "never-set"],
        },
      );

      expect(mockClient.mock.calls).toEqual([
        [pull],
        [`${issue}/labels`, { method: "POST", body: { labels: [1] } }],
        [`${issue}/labels/3`, { method: "DELETE" }],
        [
          pull,
          { method: "PATCH", body: { state: "closed", assignees: ["maintainer", "reviewer"] } },
        ],
      ]);
      expect(result.state).toBe("closed");
      expect(result.labels).toEqual(["enhancement", "bug"]);
    });

    it("sends an empty assignee list when the last one is removed", async () => {
      mockClient
        .mockResolvedValueOnce(giteaPullRequest())
        .mockResolvedValueOnce(giteaPullRequest({ assignees: [] }));

      await provider.pullRequests.update(
        { owner: "testowner", repo: "test-repo", number: 5 },
        {
          removeAssignees: ["Maintainer"],
        },
      );

      expect(mockClient).toHaveBeenLastCalledWith(pull, {
        method: "PATCH",
        body: { assignees: [] },
      });
    });

    it("reads the pull request back after a label-only change", async () => {
      mockClient
        .mockResolvedValueOnce(giteaPullRequest())
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(giteaPullRequest({ labels: [] }));

      const result = await provider.pullRequests.update(
        { owner: "testowner", repo: "test-repo", number: 5 },
        {
          removeLabels: ["enhancement"],
        },
      );

      expect(mockClient.mock.calls).toEqual([
        [pull],
        [`${issue}/labels/2`, { method: "DELETE" }],
        [pull],
      ]);
      expect(result.labels).toEqual([]);
    });

    it("rejects an unknown label before changing anything", async () => {
      mockClient.mockResolvedValueOnce(giteaPullRequest());
      mockedRawFetch
        .mockResolvedValueOnce({ data: [], headers: makeHeaders(), status: 200 })
        .mockResolvedValueOnce({ data: [], headers: makeHeaders(), status: 200 });

      await expect(
        provider.pullRequests.update(
          { owner: "testowner", repo: "test-repo", number: 5 },
          {
            title: "Renamed",
            addLabels: ["missing"],
          },
        ),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(mockClient).toHaveBeenCalledTimes(1);
    });
  });

  describe("issues.listComments", () => {
    it("cuts the requested page locally because the route ignores paging", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: [giteaComment(), giteaComment({ id: 22 }), giteaComment({ id: 23 })],
        headers: makeHeaders(),
        status: 200,
      });

      const result = await provider.issues.listComments(
        { owner: "testowner", repo: "test-repo", number: 1 },
        {
          perPage: 2,
        },
      );

      expect(mockedRawFetch).toHaveBeenCalledWith(mockClient, {
        url: "/repos/testowner/test-repo/issues/1/comments",
        query: { page: "1", limit: "50" },
      });
      expect(result.items.map((comment) => comment.id)).toEqual(["21", "22"]);
      expect(result.items[0]).toMatchObject({
        body: "Same here on 1.22",
        author: { login: "testuser" },
        url: "https://gitea.com/testowner/test-repo/issues/1#issuecomment-21",
        createdAt: "2024-01-04T00:00:00Z",
        updatedAt: "2024-01-04T01:00:00Z",
      });
      expect(result.nextCursor).toBeDefined();
      expect(result.nextCursor).toBe(
        cursorFor("issues.listComments", {
          page: 2,
          subject: ["testowner", "test-repo", 1],
          filters: { perPage: 2 },
        }),
      );
    });

    it.each([
      ["issues", { perPage: 0 }, "perPage must be an integer from 1 to 100"],
      [
        "pullRequests",
        { page: 0 },
        "page is gone: pass the nextCursor of the previous page as cursor",
      ],
    ] as const)("refuses %s %o before the local cut sees it", async (kind, page, message) => {
      await expect(
        provider[kind].listComments({ owner: "testowner", repo: "test-repo", number: 1 }, page),
      ).rejects.toMatchObject({ status: 400, message });
      expect(mockedRawFetch).not.toHaveBeenCalled();
    });

    it("serves a later page from the same response", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: [giteaComment(), giteaComment({ id: 22 }), giteaComment({ id: 23 })],
        headers: makeHeaders(),
        status: 200,
      });

      const result = await provider.issues.listComments(
        { owner: "testowner", repo: "test-repo", number: 1 },
        {
          cursor: cursorFor("issues.listComments", {
            page: 2,
            subject: ["testowner", "test-repo", 1],
            filters: { perPage: 2 },
          }),
          perPage: 2,
        },
      );

      expect(result.items.map((comment) => comment.id)).toEqual(["23"]);
      expect(result.nextCursor).toBeUndefined();
      expect(result.nextCursor).toBeUndefined();
    });

    it("follows the Link header and restores oldest-first order across batches", async () => {
      mockedRawFetch
        .mockResolvedValueOnce({
          data: [giteaComment()],
          headers: makeHeaders({
            Link: linkHeader(2, {
              limit: 50,
              base: "https://gitea.com/api/v1/repos/testowner/test-repo/issues/1/comments",
            }),
          }),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [giteaComment({ id: 20 })],
          headers: makeHeaders(),
          status: 200,
        });

      const result = await provider.issues.listComments({
        owner: "testowner",
        repo: "test-repo",
        number: 1,
      });

      expect(mockedRawFetch).toHaveBeenCalledTimes(2);
      expect(result.items.map((comment) => comment.id)).toEqual(["20", "21"]);
    });

    it("stops walking remote pages once the requested slice is full", async () => {
      const commentsBase = "https://gitea.com/api/v1/repos/testowner/test-repo/issues/1/comments";
      mockedRawFetch
        .mockResolvedValueOnce({
          data: [giteaComment()],
          headers: makeHeaders({ Link: linkHeader(2, { limit: 50, base: commentsBase }) }),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [giteaComment({ id: 22 })],
          headers: makeHeaders({ Link: linkHeader(3, { limit: 50, base: commentsBase }) }),
          status: 200,
        });

      const result = await provider.issues.listComments(
        { owner: "testowner", repo: "test-repo", number: 1 },
        {
          perPage: 1,
        },
      );

      expect(mockedRawFetch).toHaveBeenCalledTimes(2);
      expect(result.items.map((comment) => comment.id)).toEqual(["21"]);
      expect(result.nextCursor).toBeDefined();
      expect(result.nextCursor).toBe(
        cursorFor("issues.listComments", {
          page: 2,
          subject: ["testowner", "test-repo", 1],
          filters: { perPage: 1 },
        }),
      );
    });
  });

  describe("pullRequests.listComments", () => {
    it("reads the shared issue-comments route", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: [giteaComment()],
        headers: makeHeaders(),
        status: 200,
      });

      const result = await provider.pullRequests.listComments({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });

      expect(mockedRawFetch).toHaveBeenCalledWith(mockClient, {
        url: "/repos/testowner/test-repo/issues/5/comments",
        query: { page: "1", limit: "50" },
      });
      expect(result.items).toHaveLength(1);
    });
  });

  describe("createComment", () => {
    it("posts to the issue discussion", async () => {
      mockClient.mockResolvedValueOnce(giteaComment());

      const comment = await provider.issues.createComment(
        { owner: "testowner", repo: "test-repo", number: 1 },
        {
          body: "Same here on 1.22",
        },
      );

      expect(mockClient).toHaveBeenLastCalledWith("/repos/testowner/test-repo/issues/1/comments", {
        method: "POST",
        body: { body: "Same here on 1.22" },
      });
      expect(comment).toMatchObject({ id: "21", body: "Same here on 1.22" });
    });

    it("posts a pull-request comment through the shared issue index", async () => {
      mockClient.mockResolvedValueOnce(giteaComment());

      await provider.pullRequests.createComment(
        { owner: "testowner", repo: "test-repo", number: 5 },
        { body: "Rebased" },
      );

      expect(mockClient).toHaveBeenLastCalledWith("/repos/testowner/test-repo/issues/5/comments", {
        method: "POST",
        body: { body: "Rebased" },
      });
    });
  });

  describe("issues.getComment", () => {
    it("reads one comment by id, without the issue number", async () => {
      mockClient.mockResolvedValueOnce(giteaComment());

      const comment = await provider.issues.getComment(
        { owner: "testowner", repo: "test-repo", number: 1 },
        { commentId: "21" },
      );

      expect(mockClient).toHaveBeenLastCalledWith("/repos/testowner/test-repo/issues/comments/21");
      expect(comment).toMatchObject({ id: "21", body: "Same here on 1.22" });
    });

    it("reads the current comment body on every call", async () => {
      const edited = giteaComment({ body: "Edited after the first read" });
      mockedCachedFetch.mockResolvedValue(giteaComment());
      mockClient.mockResolvedValueOnce(giteaComment()).mockResolvedValueOnce(edited);

      await provider.issues.getComment(
        { owner: "testowner", repo: "test-repo", number: 1 },
        { commentId: "21" },
      );
      const comment = await provider.issues.getComment(
        { owner: "testowner", repo: "test-repo", number: 1 },
        { commentId: "21" },
      );

      expect(comment.body).toBe("Edited after the first read");
      expect(mockClient).toHaveBeenCalledTimes(2);
      expect(mockedCachedFetch).not.toHaveBeenCalled();
    });

    it("answers 404 when the comment belongs to another issue", async () => {
      mockClient.mockResolvedValueOnce(giteaComment());

      await expect(
        provider.issues.getComment(
          { owner: "testowner", repo: "test-repo", number: 9 },
          { commentId: "21" },
        ),
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe("pullRequests.getComment", () => {
    it("reads the shared issue-comments route", async () => {
      mockClient.mockResolvedValueOnce(
        giteaComment({
          issue_url: "",
          pull_request_url: "https://gitea.com/testowner/test-repo/pulls/5",
        }),
      );

      const comment = await provider.pullRequests.getComment(
        { owner: "testowner", repo: "test-repo", number: 5 },
        { commentId: "21" },
      );

      expect(mockClient).toHaveBeenLastCalledWith("/repos/testowner/test-repo/issues/comments/21");
      expect(comment.id).toBe("21");
    });

    it("answers 404 when the comment belongs to another pull request", async () => {
      mockClient.mockResolvedValueOnce(
        giteaComment({
          issue_url: "",
          pull_request_url: "https://gitea.com/testowner/test-repo/pulls/5",
        }),
      );

      await expect(
        provider.pullRequests.getComment(
          { owner: "testowner", repo: "test-repo", number: 9 },
          { commentId: "21" },
        ),
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe("events", () => {
    const origin = { forge: "gitea", instance: "gitea.com" } as const;
    const tea = { ...origin, owner: "gitea", name: "tea" };
    const mention = (number: string, refIssue: unknown) => ({
      ...origin,
      id: `ref-${number}`,
      kind: "referenced",
      kindRaw: "issue_ref",
      action: "other",
      summary: `lunny referenced this from #${number}`,
      occurredAt: new Date("2020-02-25T12:24:40Z"),
      actor: { ...origin, login: "lunny", id: "1" },
      detail: { type: "referenced", from: { ...origin, repo: tea, kind: "issue", number } },
      source: "poll",
      payload: { type: "issue_ref", ref_issue: refIssue },
    });

    it("takes the mentioning issue's title and state from ref_issue", async () => {
      mockClient.mockResolvedValue({ number: 1, pull_request: { merged: true } });
      /** A real `issue_ref` from pull request gitea/tea#1, trimmed to what the mapper reads. */
      const refIssue = {
        number: 97,
        title: "tea pulls clean #1",
        state: "closed",
        html_url: "https://gitea.com/gitea/tea/issues/97",
        pull_request: null,
      };
      forge.threads.events.mockReturnValueOnce(listing({ items: [mention("97", refIssue)] }));

      const result = await provider.pullRequests.listEvents({
        owner: "gitea",
        repo: "tea",
        number: 1,
      });

      expect(forge.threads.events).toHaveBeenCalledWith(
        { ...origin, repo: tea, kind: "pull_request", number: "1" },
        { perPage: 30 },
      );
      expect(result.items[0]?.reference).toEqual({
        repository: "gitea/tea",
        kind: "issue",
        number: 97,
        sha: null,
        title: "tea pulls clean #1",
        state: "closed",
        url: "https://gitea.com/gitea/tea/issues/97",
      });
    });

    it("calls a merged pull request merged, not closed", async () => {
      mockClient.mockResolvedValue({ number: 1, pull_request: { merged: false } });
      forge.threads.events.mockReturnValueOnce(
        listing({
          items: [
            mention("98", {
              title: "Fix it",
              state: "closed",
              html_url: "https://gitea.com/gitea/tea/pulls/98",
              pull_request: { merged: true, merged_at: "2020-02-26T08:00:00Z" },
            }),
          ],
        }),
      );

      const result = await provider.pullRequests.listEvents({
        owner: "gitea",
        repo: "tea",
        number: 1,
      });

      expect(result.items[0]?.reference?.state).toBe("merged");
    });

    it("answers a missing number with the issue read's 404, not the timeline's 500", async () => {
      mockClient.mockRejectedValue(makeFetchError(404));
      forge.threads.events.mockReturnValueOnce(failing(makeFetchError(500)));

      const error = await provider.issues
        .listEvents({ owner: "gitea", repo: "tea", number: 404 })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(NotFoundError);
    });

    it("refuses a pull request number on the issue timeline", async () => {
      mockClient.mockResolvedValue({ number: 98, pull_request: { merged: true } });
      forge.threads.events.mockReturnValueOnce(listing({ items: [] }));

      await expect(
        provider.issues.listEvents({ owner: "gitea", repo: "tea", number: 98 }),
      ).rejects.toMatchObject({ status: 404, message: "#98 is a pull request, not an issue" });
    });
  });

  describe("reactions", () => {
    const giteaReaction = (
      content: string,
      { login, created_at }: { login: string; created_at: string },
    ) => ({
      user: { id: 1, login, full_name: "", html_url: `https://gitea.com/${login}` },
      content,
      created_at,
    });
    const tea37 = [
      giteaReaction("hooray", { login: "mrsdizzie", created_at: "2019-07-17T16:31:58Z" }),
      giteaReaction("+1", { login: "6543", created_at: "2019-11-08T03:40:04Z" }),
      giteaReaction("+1", { login: "strk", created_at: "2019-11-11T11:36:42Z" }),
      giteaReaction("+1", { login: "lunny", created_at: "2020-03-05T15:47:58Z" }),
      giteaReaction("gitea", { login: "lunny", created_at: "2020-03-05T15:48:00Z" }),
      giteaReaction("hooray", { login: "lunny", created_at: "2020-03-05T15:48:01Z" }),
    ];

    it("lists an issue's reactions by limit and keeps a custom emoji's name", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: tea37.slice(4),
        headers: makeHeaders({ "x-total-count": "6" }),
        status: 200,
      });

      const result = await provider.issues.listReactions(
        { owner: "gitea", repo: "tea", number: 37 },
        {
          cursor: cursorFor("issues.listReactions", {
            page: 3,
            subject: ["gitea", "tea", 37],
            filters: { perPage: 2 },
          }),
          perPage: 2,
        },
      );

      expect(mockedRawFetch).toHaveBeenCalledWith(expect.anything(), {
        url: "/repos/gitea/tea/issues/37/reactions",
        query: { page: "3", limit: "2" },
      });
      expect(result).toEqual({
        items: [
          { content: "gitea", user: { login: "lunny" }, createdAt: "2020-03-05T15:48:00Z" },
          { content: "hooray", user: { login: "lunny" }, createdAt: "2020-03-05T15:48:01Z" },
        ],
        totalCount: 6,
      });
    });

    it("keeps paging when the server clamps limit and sends no Link", async () => {
      mockClient.mockResolvedValue(giteaIssue({ pull_request: { merged: false } }));
      const total = makeHeaders({ "x-total-count": "6" });
      mockedRawFetch.mockResolvedValueOnce({
        data: tea37.slice(0, 4),
        headers: total,
        status: 200,
      });

      const result = await provider.pullRequests.listReactions(
        { owner: "gitea", repo: "tea", number: 37 },
        { perPage: 5 },
      );

      expect(result).toMatchObject({
        totalCount: 6,
        nextCursor: cursorFor("pullRequests.listReactions", {
          page: 2,
          subject: ["gitea", "tea", 37],
          filters: {
            perPage: 5,
          },
        }),
      });
    });

    it("answers 404 when the number is the other kind", async () => {
      mockedRawFetch.mockResolvedValue({
        data: tea37,
        headers: makeHeaders({ "x-total-count": "6" }),
        status: 200,
      });

      await expect(
        provider.pullRequests.listReactions({ owner: "gitea", repo: "tea", number: 37 }),
      ).rejects.toThrow("#37 is an issue, not a pull request");
      expect(mockClient).toHaveBeenCalledWith("/repos/gitea/tea/issues/37");
      mockClient.mockResolvedValue(giteaIssue({ pull_request: { merged: false } }));
      await expect(
        provider.issues.listReactions({ owner: "gitea", repo: "tea", number: 37 }),
      ).rejects.toThrow("#37 is a pull request, not an issue");
    });

    it("reads an empty list from the null Gitea answers with", async () => {
      mockedRawFetch.mockResolvedValueOnce({
        data: null,
        headers: makeHeaders({ "x-total-count": "0" }),
        status: 200,
      });

      const result = await provider.issues.listReactions({
        owner: "gitea",
        repo: "tea",
        number: 1,
      });

      expect(result).toMatchObject({ items: [] });
    });

    it("cuts a comment's whole list locally after checking the comment's issue", async () => {
      mockClient.mockImplementation(async (url: string) =>
        url.endsWith("/reactions") ? tea37 : giteaComment(),
      );

      const result = await provider.issues.listReactions(
        { owner: "testowner", repo: "test-repo", number: 1 },
        {
          commentId: "21",
          cursor: cursorFor("issues.listReactions", {
            page: 2,
            subject: ["testowner", "test-repo", 1],
            filters: {
              commentId: "21",
              perPage: 4,
            },
          }),
          perPage: 4,
        },
      );

      expect(mockClient).toHaveBeenCalledWith(
        "/repos/testowner/test-repo/issues/comments/21/reactions",
      );
      expect(mockClient).toHaveBeenCalledWith("/repos/testowner/test-repo/issues/comments/21");
      expect(mockedRawFetch).not.toHaveBeenCalled();
      expect(result).toEqual({
        items: [
          { content: "gitea", user: { login: "lunny" }, createdAt: "2020-03-05T15:48:00Z" },
          { content: "hooray", user: { login: "lunny" }, createdAt: "2020-03-05T15:48:01Z" },
        ],
        totalCount: 6,
      });
    });

    it.each([
      ["issues", { perPage: 0 }, "perPage must be an integer from 1 to 100"],
      ["issues", { perPage: 101 }, "perPage must be an integer from 1 to 100"],
      [
        "pullRequests",
        { page: 0 },
        "page is gone: pass the nextCursor of the previous page as cursor",
      ],
    ] as const)("refuses %s %o before the local cut sees it", async (kind, page, message) => {
      await expect(
        provider[kind].listReactions(
          { owner: "testowner", repo: "test-repo", number: 1 },
          { commentId: "21", ...page },
        ),
      ).rejects.toMatchObject({ status: 400, message });
      expect(mockClient).not.toHaveBeenCalled();
      expect(mockedRawFetch).not.toHaveBeenCalled();
    });

    it("answers 404 for a comment from another issue", async () => {
      mockClient.mockImplementation(async (url: string) =>
        url.endsWith("/reactions") ? tea37 : giteaComment(),
      );

      await expect(
        provider.issues.listReactions(
          { owner: "testowner", repo: "test-repo", number: 9 },
          { commentId: "21" },
        ),
      ).rejects.toThrow(NotFoundError);
    });
  });

  // --- users ---

  describe("users.get", () => {
    it("returns a mapped user", async () => {
      forge.users.get.mockResolvedValueOnce({ raw: giteaUser() });

      const result = await provider.users.get("testuser");

      expect(result).toEqual({
        id: "42",
        login: "testuser",
        name: "Test User",
        email: "test@example.com",
        avatarUrl: "https://gitea.com/avatars/42",
        isAdmin: false,
        bio: "Just testing",
        company: "",
        location: "Warsaw",
        website: "https://testuser.dev",
        followers: 2,
        following: 1,
        createdAt: "2020-01-01T00:00:00Z",
        url: "https://gitea.com/testuser",
      });
    });

    it("reads the current profile on every call", async () => {
      const edited = giteaUser({ full_name: "Edited User" });
      mockedCachedFetch.mockResolvedValue(giteaUser());
      forge.users.get
        .mockResolvedValueOnce({ raw: giteaUser() })
        .mockResolvedValueOnce({ raw: edited });

      await provider.users.get("testuser");
      const user = await provider.users.get("testuser");

      expect(user.name).toBe("Edited User");
      expect(forge.users.get).toHaveBeenCalledTimes(2);
      expect(mockedCachedFetch).not.toHaveBeenCalled();
    });
  });

  describe("users.authenticated", () => {
    it("returns the authenticated user", async () => {
      forge.users.me.mockResolvedValueOnce({ raw: giteaUser({ is_admin: true }) });

      const result = await provider.users.authenticated();

      expect(result.isAdmin).toBe(true);
      expect(forge.users.me).toHaveBeenCalledOnce();
    });

    it("reads the current authenticated identity on every call", async () => {
      const switched = giteaUser({ id: 43, login: "anotheruser" });
      mockedCachedFetch.mockResolvedValue(giteaUser());
      forge.users.me
        .mockResolvedValueOnce({ raw: giteaUser() })
        .mockResolvedValueOnce({ raw: switched });

      await provider.users.authenticated();
      const user = await provider.users.authenticated();

      expect(user.login).toBe("anotheruser");
      expect(forge.users.me).toHaveBeenCalledTimes(2);
      expect(mockedCachedFetch).not.toHaveBeenCalled();
    });
  });

  // --- Null-safe field handling ---

  describe("null-safe field handling", () => {
    it("handles null description on repository", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: giteaRepo({ description: null }) });

      const result = await provider.repos.get({ owner: "testowner", repo: "test-repo" });
      expect(result.description).toBe("");
    });

    it("handles null profile fields on user", async () => {
      forge.users.get.mockResolvedValueOnce({
        raw: giteaUser({ description: null, location: null, website: null, html_url: null }),
      });

      const result = await provider.users.get("testuser");

      expect(result.bio).toBe("");
      expect(result.location).toBe("");
      expect(result.website).toBe("");
      expect(result.url).toBe("");
    });

    it("handles null default_branch on repository", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: giteaRepo({ default_branch: null }) });

      const result = await provider.repos.get({ owner: "testowner", repo: "test-repo" });
      expect(result.defaultBranch).toBe("main");
    });

    it("handles null html_url and clone_url on repository", async () => {
      forge.repos.get.mockResolvedValueOnce({
        raw: giteaRepo({ html_url: null, clone_url: null }),
      });

      const result = await provider.repos.get({ owner: "testowner", repo: "test-repo" });
      expect(result.url).toBe("");
      expect(result.cloneUrl).toBe("");
    });

    it("handles null avatar_url on owner", async () => {
      forge.repos.get.mockResolvedValueOnce({
        raw: giteaRepo({
          owner: { login: "testowner", avatar_url: null },
        }),
      });

      const result = await provider.repos.get({ owner: "testowner", repo: "test-repo" });
      expect(result.owner.avatarUrl).toBe("");
    });

    it("handles null body, html_url, and assignees on issue", async () => {
      mockClient.mockResolvedValueOnce(giteaIssue({ body: null, html_url: null, assignees: null }));

      const result = await provider.issues.get({
        owner: "testowner",
        repo: "test-repo",
        number: 1,
      });
      expect(result.body).toBe("");
      expect(result.url).toBe("");
      expect(result.assignees).toEqual([]);
    });

    it("handles null labels on issue", async () => {
      mockClient.mockResolvedValueOnce(giteaIssue({ labels: null }));

      const result = await provider.issues.get({
        owner: "testowner",
        repo: "test-repo",
        number: 1,
      });
      expect(result.labels).toEqual([]);
    });

    it("handles null head/base refs on pull request", async () => {
      mockClient.mockResolvedValueOnce(
        giteaPullRequest({
          head: null,
          base: null,
        }),
      );

      const result = await provider.pullRequests.get({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });
      expect(result.sourceBranch).toBe("");
      expect(result.targetBranch).toBe("");
    });

    it("handles null ref inside head/base on pull request", async () => {
      mockClient.mockResolvedValueOnce(
        giteaPullRequest({
          head: { ref: null, label: null },
          base: { ref: null, label: null },
        }),
      );

      const result = await provider.pullRequests.get({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });
      expect(result.sourceBranch).toBe("");
      expect(result.targetBranch).toBe("");
    });

    it("handles null user fields", async () => {
      forge.users.get.mockResolvedValueOnce({
        raw: giteaUser({
          full_name: null,
          email: null,
          avatar_url: null,
        }),
      });

      const result = await provider.users.get("testuser");
      expect(result.name).toBe("");
      expect(result.email).toBe("");
      expect(result.avatarUrl).toBe("");
    });

    it("handles missing optional pull request fields", async () => {
      mockClient.mockResolvedValueOnce(
        giteaPullRequest({
          html_url: null,
          assignees: null,
          merged: undefined,
          draft: undefined,
        }),
      );

      const result = await provider.pullRequests.get({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });
      expect(result.url).toBe("");
      expect(result.assignees).toEqual([]);
      expect(result.merged).toBe(false);
      expect(result.draft).toBe(false);
    });
  });

  // --- Error handling ---

  describe("error handling", () => {
    it("wraps errors with normalizeError", async () => {
      const fetchErr = new FetchError("Not Found");
      fetchErr.status = 404;
      mockClient.mockRejectedValueOnce(fetchErr);

      await expect(provider.repos.get({ owner: "bad", repo: "repo" })).rejects.toThrow();
    });

    it("wraps list errors with normalizeError", async () => {
      const fetchErr = new FetchError("Unauthorized");
      fetchErr.status = 401;
      mockedRawFetch.mockRejectedValueOnce(fetchErr);

      await expect(provider.repos.list("bad")).rejects.toThrow();
    });
  });

  // --- ID normalization ---

  describe("ID normalization", () => {
    it("converts numeric IDs to strings for repos", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: giteaRepo({ id: 999 }) });

      const result = await provider.repos.get({ owner: "testowner", repo: "test-repo" });
      expect(result.id).toBe("999");
    });

    it("converts numeric IDs to strings for issues", async () => {
      mockClient.mockResolvedValueOnce(giteaIssue({ id: 888 }));

      const result = await provider.issues.get({
        owner: "testowner",
        repo: "test-repo",
        number: 1,
      });
      expect(result.id).toBe("888");
    });

    it("converts numeric IDs to strings for users", async () => {
      forge.users.get.mockResolvedValueOnce({ raw: giteaUser({ id: 777 }) });

      const result = await provider.users.get("testuser");
      expect(result.id).toBe("777");
    });
  });

  // --- State mapping ---

  describe("state mapping", () => {
    it("maps open state correctly for issues", async () => {
      mockClient.mockResolvedValueOnce(giteaIssue({ state: "open" }));
      const result = await provider.issues.get({
        owner: "testowner",
        repo: "test-repo",
        number: 1,
      });
      expect(result.state).toBe("open");
    });

    it("maps closed state correctly for issues", async () => {
      mockClient.mockResolvedValueOnce(giteaIssue({ state: "closed" }));
      const result = await provider.issues.get({
        owner: "testowner",
        repo: "test-repo",
        number: 1,
      });
      expect(result.state).toBe("closed");
    });

    it("maps non-open state to closed for pull requests", async () => {
      mockClient.mockResolvedValueOnce(giteaPullRequest({ state: "closed", merged: true }));
      const result = await provider.pullRequests.get({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });
      expect(result.state).toBe("closed");
      expect(result.merged).toBe(true);
    });
  });

  describe("comment edits", () => {
    const pull = { owner: "testowner", repo: "test-repo", number: 5 };
    const commentPath = "/repos/testowner/test-repo/issues/comments/11";

    function reviewScan() {
      mockedRawFetch
        .mockResolvedValueOnce({
          data: [{ id: 1, comments_count: 1 }],
          headers: makeHeaders(),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [giteaReviewComment({ id: 11 })],
          headers: makeHeaders(),
          status: 200,
        });
    }

    it("rewrites an issue comment through forges once the issue owns it", async () => {
      mockClient.mockResolvedValueOnce(giteaComment());
      forge.threads.updateComment.mockResolvedValueOnce({
        raw: giteaComment({ body: "Fixed in 1.22.1" }),
      });

      const comment = await provider.issues.updateComment(
        { owner: "testowner", repo: "test-repo", number: 1 },
        { commentId: "21", body: "Fixed in 1.22.1" },
      );

      expect(forge.threads.updateComment).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "21",
          thread: expect.objectContaining({ kind: "issue", number: "1" }),
        }),
        "Fixed in 1.22.1",
      );
      expect(comment.body).toBe("Fixed in 1.22.1");
    });

    it("checks the issue's own list when the comment names neither issue nor pull", async () => {
      mockClient.mockResolvedValueOnce(giteaComment({ issue_url: "" }));
      forge.threads.get.mockResolvedValueOnce({ kind: "issue" });
      forge.threads.comments.mockReturnValueOnce(iterable([]));

      await expect(
        provider.issues.updateComment(
          { owner: "testowner", repo: "test-repo", number: 1 },
          { commentId: "21", body: "Fixed" },
        ),
      ).rejects.toMatchObject({ status: 404, message: "Comment not found: 21" });
      expect(forge.threads.updateComment).not.toHaveBeenCalled();
    });

    it("keeps a review comment away from the conversation edit", async () => {
      mockClient.mockResolvedValueOnce(undefined);

      await expect(
        provider.pullRequests.updateComment(pull, { commentId: "11", body: "Edited" }),
      ).rejects.toMatchObject({ status: 404, message: "Comment not found: 11" });
      expect(forge.threads.updateComment).not.toHaveBeenCalled();
    });

    it("rewrites a review comment on the issues comment route", async () => {
      reviewScan();
      mockClient.mockResolvedValueOnce(giteaComment({ id: 11, body: "Renamed it" }));

      const comment = await provider.threads.updateComment(pull, {
        threadId: "11",
        commentId: "11",
        body: "Renamed it",
      });

      expect(mockClient).toHaveBeenLastCalledWith(commentPath, {
        method: "PATCH",
        body: { body: "Renamed it" },
      });
      expect(comment).toMatchObject({ id: "11", body: "Renamed it" });
    });

    it("deletes a review comment once reading it back finds it gone", async () => {
      reviewScan();
      mockClient.mockResolvedValueOnce(undefined).mockRejectedValueOnce(makeFetchError(404));

      await provider.threads.deleteComment(pull, { threadId: "11", commentId: "11" });

      expect(mockClient).toHaveBeenNthCalledWith(1, commentPath, { method: "DELETE" });
      expect(mockClient).toHaveBeenNthCalledWith(2, commentPath);
    });

    it("reports a review comment that Gitea before 1.25 kept", async () => {
      reviewScan();
      mockClient.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);

      await expect(
        provider.threads.deleteComment(pull, { threadId: "11", commentId: "11" }),
      ).rejects.toMatchObject({
        status: 501,
        message:
          "Gitea kept review comment 11 after deleting it. Gitea 1.25 or later deletes review comments",
      });
    });
  });

  describe("threads", () => {
    it("lists each review comment as its own thread", async () => {
      mockedRawFetch
        .mockResolvedValueOnce({
          data: [{ id: 1, comments_count: 2 }],
          headers: makeHeaders(),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [
            giteaReviewComment({ id: 11 }),
            giteaReviewComment({ id: 12, body: "Independent comment on the same line" }),
          ],
          headers: makeHeaders(),
          status: 200,
        });

      const result = await provider.threads.list({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });

      expect(result.items).toHaveLength(2);
      expect(result.items.map((thread) => thread.id)).toEqual(["11", "12"]);
      expect(result.items[0]?.isOutdated).toBe(false);
      expect(result.items[0]?.comments).toHaveLength(1);
      expect(result.items[1]?.comments[0]?.body).toBe("Independent comment on the same line");
    });

    it("stops review pagination when a page is empty even if Link next exists", async () => {
      let calls = 0;
      mockedRawFetch.mockImplementation(async () => {
        calls += 1;
        if (calls > 3) {
          throw new Error(`pagination looped ${calls} times`);
        }
        return {
          data: [],
          headers: makeHeaders({
            Link: '<https://gitea.com/api/v1/repos/testowner/test-repo/pulls/5/reviews?page=2>; rel="next"',
          }),
          status: 200,
        };
      });

      const result = await provider.threads.list({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });

      expect(calls).toBe(1);
      expect(result.items).toEqual([]);
    });

    it("walks every review page by x-total-count when no Link header exists", async () => {
      const firstPage = Array.from({ length: 50 }, (_, index) => ({
        id: index + 1,
        comments_count: index === 0 ? 1 : 0,
      }));
      mockedRawFetch
        .mockResolvedValueOnce({
          data: firstPage,
          headers: makeHeaders({ "x-total-count": "51" }),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [giteaReviewComment({ id: 11 })],
          headers: makeHeaders(),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [{ id: 51, comments_count: 1 }],
          headers: makeHeaders({ "x-total-count": "51" }),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [giteaReviewComment({ id: 21, body: "Second page review" })],
          headers: makeHeaders(),
          status: 200,
        });

      const result = await provider.threads.list({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });

      expect(result.items.map((thread) => thread.id)).toEqual(["11", "21"]);
      expect(mockedRawFetch).toHaveBeenCalledTimes(4);
      expect(mockedRawFetch).toHaveBeenNthCalledWith(3, expect.anything(), {
        url: "/repos/testowner/test-repo/pulls/5/reviews",
        query: { page: "2", limit: "50" },
      });
    });

    it("replies through the review-comment replies endpoint without scanning reviews", async () => {
      mockClient.mockResolvedValueOnce(giteaReviewComment({ id: 13, body: "Renamed." }));

      const comment = await provider.threads.reply(
        { owner: "testowner", repo: "test-repo", number: 5 },
        { threadId: "11", body: "Renamed." },
      );

      expect(mockedRawFetch).not.toHaveBeenCalled();
      expect(mockClient).toHaveBeenLastCalledWith(
        "/repos/testowner/test-repo/pulls/5/comments/11/replies",
        { method: "POST", body: { body: "Renamed." } },
      );
      expect(comment.id).toBe("13");
    });

    it("resolves a review comment conversation with a single read-back scan", async () => {
      mockedRawFetch
        .mockResolvedValueOnce({
          data: [{ id: 1, comments_count: 1 }],
          headers: makeHeaders(),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [giteaReviewComment({ id: 11 })],
          headers: makeHeaders(),
          status: 200,
        });
      mockClient.mockResolvedValueOnce(undefined);

      const thread = await provider.threads.resolve(
        { owner: "testowner", repo: "test-repo", number: 5 },
        { threadId: "11" },
      );

      expect(mockClient).toHaveBeenCalledWith(
        "/repos/testowner/test-repo/pulls/comments/11/resolve",
        {
          method: "POST",
        },
      );
      expect(mockedRawFetch).toHaveBeenCalledTimes(2);
      expect(thread.isResolved).toBe(true);
    });

    it("unresolves through the unresolve action", async () => {
      mockedRawFetch
        .mockResolvedValueOnce({
          data: [{ id: 1, comments_count: 1 }],
          headers: makeHeaders(),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [giteaReviewComment({ id: 11 })],
          headers: makeHeaders(),
          status: 200,
        });
      mockClient.mockResolvedValueOnce(undefined);

      const thread = await provider.threads.unresolve(
        { owner: "testowner", repo: "test-repo", number: 5 },
        { threadId: "11" },
      );

      expect(mockClient).toHaveBeenCalledWith(
        "/repos/testowner/test-repo/pulls/comments/11/unresolve",
        { method: "POST" },
      );
      expect(thread.isResolved).toBe(false);
    });

    it("refuses to resolve a comment that does not sit on this pull request", async () => {
      mockedRawFetch
        .mockResolvedValueOnce({
          data: [{ id: 1, comments_count: 1 }],
          headers: makeHeaders(),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [giteaReviewComment({ id: 11 })],
          headers: makeHeaders(),
          status: 200,
        });

      await expect(
        provider.threads.resolve(
          { owner: "testowner", repo: "test-repo", number: 5 },
          { threadId: "999" },
        ),
      ).rejects.toThrow(NotFoundError);
      expect(mockClient).not.toHaveBeenCalled();
    });

    it("paginates comments inside a single review", async () => {
      mockedRawFetch
        .mockResolvedValueOnce({
          data: [{ id: 1, comments_count: 2 }],
          headers: makeHeaders(),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [giteaReviewComment({ id: 11 })],
          headers: makeHeaders({
            Link: '<https://gitea.com/api/v1/repos/testowner/test-repo/pulls/5/reviews/1/comments?page=2>; rel="next"',
          }),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [giteaReviewComment({ id: 12, body: "Second page comment" })],
          headers: makeHeaders(),
          status: 200,
        });

      const result = await provider.threads.list({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });

      expect(result.items.map((thread) => thread.id)).toEqual(["11", "12"]);
      expect(mockedRawFetch).toHaveBeenNthCalledWith(2, expect.anything(), {
        url: "/repos/testowner/test-repo/pulls/5/reviews/1/comments",
        query: { page: "1", limit: "50" },
      });
    });

    it("stops comment pagination when a page is empty even if Link next exists", async () => {
      mockedRawFetch
        .mockResolvedValueOnce({
          data: [{ id: 1, comments_count: 1 }],
          headers: makeHeaders(),
          status: 200,
        })
        .mockResolvedValue({
          data: [],
          headers: makeHeaders({
            Link: '<https://gitea.com/api/v1/repos/testowner/test-repo/pulls/5/reviews/1/comments?page=2>; rel="next"',
          }),
          status: 200,
        });

      const result = await provider.threads.list({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });

      expect(result.items).toEqual([]);
      expect(mockedRawFetch).toHaveBeenCalledTimes(2);
    });

    it("reads the old-file line when a comment sits on the removed side", async () => {
      mockedRawFetch
        .mockResolvedValueOnce({
          data: [{ id: 1, comments_count: 1 }],
          headers: makeHeaders(),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [giteaReviewComment({ id: 11, position: 0, original_position: 8 })],
          headers: makeHeaders(),
          status: 200,
        });

      const result = await provider.threads.list({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });

      // Gitea does not expose its internal outdated flag, so it stays false.
      expect(result.items[0]?.isOutdated).toBe(false);
      expect(result.items[0]?.line).toBe(8);
    });

    it("leaves line null when neither side carries a line number", async () => {
      mockedRawFetch
        .mockResolvedValueOnce({
          data: [{ id: 1, comments_count: 1 }],
          headers: makeHeaders(),
          status: 200,
        })
        .mockResolvedValueOnce({
          data: [giteaReviewComment({ id: 11, position: 0, original_position: 0 })],
          headers: makeHeaders(),
          status: 200,
        });

      const result = await provider.threads.list({
        owner: "testowner",
        repo: "test-repo",
        number: 5,
      });

      expect(result.items[0]?.isOutdated).toBe(false);
      expect(result.items[0]?.line).toBeNull();
    });
  });
});
