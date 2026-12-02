import { describe, it, expect, beforeEach, afterEach, vi } from "vite-plus/test";
import { FetchError } from "../src/errors.ts";
import { NotFoundError, AuthenticationError, RateLimitError, ForgesError } from "../src/errors.ts";

// --- Hoisted mocks ---

const mocks = vi.hoisted(() => {
  const client = vi.fn();
  const cachedFetch = vi.fn((_client: unknown, url: string, opts?: unknown) =>
    opts ? client(url, opts) : client(url),
  );
  return {
    client,
    cachedFetch,
    invalidateCache: vi.fn(),
    toFetchError: (error: unknown) => error,
    forgeFetch: vi.fn(),
    credentialScope: () => "test-scope",
    createForgeClient: vi.fn(() => client),
    rawFetch: vi.fn(),
  };
});

vi.mock("../src/http.ts", () => ({
  toFetchError: (error: unknown) => error,
  createForgeClient: mocks.createForgeClient,
  forgeFetch: mocks.forgeFetch,
  credentialScope: () => "test-scope",
  rawFetch: mocks.rawFetch,
  FetchError,
}));

vi.mock("../src/cache.ts", () => ({
  cachedFetch: mocks.cachedFetch,
  invalidateCache: mocks.invalidateCache,
}));

vi.mock("forges/gitlab", async () => {
  const { forgeOptions, sharedForge } = await import("./support/forge.ts");
  return {
    gitlab: (options: unknown) => {
      forgeOptions.push(options);
      return sharedForge("gitlab", "gitlab.com");
    },
  };
});

import { GitLabProvider } from "../src/providers/gitlab.ts";
import {
  failing,
  forgeOptions,
  listing,
  raws,
  ownerRef,
  repoRef,
  sharedForge,
} from "./support/forge.ts";
import { cursorFor } from "./support/cursor.ts";

// --- Fixtures (matching real GitLab API v4 responses) ---

const glProject = {
  id: 278964,
  name: "gitlab-foss",
  path_with_namespace: "gitlab-org/gitlab-foss",
  description: "GitLab FOSS mirror",
  visibility: "public",
  default_branch: "master",
  web_url: "https://gitlab.com/gitlab-org/gitlab-foss",
  http_url_to_repo: "https://gitlab.com/gitlab-org/gitlab-foss.git",
  namespace: {
    path: "gitlab-org",
    avatar_url: "https://gitlab.com/uploads/-/system/group/avatar/9970/logo.png",
  },
  owner: undefined as { username: string; avatar_url: string | null } | undefined,
  forked_from_project: null,
  permissions: {
    project_access: null,
    group_access: { access_level: 20 },
  },
};

const glProjectWithOwner = {
  ...glProject,
  id: 100,
  path_with_namespace: "user1/my-project",
  owner: {
    username: "user1",
    avatar_url: "https://gitlab.com/uploads/-/user/avatar/user1.png",
  },
};

const glCodeSearchItem = {
  basename: "provider.ts",
  data: "export abstract class Provider",
  path: "src/provider.ts",
  filename: "provider.ts",
  id: "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38",
  ref: "main",
  startline: 12,
  project_id: 278964,
};

const glPipeline = {
  id: 9001,
  project_id: 278964,
  source: "merge_request_event",
  ref: "main",
  sha: "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38",
  status: "failed",
  web_url: "https://gitlab.com/gitlab-org/gitlab-foss/-/pipelines/9001",
};

const glIssue = {
  id: 5001,
  iid: 15,
  title: "Login page broken",
  description: "Cannot log in after update",
  state: "opened",
  labels: ["bug", "critical"],
  author: { username: "tester" },
  assignees: [{ username: "triager" }],
  created_at: "2024-03-01T09:00:00Z",
  updated_at: "2024-03-02T11:00:00Z",
  web_url: "https://gitlab.com/gitlab-org/gitlab-foss/-/issues/15",
};

const glMergeRequest = {
  id: 7001,
  iid: 33,
  title: "Refactor auth module",
  description: "Split auth into separate services",
  state: "opened",
  labels: ["refactor"],
  author: { username: "dev" },
  assignees: [{ username: "maintainer" }],
  created_at: "2024-03-10T14:00:00Z",
  updated_at: "2024-03-11T16:00:00Z",
  web_url: "https://gitlab.com/gitlab-org/gitlab-foss/-/merge_requests/33",
  source_branch: "refactor/auth",
  target_branch: "main",
  merged_at: null,
  draft: false,
  merge_commit_sha: "not-a-landed-commit",
  sha: "9a6b45222d6f39adda15a820060d9d65adab2359",
  merge_status: "can_be_merged",
  detailed_merge_status: "ci_must_pass",
};

const glMergedMR = {
  ...glMergeRequest,
  id: 7002,
  iid: 34,
  state: "merged",
  merged_at: "2024-03-12T10:00:00Z",
  merge_commit_sha: "cd9bbd8a3e8af73864ca3c7704211309fae8ce0e",
  web_url: "https://gitlab.com/gitlab-org/gitlab-foss/-/merge_requests/34",
};

const glUser = {
  id: 1234,
  username: "johndoe",
  name: "John Doe",
  email: "john@example.com",
  avatar_url: "https://gitlab.com/uploads/-/system/user/avatar/1234/photo.jpg",
  is_admin: false,
  bio: "Backend developer",
  organization: "Acme",
  location: "Berlin",
  website_url: "https://johndoe.dev",
  followers: 5,
  following: 3,
  created_at: "2012-05-23T08:00:58Z",
  web_url: "https://gitlab.com/johndoe",
};

const glUserSearchHit = {
  id: glUser.id,
  username: glUser.username,
  name: glUser.name,
  avatar_url: glUser.avatar_url,
  web_url: glUser.web_url,
};

const glDiscussion = {
  id: "6a9c1750b37d513a43987b574953fceb50b03ce7",
  individual_note: false,
  notes: [
    {
      id: 1126,
      body: "Please extract this helper",
      author: { username: "reviewer" },
      created_at: "2024-03-12T09:00:00Z",
      system: false,
      resolvable: true,
      resolved: false,
      position: {
        new_path: "src/auth.ts",
        old_path: "src/auth.ts",
        new_line: 42,
        old_line: 40,
        line_range: { start: { new_line: 40, old_line: 38 } },
      },
    },
    {
      id: 1129,
      body: "Will do",
      author: { username: "dev" },
      created_at: "2024-03-12T10:00:00Z",
      system: false,
      resolvable: true,
      resolved: false,
      position: null,
    },
  ],
};

const glIndividualNote = {
  id: "87805b7c09016a7058e91bdbe7b29d1f284a39e6",
  individual_note: true,
  notes: [
    {
      id: 1128,
      body: "a single comment",
      author: { username: "tester" },
      created_at: "2024-03-12T11:00:00Z",
      system: false,
      resolvable: false,
      resolved: false,
      position: null,
    },
  ],
};

const glNote = {
  id: 2201,
  type: null,
  body: "Hit the same thing on 16.9",
  author: { username: "commenter" },
  created_at: "2024-03-13T08:00:00Z",
  updated_at: "2024-03-13T08:15:00Z",
  system: false,
};

const glSystemNote = {
  id: 2202,
  type: null,
  body: "changed the description",
  author: { username: "maintainer" },
  created_at: "2024-03-13T09:00:00Z",
  updated_at: "2024-03-13T09:00:00Z",
  system: true,
};

const glDiffNote = {
  id: 2203,
  type: "DiffNote",
  body: "This helper belongs in utils",
  author: { username: "reviewer" },
  created_at: "2024-03-13T10:00:00Z",
  updated_at: "2024-03-13T10:00:00Z",
  system: false,
};

const glLegacyDiffNote = {
  id: 2204,
  type: "LegacyDiffNote",
  body: "old inline comment",
  author: { username: "reviewer" },
  created_at: "2024-03-13T11:00:00Z",
  updated_at: "2024-03-13T11:00:00Z",
  system: false,
};

// --- Helpers ---

function glHeaders(opts: { nextPage?: string; total?: string } = {}): Headers {
  const h = new Headers();
  if (opts.nextPage !== undefined) h.set("x-next-page", opts.nextPage);
  if (opts.total !== undefined) h.set("x-total", opts.total);
  return h;
}

function makeFetchError(status: number, message?: string): FetchError {
  const err = new FetchError(message || `HTTP ${status}`);
  err.status = status;
  err.statusCode = status;
  err.response = Object.assign(new Response(null, { status }), { _data: undefined });
  return err;
}

/** Mock the resolveProjectId client call */
function mockProjectResolve(projectId: number = 278964) {
  mocks.client.mockResolvedValueOnce({ id: projectId });
}

const glGraphqlUrl = "https://gitlab.com/api/graphql";

/** A merge request's head as GraphQL reports it, with the pipeline GitLab evaluates for it. */
function mergeRequestHead(sha: string | null, headPipelineId?: number) {
  const headPipeline =
    headPipelineId === undefined ? null : { id: `gid://gitlab/Ci::Pipeline/${headPipelineId}` };
  return {
    data: { projects: { nodes: [{ mergeRequest: { diffHeadSha: sha, headPipeline } }] } },
  };
}

// --- Tests ---

const forge = sharedForge("gitlab", "gitlab.com");

describe("GitLabProvider", () => {
  let gl: GitLabProvider;

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.createForgeClient.mockReturnValue(mocks.client);
    gl = new GitLabProvider({
      baseURL: "https://gitlab.com/api/v4",
      token: "glpat-test",
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("code.search", () => {
    it.each([
      [{}, "/search"],
      [{ owner: "gitlab-org" }, "/groups/gitlab-org/search"],
    ])("routes global and group searches through %s", async (scope, route) => {
      mocks.rawFetch.mockResolvedValueOnce({ data: [], headers: glHeaders() });

      await gl.code.search("Provider", scope);

      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: route,
        query: { scope: "blobs", search: "Provider", page: 1, per_page: 30 },
      });
    });

    it("searches a scoped project and enriches normalized result URLs", async () => {
      mocks.client.mockResolvedValueOnce(glProject);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [glCodeSearchItem],
        headers: glHeaders({ nextPage: "3", total: "12" }),
      });

      const result = await gl.code.search("Provider", {
        owner: "gitlab-org",
        repo: "gitlab-foss",
        cursor: cursorFor("code.search", {
          page: 2,
          subject: ["Provider"],
          filters: {
            owner: "gitlab-org",
            repo: "gitlab-foss",
            perPage: 1,
          },
        }),
        perPage: 1,
      });

      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/search",
        query: { scope: "blobs", search: "Provider", page: 2, per_page: 1 },
      });
      expect(mocks.client).toHaveBeenCalledTimes(1);
      expect(mocks.client).toHaveBeenCalledWith("/projects/gitlab-org%2Fgitlab-foss");
      expect(result).toEqual({
        items: [
          {
            repository: "gitlab-org/gitlab-foss",
            path: "src/provider.ts",
            url: "https://gitlab.com/gitlab-org/gitlab-foss/-/blob/main/src/provider.ts",
          },
        ],
        totalCount: 12,
        incomplete: false,
        nextCursor: cursorFor("code.search", {
          page: 3,
          subject: ["Provider"],
          filters: {
            owner: "gitlab-org",
            repo: "gitlab-foss",
            perPage: 1,
          },
        }),
      });
    });

    it("limits project enrichment to five concurrent requests", async () => {
      const projectIds = [1, 2, 3, 4, 5, 6];
      mocks.rawFetch.mockResolvedValueOnce({
        data: projectIds.map((projectId) => ({ ...glCodeSearchItem, project_id: projectId })),
        headers: glHeaders(),
      });
      const gates = projectIds.slice(0, 5).map(() => Promise.withResolvers<void>());
      let active = 0;
      let maximumActive = 0;
      mocks.client.mockImplementation(async (url: string) => {
        const projectId = Number(url.split("/").at(-1));
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        const gate = gates[projectId - 1];
        if (gate) await gate.promise;
        active -= 1;
        return {
          ...glProject,
          id: projectId,
          path_with_namespace: `group/project-${projectId}`,
          web_url: `https://gitlab.com/group/project-${projectId}`,
        };
      });

      const search = gl.code.search("Provider", { perPage: 100 });
      await vi.waitFor(() => expect(mocks.client).toHaveBeenCalledTimes(5));
      expect(maximumActive).toBe(5);
      for (const gate of gates) gate.resolve();

      const result = await search;
      expect(result.items).toHaveLength(6);
      expect(maximumActive).toBe(5);
    });

    it("keeps a partial global page when one project cannot be enriched", async () => {
      mocks.rawFetch.mockResolvedValueOnce({
        data: [glCodeSearchItem, { ...glCodeSearchItem, path: "src/other.ts", project_id: 99 }],
        headers: glHeaders({ total: "2" }),
      });
      mocks.client.mockResolvedValueOnce(glProject).mockRejectedValueOnce(new Error("gone"));

      const result = await gl.code.search("Provider");

      expect(result.items).toEqual([
        {
          repository: "gitlab-org/gitlab-foss",
          path: "src/provider.ts",
          url: "https://gitlab.com/gitlab-org/gitlab-foss/-/blob/main/src/provider.ts",
        },
      ]);
      expect(result).toMatchObject({ totalCount: 2, incomplete: true });
    });

    it("links a file whose name holds a percent sign", async () => {
      mocks.rawFetch.mockResolvedValueOnce({
        data: [{ ...glCodeSearchItem, path: "docs/100%.md" }],
        headers: glHeaders({ total: "1" }),
      });
      mocks.client.mockResolvedValueOnce(glProject);

      const result = await gl.code.search("Provider");

      expect(result.items).toEqual([
        {
          repository: "gitlab-org/gitlab-foss",
          path: "docs/100%.md",
          url: "https://gitlab.com/gitlab-org/gitlab-foss/-/blob/main/docs/100%25.md",
        },
      ]);
    });
  });

  describe("contributionTemplates", () => {
    const templateRows = [
      { key: "Bug", name: "Bug" },
      { key: "Bug", name: "Bug" },
      { key: "Security", name: "Security" },
    ];

    function mockTemplateDiscovery(): void {
      mocks.client.mockImplementation(async (url: string) => {
        if (url === "/projects/gitlab-org%2Fgitlab-foss") return glProject;
        if (url === "/projects/278964/templates/issues/Security") {
          return { key: "Security", name: "Security", content: "Report privately.\n" };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });
      mocks.rawFetch.mockImplementation(async (_client: unknown, { url }: { url: string }) => {
        if (url === "/projects/278964/templates/issues") {
          return { data: templateRows, headers: new Headers() };
        }
        if (url === "/projects/278964/repository/tree") {
          return {
            data: [
              {
                id: "abc123",
                name: "Bug.md",
                type: "blob",
                path: ".gitlab/issue_templates/Bug.md",
              },
            ],
            headers: new Headers(),
          };
        }
        throw new Error(`Unexpected raw URL: ${url}`);
      });
    }

    it("deduplicates effective names and distinguishes project-local from inherited templates", async () => {
      mockTemplateDiscovery();

      const page = await gl.contributionTemplates.list(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        { kind: "issue", perPage: 1 },
      );

      expect(page).toEqual({
        items: [
          {
            kind: "issue",
            key: "Bug",
            name: "Bug",
            scope: "repository",
            inherited: false,
            sourceRepository: "gitlab-org/gitlab-foss",
            sourcePath: ".gitlab/issue_templates/Bug.md",
            sourceRef: "master",
          },
        ],
        totalCount: 2,
        nextCursor: cursorFor("contributionTemplates.list", {
          page: 2,
          subject: ["gitlab-org", "gitlab-foss", "issue"],
          filters: { perPage: 1 },
        }),
      });
    });

    it("retrieves inherited content without inventing unavailable source provenance", async () => {
      mockTemplateDiscovery();

      const template = await gl.contributionTemplates.get(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        { kind: "issue", key: "Security" },
      );

      expect(template).toEqual({
        kind: "issue",
        key: "Security",
        name: "Security",
        scope: "unknown",
        inherited: true,
        sourceRepository: null,
        sourcePath: null,
        sourceRef: null,
        content: "Report privately.\n",
      });
    });

    it("rejects non-advancing effective-template pagination", async () => {
      mocks.client.mockResolvedValueOnce(glProject);
      mocks.rawFetch.mockImplementation(async (_client: unknown, { url }: { url: string }) => {
        if (url === "/projects/278964/templates/issues") {
          return {
            data: [{ key: "Bug", name: "Bug" }],
            headers: new Headers({ "x-next-page": "1" }),
          };
        }
        if (url === "/projects/278964/repository/tree") {
          return { data: [], headers: new Headers() };
        }
        throw new Error(`Unexpected raw URL: ${url}`);
      });

      await expect(
        gl.contributionTemplates.list(
          { owner: "gitlab-org", repo: "gitlab-foss" },
          { kind: "issue" },
        ),
      ).rejects.toMatchObject({ status: 502 });
    });

    it("keeps provenance unknown when the local template tree is unavailable", async () => {
      mocks.client.mockResolvedValueOnce(glProject);
      mocks.rawFetch.mockImplementation(async (_client: unknown, { url }: { url: string }) => {
        if (url === "/projects/278964/templates/issues") {
          return {
            data: [{ key: "Security", name: "Security" }],
            headers: new Headers(),
          };
        }
        if (url === "/projects/278964/repository/tree") throw makeFetchError(404);
        throw new Error(`Unexpected raw URL: ${url}`);
      });

      const page = await gl.contributionTemplates.list(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        { kind: "issue" },
      );

      expect(page.items[0]).toMatchObject({ scope: "unknown", inherited: true });
    });
  });

  describe("constructor", () => {
    async function openedWith(baseURL: string): Promise<unknown> {
      forge.repos.get.mockResolvedValueOnce({ raw: glProject });
      await new GitLabProvider({ baseURL, token: "t" }).repos.get({
        owner: "gitlab-org",
        repo: "gitlab-foss",
      });
      return forgeOptions.at(-1);
    }

    it("opens forges on the first request with the token and API base", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: glProject });

      await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

      expect(forgeOptions.at(-1)).toMatchObject({
        baseUrl: "https://gitlab.com/api/v4",
        auth: { type: "token", token: "glpat-test" },
      });
    });

    it.each([
      ["", "https://gitlab.com/api/v4"],
      ["https://gitlab.example.com", "https://gitlab.example.com/api/v4"],
      ["https://gitlab.example.com/gitlab/", "https://gitlab.example.com/gitlab/api/v4"],
      ["https://gitlab.example.com/api/v4", "https://gitlab.example.com/api/v4"],
      ["https://gitlab.example.com/api/v4/", "https://gitlab.example.com/api/v4/"],
      ["https://gitlab.example.com/gitlab/api/v4", "https://gitlab.example.com/gitlab/api/v4"],
      [
        "https://gitlab.example.com/custom-api/v40",
        "https://gitlab.example.com/custom-api/v40/api/v4",
      ],
      [
        "https://gitlab.example.com/custom/api/v4/proxy",
        "https://gitlab.example.com/custom/api/v4/proxy/api/v4",
      ],
    ])("hands %j to forges as the API base %j", async (baseURL, api) => {
      expect(await openedWith(baseURL)).toMatchObject({ baseUrl: api });
    });
  });

  // --- Repos ---

  describe("repos.list", () => {
    it("lists a user's or group's projects through forges", async () => {
      forge.repos.byOwner.mockReturnValueOnce(listing({ items: raws(glProject), total: 42 }));

      const result = await gl.repos.list("parent/child", { perPage: 10 });

      expect(forge.repos.byOwner).toHaveBeenCalledWith(ownerRef(forge, "parent/child"), {
        perPage: 10,
      });
      expect(result.totalCount).toBe(42);
      expect(result.items[0]).toMatchObject({
        id: "278964",
        name: "gitlab-foss",
        fullName: "gitlab-org/gitlab-foss",
        private: false,
        defaultBranch: "master",
        url: "https://gitlab.com/gitlab-org/gitlab-foss",
        cloneUrl: "https://gitlab.com/gitlab-org/gitlab-foss.git",
      });
    });

    it("rejects unsafe namespace segments before transport", async () => {
      await expect(gl.repos.list("../admin")).rejects.toMatchObject({
        status: 400,
        message:
          'Each owner group must be one path segment: not empty, "." or "..", and without "/", "\\", "%" or control characters',
      });
      expect(forge.repos.byOwner).not.toHaveBeenCalled();
    });

    it("keeps an authentication failure as one", async () => {
      forge.repos.byOwner.mockReturnValueOnce(failing(makeFetchError(401)));

      await expect(gl.repos.list("gitlab-org")).rejects.toThrow(AuthenticationError);
    });
  });

  describe("repos.get", () => {
    it("URL-encodes the project path", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: glProject });

      await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

      expect(forge.repos.get).toHaveBeenCalledWith(
        repoRef(forge, { owner: "gitlab-org", name: "gitlab-foss" }),
      );
    });

    it("preserves nested groups while encoding each project path segment", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: glProject });

      await gl.repos.get({ owner: "parent/child", repo: "project name" });

      expect(forge.repos.get).toHaveBeenCalledWith(
        repoRef(forge, { owner: "parent/child", name: "project name" }),
      );
    });

    it("returns mapped repository", async () => {
      forge.repos.get.mockResolvedValueOnce({
        raw: {
          ...glProject,
          namespace: {
            ...glProject.namespace,
            avatar_url: "/uploads/-/system/group/avatar/9970/logo.png",
          },
        },
      });

      const repo = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

      expect(repo.fullName).toBe("gitlab-org/gitlab-foss");
      expect(repo.url).toBe("https://gitlab.com/gitlab-org/gitlab-foss");
      expect(repo.isFork).toBe(false);
      expect(repo.parent).toBeNull();
      expect(repo.viewerPermission).toBe("triage");
      expect(repo.owner.avatarUrl).toBe(
        "https://gitlab.com/uploads/-/system/group/avatar/9970/logo.png",
      );
    });

    it("maps a fork parent and the highest inherited access level", async () => {
      forge.repos.get.mockResolvedValueOnce({
        raw: {
          ...glProject,
          forked_from_project: {
            path_with_namespace: "upstream/gitlab-foss",
            web_url: "https://gitlab.com/upstream/gitlab-foss",
          },
          permissions: {
            project_access: { access_level: 30 },
            group_access: { access_level: 40 },
          },
        },
      });

      const repo = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

      expect(repo).toMatchObject({
        isFork: true,
        parent: {
          fullName: "upstream/gitlab-foss",
          url: "https://gitlab.com/upstream/gitlab-foss",
        },
        viewerPermission: "maintain",
      });
    });

    it("keeps fork state when the upstream project is hidden", async () => {
      forge.repos.get.mockResolvedValueOnce({
        raw: {
          ...glProject,
          forked_from_project: undefined,
          mr_default_target_self: false,
        },
      });

      const repo = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

      expect(repo.isFork).toBe(true);
      expect(repo.parent).toBeNull();
    });

    it("reads the last activity as updatedAt and reports no push time", async () => {
      forge.repos.get.mockResolvedValueOnce({
        raw: {
          ...glProject,
          created_at: "2022-03-21T18:49:22.691Z",
          updated_at: null,
          last_activity_at: "2026-12-02T19:10:56.531Z",
        },
      });

      const repo = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

      expect(repo.createdAt).toBe("2022-03-21T18:49:22.691Z");
      expect(repo.updatedAt).toBe("2026-12-02T19:10:56.531Z");
      expect(repo).not.toHaveProperty("pushedAt");
    });

    it("distinguishes no membership from unavailable permission metadata", async () => {
      forge.repos.get
        .mockResolvedValueOnce({
          raw: {
            ...glProject,
            permissions: { project_access: null, group_access: null },
          },
        })
        .mockResolvedValueOnce({ raw: { ...glProject, permissions: undefined } });

      const noMembership = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });
      const unavailable = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

      expect(noMembership.viewerPermission).toBe("none");
      expect(unavailable.viewerPermission).toBeNull();
    });

    it("maps the merge method and squash option a signed-in caller sees", async () => {
      const cases = [
        ["merge", "default_off", ["merge", "squash"], "merge"],
        ["rebase_merge", "default_on", ["merge", "squash"], "squash"],
        ["ff", "never", ["merge"], "merge"],
        ["ff", "always", ["squash"], "squash"],
        ["merge", "always", ["squash"], "squash"],
      ] as const;

      for (const [mergeMethod, squashOption, methods, defaultMethod] of cases) {
        forge.repos.get.mockResolvedValueOnce({
          raw: {
            ...glProject,
            merge_method: mergeMethod,
            squash_option: squashOption,
            remove_source_branch_after_merge: true,
          },
        });

        const repo = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

        expect(repo.merge).toEqual({
          methods,
          defaultMethod,
          squashTitle: null,
          squashMessage: null,
          deleteBranchOnMerge: true,
        });
      }
    });

    it("allows no method and no default once merge requests are disabled", async () => {
      forge.repos.get.mockResolvedValueOnce({
        raw: {
          ...glProject,
          merge_method: "merge",
          squash_option: "default_on",
          remove_source_branch_after_merge: true,
          merge_requests_access_level: "disabled",
        },
      });

      const repo = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

      expect(repo.merge).toMatchObject({ methods: [], defaultMethod: null });
    });

    it("keeps merge settings unknown for an anonymous read or an unknown merge method", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: glProject }).mockResolvedValueOnce({
        raw: {
          ...glProject,
          merge_method: "squash_and_ff",
          squash_option: "default_off",
        },
      });

      const anonymous = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });
      const unknown = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

      expect(anonymous.merge).toBeNull();
      expect(unknown.merge).toBeNull();
    });

    it("maps Guest to read and the roles below Developer to triage", async () => {
      const ladder = [
        [5, "none"],
        [10, "read"],
        [15, "triage"],
        [20, "triage"],
        [25, "triage"],
        [30, "write"],
      ] as const;

      for (const [accessLevel, expected] of ladder) {
        forge.repos.get.mockResolvedValueOnce({
          raw: {
            ...glProject,
            permissions: { project_access: { access_level: accessLevel }, group_access: null },
          },
        });

        const repo = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

        expect(repo.viewerPermission).toBe(expected);
      }
    });

    it("reads current viewer permission on every call", async () => {
      mocks.cachedFetch.mockResolvedValue(glProject);
      forge.repos.get.mockResolvedValueOnce({ raw: glProject }).mockResolvedValueOnce({
        raw: {
          ...glProject,
          permissions: {
            project_access: { access_level: 30 },
            group_access: null,
          },
        },
      });

      await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });
      const repository = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

      expect(repository.viewerPermission).toBe("write");
      expect(forge.repos.get).toHaveBeenCalledTimes(2);
      expect(mocks.cachedFetch).not.toHaveBeenCalled();
    });

    it("uses owner when present, falls back to namespace", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: glProjectWithOwner });
      const withOwner = await gl.repos.get({ owner: "user1", repo: "my-project" });
      expect(withOwner.owner.login).toBe("user1");
      expect(withOwner.owner.avatarUrl).toBe("https://gitlab.com/uploads/-/user/avatar/user1.png");

      forge.repos.get.mockResolvedValueOnce({ raw: glProject });
      const withNamespace = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });
      expect(withNamespace.owner.login).toBe("gitlab-org");
    });

    it("resolves group avatar paths against a self-hosted origin", async () => {
      gl = new GitLabProvider({ baseURL: "https://gitlab.example.com/root", token: "test-token" });
      forge.repos.get.mockResolvedValueOnce({
        raw: {
          ...glProject,
          namespace: {
            ...glProject.namespace,
            avatar_url: "/uploads/-/system/group/avatar/9970/logo.png",
          },
        },
      });

      const repo = await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

      expect(repo.owner.avatarUrl).toBe(
        "https://gitlab.example.com/uploads/-/system/group/avatar/9970/logo.png",
      );
    });
  });

  // --- CI runs ---

  describe("repos.listLabels", () => {
    it("maps the forges model, not GitLab's raw label with its `#`", async () => {
      forge.repos.labels.mockReturnValueOnce(
        listing({
          items: [
            {
              name: "bug",
              colour: "dc143c",
              description: "Something is broken",
              raw: { name: "bug", color: "#dc143c", description: "Something is broken" },
            },
            { name: "triage", raw: { name: "triage", color: "#unset" } },
          ],
          cursor: { nextUrl: "https://gitlab.com/api/v4/projects/278964/labels?page=2" },
        }),
      );

      const result = await gl.repos.listLabels(
        { owner: "gitlab-org", repo: "cli" },
        { perPage: 2 },
      );

      expect(forge.repos.labels).toHaveBeenCalledWith(
        repoRef(forge, { owner: "gitlab-org", name: "cli" }),
        { perPage: 2 },
      );
      expect(result).toEqual({
        items: [
          { name: "bug", color: "dc143c", description: "Something is broken" },
          { name: "triage", color: null, description: "" },
        ],
        nextCursor: expect.any(String),
      });
    });

    it("asks for a token when GitLab refuses labels to an anonymous reader", async () => {
      forge.repos.labels.mockReturnValueOnce(
        failing(
          Object.assign(new Error("gitlab does not support repos.labels"), {
            name: "UnsupportedOperationError",
          }),
        ),
      );
      forge.repos.labels.mockReturnValueOnce(
        failing(
          Object.assign(new Error("gitlab does not support repos.labels"), {
            name: "UnsupportedOperationError",
          }),
        ),
      );

      await expect(
        new GitLabProvider({ token: "" }).repos.listLabels({ owner: "gitlab-org", repo: "cli" }),
      ).rejects.toMatchObject({
        status: 501,
        message:
          "gitlab does not support repos.labels without a token; pass one if this forge serves it to signed-in accounts only",
      });
    });
  });

  describe("repos.listTags", () => {
    const glTag = {
      name: "v1.121.0",
      message: "Release v1.121.0",
      target: "e3abc8e79c419e580779d26c1f72ab463095ac70",
      commit: {
        id: "4d447cc6c19858928884626d802c8f7b7c5f799e",
        short_id: "4d447cc6",
        created_at: "2026-10-06T11:37:36.000+02:00",
        parent_ids: [
          "44e9f48f1565e27bc1500310e8c6c28b8f39dc59",
          "048eec04a2cca8410ac7b56b5a9d17c9b8057e6b",
        ],
        title: "Merge branch 'renovate/github.com-tidwall-pretty-1.x' into 'main'",
        committed_date: "2026-10-06T11:37:36.000+02:00",
        web_url:
          "https://gitlab.com/gitlab-org/cli/-/commit/4d447cc6c19858928884626d802c8f7b7c5f799e",
      },
      release: null,
      protected: true,
      created_at: "2026-10-06T12:08:58.000Z",
    };

    it("lists tags in version order with the peeled commit, not the tag object", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [glTag],
        headers: glHeaders({ nextPage: "2", total: "157" }),
      });

      const result = await gl.repos.listTags({ owner: "gitlab-org", repo: "cli" }, { perPage: 1 });

      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/repository/tags",
        query: { order_by: "version", sort: "desc", page: 1, per_page: 1 },
      });
      expect(result).toEqual({
        items: [{ name: "v1.121.0", sha: "4d447cc6c19858928884626d802c8f7b7c5f799e" }],
        totalCount: 157,
        nextCursor: cursorFor("repos.listTags", {
          page: 2,
          subject: ["gitlab-org", "cli"],
          filters: { perPage: 1 },
        }),
      });
      expect(mocks.client).toHaveBeenCalledTimes(1);
    });

    it("gives a tag on a tree a null sha instead of the default branch head", async () => {
      mockProjectResolve(28181);
      const head = {
        ...glTag.commit,
        id: "a90ee4305c4a5df72c11b31dacfdc76e00fcf78a",
        title: "Linux 7.3-rc6",
        committed_date: "2026-10-04T13:45:25.000-07:00",
      };
      mocks.rawFetch.mockResolvedValueOnce({
        data: [
          {
            name: "v2.6.11-tree",
            message: "",
            target: "5dc01c595e6c6ec9ccda4f6f69c131c0dd945f8c",
            commit: head,
            release: null,
            protected: false,
            created_at: null,
          },
        ],
        headers: glHeaders(),
      });
      mocks.client.mockRejectedValueOnce(makeFetchError(404, "404 Commit Not Found"));

      const result = await gl.repos.listTags({ owner: "linux-kernel", repo: "stable" });

      expect(mocks.client).toHaveBeenCalledWith(
        "/projects/28181/repository/commits/5dc01c595e6c6ec9ccda4f6f69c131c0dd945f8c",
      );
      expect(result.items).toEqual([{ name: "v2.6.11-tree", sha: null }]);
    });

    it("trusts the commit when GitLab sends no tag date at all", async () => {
      mockProjectResolve(278964);
      const { created_at: _created, ...undated } = glTag;
      mocks.rawFetch.mockResolvedValueOnce({ data: [undated], headers: glHeaders() });

      const result = await gl.repos.listTags({ owner: "gitlab-org", repo: "cli" });

      expect(mocks.client).toHaveBeenCalledTimes(1);
      expect(result.items).toEqual([{ name: "v1.121.0", sha: glTag.commit.id }]);
    });

    it("reads suspect targets five at a time", async () => {
      mockProjectResolve(278964);
      const rows = Array.from({ length: 12 }, (_, index) => ({
        ...glTag,
        name: `v1.${index}.0`,
        created_at: null,
      }));
      mocks.rawFetch.mockResolvedValueOnce({ data: rows, headers: glHeaders() });
      let inFlight = 0;
      let peak = 0;
      mocks.client.mockImplementation(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return { id: glTag.commit.id };
      });

      const result = await gl.repos.listTags({ owner: "gitlab-org", repo: "cli" });

      expect(result.items).toHaveLength(12);
      expect(peak).toBe(5);
    });

    it("fails the page when the target read fails for a reason other than a tree", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [{ ...glTag, created_at: null }],
        headers: glHeaders(),
      });
      mocks.client.mockRejectedValueOnce(makeFetchError(503));

      await expect(gl.repos.listTags({ owner: "gitlab-org", repo: "cli" })).rejects.toMatchObject({
        status: 503,
      });
    });

    it("keeps an undated annotated tag on the commit its target peels to", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [{ ...glTag, created_at: null }],
        headers: glHeaders(),
      });
      mocks.client.mockResolvedValueOnce({ id: glTag.commit.id });

      const result = await gl.repos.listTags({ owner: "gitlab-org", repo: "cli" });

      expect(mocks.client).toHaveBeenCalledWith(
        "/projects/278964/repository/commits/e3abc8e79c419e580779d26c1f72ab463095ac70",
      );
      expect(result.items).toEqual([{ name: "v1.121.0", sha: glTag.commit.id }]);
    });
  });

  describe("repos.listTree", () => {
    const sha = "1fa03ff14b687e4d1c607b2501d4025b02b241ec";

    it("asks GitLab for a recursive tree at the resolved commit, a page at a time", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({ id: sha });
      mocks.rawFetch.mockResolvedValueOnce({
        data: [
          { name: ".vale", path: "docs/.vale", type: "tree", mode: "040000" },
          { name: "link", path: "docs/link", type: "blob", mode: "120000" },
          { name: "index.md", path: "docs/index.md", type: "blob", mode: "100644" },
        ],
        headers: glHeaders({ nextPage: "2", total: "1800" }),
      });

      const page = await gl.repos.listTree(
        { owner: "gitlab-org", repo: "cli" },
        { ref: "main", path: "docs", perPage: 3 },
      );

      expect(mocks.client).toHaveBeenLastCalledWith("/projects/278964/repository/commits/main");
      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/repository/tree",
        query: { ref: sha, path: "docs", recursive: "true", page: 1, per_page: 3 },
      });
      expect(page).toEqual({
        items: [
          { path: "docs/.vale", type: "directory", size: null },
          { path: "docs/link", type: "symlink", size: null },
          { path: "docs/index.md", type: "file", size: null },
        ],
        totalCount: 1800,
        sha,
        path: "docs",
        truncated: false,
        nextCursor: expect.any(String),
      });
    });
  });

  describe("repos.readContents", () => {
    const sha = "f5016eda261bb7142627d05d1d85a20d6dd56ddc";
    const glFile = (content: string | Uint8Array) => ({
      size: Buffer.from(content).length,
      encoding: "base64",
      content: Buffer.from(content).toString("base64"),
      commit_id: sha,
    });

    it("reads a file at HEAD and reports the commit the files API resolved", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce(glFile("# GLab\n"));

      const file = await gl.repos.readContents(
        { owner: "gitlab-org", repo: "cli" },
        { path: "docs/README.md" },
      );

      expect(mocks.client).toHaveBeenLastCalledWith(
        "/projects/278964/repository/files/docs%2FREADME.md",
        { query: { ref: "HEAD" } },
      );
      expect(file).toMatchObject({
        type: "file",
        path: "docs/README.md",
        sha,
        content: "# GLab\n",
      });
    });

    it("pins a tag read and refuses to continue from the tag", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce(glFile("abcdef"));

      const first = await gl.repos.readContents(
        { owner: "gitlab-org", repo: "cli" },
        { path: "a", ref: "v1.0", maxChars: 4 },
      );
      expect(mocks.client).toHaveBeenLastCalledWith("/projects/278964/repository/files/a", {
        query: { ref: "v1.0" },
      });
      expect(first).toMatchObject({ content: "abcd", nextOffset: 4 });

      mocks.client.mockResolvedValueOnce(glFile("abcdef"));
      await expect(
        gl.repos.readContents(
          { owner: "gitlab-org", repo: "cli" },
          { path: "a", ref: "v1.0", offset: 4 },
        ),
      ).rejects.toMatchObject({ status: 409 });
    });

    it("refuses a file above the size limit", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({ ...glFile("x"), size: 2_000_000 });

      await expect(
        gl.repos.readContents({ owner: "gitlab-org", repo: "cli" }, { path: "big.bin" }),
      ).rejects.toMatchObject({
        status: 413,
      });
    });

    it("falls back to the tree for a directory and maps entry kinds", async () => {
      mockProjectResolve();
      mocks.client.mockRejectedValueOnce(makeFetchError(404)).mockResolvedValueOnce({ id: sha });
      mocks.rawFetch
        .mockResolvedValueOnce({
          data: [
            { name: ".vale", path: "docs/.vale", type: "tree", mode: "040000" },
            { name: "link", path: "docs/link", type: "blob", mode: "120000" },
          ],
          headers: glHeaders({ nextPage: "2" }),
        })
        .mockResolvedValueOnce({
          data: [{ name: "index.md", path: "docs/index.md", type: "blob", mode: "100644" }],
          headers: glHeaders({ nextPage: "" }),
        });

      const listing = await gl.repos.readContents(
        { owner: "gitlab-org", repo: "cli" },
        { path: "docs" },
      );

      expect(mocks.client).toHaveBeenLastCalledWith("/projects/278964/repository/commits/HEAD");
      expect(mocks.rawFetch).toHaveBeenNthCalledWith(1, mocks.client, {
        url: "/projects/278964/repository/tree",
        query: { ref: sha, path: "docs", page: 1, per_page: 100 },
      });
      expect(listing).toEqual({
        type: "directory",
        path: "docs",
        sha,
        entries: [
          { name: ".vale", path: "docs/.vale", type: "directory", size: null },
          { name: "link", path: "docs/link", type: "symlink", size: null },
          { name: "index.md", path: "docs/index.md", type: "file", size: null },
        ],
        entriesComplete: true,
      });
    });

    it("stops a huge tree at the page cap and says the listing is partial", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({ id: sha });
      for (let page = 1; page <= 10; page += 1) {
        mocks.rawFetch.mockResolvedValueOnce({
          data: [{ name: `f${page}`, path: `f${page}`, type: "blob", mode: "100644" }],
          headers: glHeaders({ nextPage: String(page + 1) }),
        });
      }

      const root = await gl.repos.readContents({ owner: "gitlab-org", repo: "cli" }, { path: "" });

      expect(mocks.rawFetch).toHaveBeenCalledTimes(10);
      expect(root).toMatchObject({ type: "directory", path: "", entriesComplete: false });
      expect(mocks.rawFetch.mock.calls[0]?.[1]).toEqual({
        url: "/projects/278964/repository/tree",
        query: { ref: sha, path: undefined, page: 1, per_page: 100 },
      });
    });

    it("reports a path that is neither file nor tree as not found", async () => {
      mockProjectResolve();
      mocks.client.mockRejectedValueOnce(makeFetchError(404)).mockResolvedValueOnce({ id: sha });
      mocks.rawFetch.mockResolvedValueOnce({ data: [], headers: glHeaders() });

      await expect(
        gl.repos.readContents({ owner: "gitlab-org", repo: "cli" }, { path: "nope" }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe("ciRuns jobs", () => {
    const glJob = {
      id: 16667043902,
      name: "lint",
      stage: "test",
      status: "failed",
      started_at: "2026-09-22T22:19:29.611Z",
      finished_at: "2026-09-22T22:20:07.077Z",
      web_url: "https://gitlab.com/gitlab-org/gitlab-foss/-/jobs/16667043902",
      pipeline: { id: 9001 },
    };

    it("lists the jobs of one pipeline without steps", async () => {
      forge.ci.jobs.mockReturnValueOnce(
        listing({
          items: raws(glJob, { ...glJob, id: 16667043903, status: "created", started_at: null }),
          total: 2,
        }),
      );

      const result = await gl.ciRuns.listJobs(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        { runId: "9001", perPage: 10 },
      );

      expect(forge.ci.jobs).toHaveBeenCalledWith(
        {
          forge: "gitlab",
          instance: "gitlab.com",
          repo: repoRef(forge, { owner: "gitlab-org", name: "gitlab-foss" }),
          id: "9001",
        },
        { perPage: 10 },
      );
      expect(result.items).toEqual([
        {
          id: "16667043902",
          runId: "9001",
          name: "lint",
          status: "completed",
          conclusion: "failure",
          startedAt: "2026-09-22T22:19:29.611Z",
          completedAt: "2026-09-22T22:20:07.077Z",
          url: "https://gitlab.com/gitlab-org/gitlab-foss/-/jobs/16667043902",
          steps: [],
        },
        expect.objectContaining({ id: "16667043903", status: "queued", startedAt: null }),
      ]);
    });

    it("reads a job trace without timestamps, section markers or ANSI", async () => {
      mockProjectResolve();
      const trace = [
        "2026-09-22T22:19:30.000000Z 00O section_start:1790115570:step_script\r\u001b[0K$ npm test",
        "2026-09-22T22:20:06.821736Z 00O \u001b[31;1mERROR: Job failed: exit code 1\u001b[0;m",
        "",
      ].join("\n");
      mocks.client.mockResolvedValueOnce(glJob).mockResolvedValueOnce(new Response(trace).body);

      const log = await gl.ciRuns.readJobLog(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        { jobId: "16667043902" },
      );

      expect(mocks.client).toHaveBeenNthCalledWith(2, "/projects/278964/jobs/16667043902");
      expect(mocks.client).toHaveBeenNthCalledWith(3, "/projects/278964/jobs/16667043902/trace", {
        responseType: "stream",
      });
      expect(log).toMatchObject({
        jobId: "16667043902",
        conclusion: "failure",
        started: true,
        content: "$ npm test\nERROR: Job failed: exit code 1\n",
      });
    });

    it("says a job that never started has no trace", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({ ...glJob, status: "skipped", started_at: null });

      const log = await gl.ciRuns.readJobLog(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        { jobId: "16667043902" },
      );

      expect(mocks.client).toHaveBeenCalledTimes(2);
      expect(log).toMatchObject({ started: false, conclusion: "skipped", content: "" });
    });
  });

  describe("ciRuns.list", () => {
    it("filters pipelines by name", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [{ ...glPipeline, name: "release" }],
        headers: glHeaders({ nextPage: "2", total: "7" }),
      });

      const result = await gl.ciRuns.list(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        { workflow: "release", branch: "main", perPage: 1 },
      );

      expect(forge.ci.runs).not.toHaveBeenCalled();
      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/pipelines",
        query: { name: "release", ref: "main", page: 1, per_page: 1 },
      });
      expect(result).toEqual({
        items: [expect.objectContaining({ id: "9001", name: "release" })],
        totalCount: 7,
        nextCursor: expect.any(String),
      });
    });

    it("refuses a page the name filter did not narrow", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [
          { ...glPipeline, name: "release" },
          { ...glPipeline, id: 9002, name: null },
        ],
        headers: glHeaders(),
      });

      await expect(
        gl.ciRuns.list({ owner: "gitlab-org", repo: "gitlab-foss" }, { workflow: "release" }),
      ).rejects.toMatchObject({ status: 501, message: expect.stringContaining("name filter") });
    });

    it("returns normalized paged pipelines and filters by ref", async () => {
      forge.ci.runs.mockReturnValueOnce(
        listing({
          items: raws(
            { ...glPipeline, name: "Build pipeline" },
            { ...glPipeline, id: 9002, name: null, source: "push", status: "running" },
            { ...glPipeline, id: 9003, status: "manual" },
          ),
          total: 12,
          cursor: { nextUrl: "https://gitlab.com/api/v4/projects/278964/pipelines?page=3" },
        }),
      );

      const result = await gl.ciRuns.list(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        {
          branch: "main",
          perPage: 10,
        },
      );

      expect(forge.ci.runs).toHaveBeenCalledWith(
        repoRef(forge, { owner: "gitlab-org", name: "gitlab-foss" }),
        {
          perPage: 10,
          branch: "main",
        },
      );
      expect(result).toEqual({
        items: [
          {
            id: "9001",
            name: "Build pipeline",
            event: "merge_request_event",
            branch: "main",
            revision: "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38",
            status: "completed",
            conclusion: "failure",
            url: "https://gitlab.com/gitlab-org/gitlab-foss/-/pipelines/9001",
          },
          expect.objectContaining({
            id: "9002",
            name: null,
            event: "push",
            status: "in_progress",
            conclusion: null,
          }),
          expect.objectContaining({ id: "9003", status: "waiting", conclusion: null }),
        ],
        totalCount: 12,
        nextCursor: expect.any(String),
      });
    });
  });

  describe("commits.list", () => {
    it("returns paged commit summaries and maps portable filters", async () => {
      const sha = "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38";
      const commit = {
        id: sha,
        message: "feat: list commit history",
        author_name: "Ori",
        author_email: "ori@example.com",
        authored_date: "2026-08-29T10:00:00Z",
        committer_name: "Ori",
        committer_email: "ori@example.com",
        committed_date: "2026-08-29T10:01:00Z",
        parent_ids: ["parent-sha"],
        web_url: `https://gitlab.com/gitlab-org/gitlab-foss/-/commit/${sha}`,
      };
      forge.commits.list.mockReturnValueOnce(
        listing({
          items: raws(commit),
          cursor: {
            nextUrl: "https://gitlab.com/api/v4/projects/278964/repository/commits?page=3",
          },
        }),
      );

      const result = await gl.commits.list(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        {
          ref: "main",
          path: "src/provider.ts",
          since: "2026-08-01T00:00:00Z",
          until: "2026-08-29T23:59:59Z",
          perPage: 10,
        },
      );

      expect(forge.commits.list).toHaveBeenCalledWith(
        repoRef(forge, { owner: "gitlab-org", name: "gitlab-foss" }),
        {
          perPage: 10,
          ref: "main",
          path: "src/provider.ts",
          since: new Date("2026-08-01T00:00:00Z"),
          until: new Date("2026-08-29T23:59:59Z"),
        },
      );
      expect(result).toEqual({
        items: [
          {
            sha,
            message: "feat: list commit history",
            author: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:00:00Z" },
            committer: {
              name: "Ori",
              email: "ori@example.com",
              date: "2026-08-29T10:01:00Z",
            },
            parents: ["parent-sha"],
            url: commit.web_url,
          },
        ],
        nextCursor: expect.any(String),
      });
    });
  });

  describe("commits.compare", () => {
    const commit = (sha: string, message: string) => ({
      id: sha,
      message,
      author_name: "Ori",
      author_email: "ori@example.com",
      authored_date: "2024-11-29T01:00:32.000+00:00",
      committer_name: "Ori",
      committer_email: "ori@example.com",
      committed_date: "2024-11-29T01:00:32.000+00:00",
      parent_ids: ["parent-sha"],
      web_url: `https://gitlab.com/gitlab-org/cli/-/commit/${sha}`,
    });

    it("pages the whole range locally and maps diffs to files on the first page", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        commit: commit("c", "third"),
        commits: [commit("a", "first"), commit("b", "second"), commit("c", "third")],
        diffs: [
          {
            old_path: ".gitlab-ci.yml",
            new_path: ".gitlab-ci.yml",
            new_file: false,
            renamed_file: false,
            deleted_file: false,
            diff: "@@ -1 +1 @@\n-old\n+new\n",
          },
          {
            old_path: "go.sum",
            new_path: "go.sum",
            new_file: false,
            renamed_file: false,
            deleted_file: false,
            collapsed: true,
            too_large: false,
            diff: "",
          },
        ],
        compare_timeout: false,
        compare_same_ref: false,
        web_url: "https://gitlab.com/gitlab-org/cli/-/compare/v1.50.0...v1.51.0",
      });

      const result = await gl.commits.compare(
        { owner: "gitlab-org", repo: "cli" },
        { base: "v1.50.0", head: "release/v1.51", perPage: 2 },
      );

      expect(mocks.client).toHaveBeenLastCalledWith("/projects/278964/repository/compare", {
        query: { from: "v1.50.0", to: "release/v1.51" },
      });
      expect(result.items.map(({ sha }) => sha)).toEqual(["a", "b"]);
      expect(result).toMatchObject({
        totalCount: 3,
        nextCursor: cursorFor("commits.compare", {
          page: 2,
          subject: ["gitlab-org", "cli", "v1.50.0", "release/v1.51"],
          filters: { perPage: 2 },
        }),
        status: null,
        aheadBy: 3,
        behindBy: null,
        mergeBaseSha: null,
        files: [
          { path: ".gitlab-ci.yml", status: "modified", additions: 1, deletions: 1 },
          { path: "go.sum", status: "modified", additions: null, deletions: null },
        ],
        filesComplete: null,
      });
    });

    it("leaves files off later pages", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        commits: [commit("a", "first"), commit("b", "second"), commit("c", "third")],
        diffs: [],
      });

      const result = await gl.commits.compare(
        { owner: "gitlab-org", repo: "cli" },
        {
          base: "v1.50.0",
          head: "v1.51.0",
          cursor: cursorFor("commits.compare", {
            page: 2,
            subject: ["gitlab-org", "cli", "v1.50.0", "v1.51.0"],
            filters: {
              perPage: 2,
            },
          }),
          perPage: 2,
        },
      );

      expect(result.items.map(({ sha }) => sha)).toEqual(["c"]);
      expect(result).toMatchObject({ files: null });
      expect(result.nextCursor).toBeUndefined();
    });
  });
  describe("commits.get", () => {
    it("returns commit metadata and drains diff pages without returning diffs", async () => {
      const sha = "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38";
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        id: sha,
        message: "fix: preserve commit metadata",
        author_name: "Ori",
        author_email: "ori@example.com",
        authored_date: "2026-08-29T10:00:00Z",
        committer_name: "Ori",
        committer_email: "ori@example.com",
        committed_date: "2026-08-29T10:01:00Z",
        parent_ids: ["parent-sha"],
        web_url: `https://gitlab.com/gitlab-org/gitlab-foss/-/commit/${sha}`,
      });
      mocks.rawFetch
        .mockResolvedValueOnce({
          data: [
            {
              old_path: "src/provider.ts",
              new_path: "src/provider.ts",
              new_file: false,
              renamed_file: false,
              deleted_file: false,
              collapsed: false,
              too_large: false,
              diff: "--- a/src/provider.ts\n+++ b/src/provider.ts\n@@ -1 +1,2 @@\n-old\n+new\n+line",
            },
          ],
          headers: glHeaders({ nextPage: "2" }),
        })
        .mockResolvedValueOnce({
          data: [
            {
              old_path: "generated.js",
              new_path: "generated.js",
              new_file: false,
              renamed_file: false,
              deleted_file: false,
              collapsed: false,
              too_large: true,
              diff: "",
            },
          ],
          headers: glHeaders(),
        });

      const result = await gl.commits.get({ owner: "gitlab-org", repo: "gitlab-foss" }, { sha });

      expect(mocks.client).toHaveBeenNthCalledWith(2, `/projects/278964/repository/commits/${sha}`);
      expect(mocks.rawFetch).toHaveBeenNthCalledWith(1, mocks.client, {
        url: `/projects/278964/repository/commits/${sha}/diff`,
        query: { page: 1, per_page: 100 },
      });
      expect(mocks.rawFetch).toHaveBeenNthCalledWith(2, mocks.client, {
        url: `/projects/278964/repository/commits/${sha}/diff`,
        query: { page: 2, per_page: 100 },
      });
      expect(result).toEqual({
        sha,
        message: "fix: preserve commit metadata",
        author: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:00:00Z" },
        committer: { name: "Ori", email: "ori@example.com", date: "2026-08-29T10:01:00Z" },
        parents: ["parent-sha"],
        url: `https://gitlab.com/gitlab-org/gitlab-foss/-/commit/${sha}`,
        files: [
          { path: "src/provider.ts", status: "modified", additions: 2, deletions: 1 },
          { path: "generated.js", status: "modified", additions: null, deletions: null },
        ],
        filesComplete: null,
      });
      expect(JSON.stringify(result)).not.toContain("diff");
    });

    it.each(["invalid", "101"])("stops on unsafe next-page header %s", async (nextPage) => {
      const sha = "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38";
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        id: sha,
        message: "one page",
        author_name: "Ori",
        author_email: "ori@example.com",
        authored_date: "2026-08-29T10:00:00Z",
        committer_name: "Ori",
        committer_email: "ori@example.com",
        committed_date: "2026-08-29T10:00:00Z",
        parent_ids: [],
        web_url: `https://gitlab.com/gitlab-org/gitlab-foss/-/commit/${sha}`,
      });
      mocks.rawFetch.mockResolvedValueOnce({
        data: [],
        headers: glHeaders({ nextPage }),
      });

      await gl.commits.get({ owner: "gitlab-org", repo: "gitlab-foss" }, { sha });

      expect(mocks.rawFetch).toHaveBeenCalledTimes(1);
    });

    it("keeps GitLab patch states and completeness conservative", async () => {
      const ref = "feature/my-change";
      const sha = "cb9d4e5dc0f07fd9504b74e6ef58c37e9a32af38";
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        id: sha,
        message: "patch",
        author_name: "Ori",
        author_email: "ori@example.com",
        authored_date: "2026-08-29T10:00:00Z",
        committer_name: "Ori",
        committer_email: "ori@example.com",
        committed_date: "2026-08-29T10:00:00Z",
        parent_ids: [],
        web_url: `https://gitlab.com/gitlab-org/gitlab-foss/-/commit/${sha}`,
      });
      mocks.rawFetch.mockResolvedValueOnce({
        data: [
          {
            old_path: "old.ts",
            new_path: "new.ts",
            new_file: false,
            renamed_file: true,
            deleted_file: false,
            diff: "",
          },
          {
            old_path: "logo.png",
            new_path: "logo.png",
            new_file: false,
            renamed_file: false,
            deleted_file: false,
            diff: "Binary files a/logo.png and b/logo.png differ",
          },
          {
            old_path: "generated.js",
            new_path: "generated.js",
            new_file: false,
            renamed_file: false,
            deleted_file: false,
            too_large: true,
            diff: "",
          },
        ],
        headers: glHeaders(),
      });

      const result = await gl.commits.readPatch(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        { sha: ref },
      );

      expect(mocks.client).toHaveBeenLastCalledWith(
        "/projects/278964/repository/commits/feature%2Fmy-change",
      );
      expect(result.filesComplete).toBeNull();
      expect(result.states).toEqual({ included: 1, binary: 1, unavailable: 1 });
      expect(result.content).toContain("--- renamed new.ts from old.ts");
      expect(result.content).toContain("[binary patch omitted]");
      expect(result.content).toContain("[patch unavailable from provider]");
    });
  });

  // --- Issues ---

  describe("issues.list", () => {
    it("lists issues through forges by project path", async () => {
      forge.threads.list.mockReturnValueOnce(listing({ items: raws(glIssue) }));

      const result = await gl.issues.list({ owner: "gitlab-org", repo: "gitlab-foss" });

      expect(forge.threads.list).toHaveBeenCalledWith(
        repoRef(forge, { owner: "gitlab-org", name: "gitlab-foss" }),
        {
          perPage: 30,
          kind: "issue",
          state: "all",
        },
      );
      expect(result.items).toHaveLength(1);
      expect(result.items[0]?.assignees).toEqual([{ login: "triager" }]);
      expect(result.items[0]?.url).toBe("https://gitlab.com/gitlab-org/gitlab-foss/-/issues/15");
    });

    it("passes a named state on for forges to spell the GitLab way", async () => {
      forge.threads.list.mockReturnValueOnce(listing({ items: [] }));

      await gl.issues.list({ owner: "o", repo: "r" }, { state: "open" });

      expect(forge.threads.list).toHaveBeenCalledWith(repoRef(forge, { owner: "o", name: "r" }), {
        perPage: 30,
        kind: "issue",
        state: "open",
      });
    });
  });

  describe("issues.search", () => {
    it("searches project issues with text, state, and pagination", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [glIssue],
        headers: glHeaders({ nextPage: "3", total: "7" }),
      });

      const result = await gl.issues.search(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        {
          query: "runner timeout",
          state: "open",
          cursor: cursorFor("issues.search", {
            page: 2,
            subject: ["gitlab-org", "gitlab-foss", "runner timeout"],
            filters: {
              state: "open",
              perPage: 1,
            },
          }),
          perPage: 1,
        },
      );

      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/issues",
        query: {
          search: "runner timeout",
          state: "opened",
          page: 2,
          per_page: 1,
        },
      });
      expect(result).toMatchObject({
        items: [expect.objectContaining({ number: 15 })],
        incomplete: false,
        totalCount: 7,
        nextCursor: cursorFor("issues.search", {
          page: 3,
          subject: ["gitlab-org", "gitlab-foss", "runner timeout"],
          filters: {
            state: "open",
            perPage: 1,
          },
        }),
      });
    });
  });

  describe("issues.get", () => {
    it("uses iid for project-scoped lookup", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(glIssue);

      const issue = await gl.issues.get({ owner: "gitlab-org", repo: "gitlab-foss", number: 15 });

      expect(mocks.client).toHaveBeenLastCalledWith("/projects/278964/issues/15");
      expect(issue.number).toBe(15);
      expect(issue.assignees).toEqual([{ login: "triager" }]);
      expect(issue.url).toBe("https://gitlab.com/gitlab-org/gitlab-foss/-/issues/15");
    });

    it("reads current state on every call", async () => {
      const closed = { ...glIssue, state: "closed", updated_at: "2024-03-03T11:00:00Z" };
      mockProjectResolve(278964);
      mocks.cachedFetch.mockResolvedValue(glIssue);
      mocks.client.mockResolvedValueOnce(glIssue).mockResolvedValueOnce(closed);

      await gl.issues.get({ owner: "gitlab-org", repo: "gitlab-foss", number: 15 });
      const issue = await gl.issues.get({ owner: "gitlab-org", repo: "gitlab-foss", number: 15 });

      expect(issue.state).toBe("closed");
      expect(issue.updatedAt).toBe("2024-03-03T11:00:00Z");
      expect(mocks.client).toHaveBeenCalledTimes(3);
      expect(mocks.cachedFetch).not.toHaveBeenCalled();
    });
  });

  describe("issues.transfer", () => {
    it("moves the issue and reads it back in the target project", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(glIssue);
      mockProjectResolve(13083);
      mocks.client.mockResolvedValueOnce({
        ...glIssue,
        iid: 4,
        web_url: "https://gitlab.com/gitlab-org/gitlab/-/issues/4",
      });
      forge.threads.transfer.mockResolvedValueOnce({
        forge: "gitlab",
        instance: "gitlab.com",
        repo: { owner: "gitlab-org", name: "gitlab" },
        kind: "issue",
        number: "4",
      });

      const issue = await gl.issues.transfer(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 15 },
        { owner: "gitlab-org", repo: "gitlab" },
      );

      expect(forge.threads.transfer).toHaveBeenCalledWith(
        {
          forge: "gitlab",
          instance: "gitlab.com",
          repo: repoRef(forge, { owner: "gitlab-org", name: "gitlab-foss" }),
          kind: "issue",
          number: "15",
        },
        repoRef(forge, { owner: "gitlab-org", name: "gitlab" }),
      );
      expect(mocks.client).toHaveBeenLastCalledWith("/projects/13083/issues/4");
      expect(issue).toMatchObject({
        number: 4,
        url: "https://gitlab.com/gitlab-org/gitlab/-/issues/4",
      });
    });

    it("never moves an issue it could not read", async () => {
      mockProjectResolve(278964);
      mocks.client.mockRejectedValueOnce(makeFetchError(404));

      await expect(
        gl.issues.transfer(
          { owner: "gitlab-org", repo: "gitlab-foss", number: 15 },
          { owner: "gitlab-org", repo: "gitlab" },
        ),
      ).rejects.toMatchObject({ status: 404, platform: "gitlab" });
      expect(forge.threads.transfer).not.toHaveBeenCalled();
    });
  });

  describe("issues.create", () => {
    it("maps body, labels, and a single assignee", async () => {
      mockProjectResolve(278964);
      mocks.client
        .mockResolvedValueOnce([{ ...glUserSearchHit, id: 9, username: "triager" }])
        .mockResolvedValueOnce(glIssue);

      const issue = await gl.issues.create(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        {
          title: "New issue",
          body: "Description here",
          labels: ["bug", "urgent"],
          assignees: ["triager"],
        },
      );

      expect(mocks.client).toHaveBeenNthCalledWith(2, "/users", {
        query: { username: "triager" },
      });
      expect(mocks.client).toHaveBeenLastCalledWith("/projects/278964/issues", {
        method: "POST",
        body: {
          title: "New issue",
          description: "Description here",
          labels: "bug,urgent",
          assignee_id: 9,
        },
      });
      expect(issue.assignees).toEqual([{ login: "triager" }]);
      expect(issue.url).toBe("https://gitlab.com/gitlab-org/gitlab-foss/-/issues/15");
    });
  });

  describe("issues.listComments", () => {
    it("fetches issue notes oldest first and drops system notes", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [glNote, glSystemNote],
        headers: glHeaders({ nextPage: "2", total: "5" }),
      });

      const result = await gl.issues.listComments({
        owner: "gitlab-org",
        repo: "gitlab-foss",
        number: 7,
      });

      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/issues/7/notes",
        query: {
          page: 1,
          per_page: 30,
          order_by: "created_at",
          sort: "asc",
        },
      });
      expect(result.items).toEqual([
        {
          id: "2201",
          body: "Hit the same thing on 16.9",
          author: { login: "commenter" },
          url: "",
          createdAt: "2024-03-13T08:00:00Z",
          updatedAt: "2024-03-13T08:15:00Z",
        },
      ]);
      expect(result.nextCursor).toBeDefined();
      expect(result.nextCursor).toBe(
        cursorFor("issues.listComments", {
          page: 2,
          subject: ["gitlab-org", "gitlab-foss", 7],
          filters: {},
        }),
      );
      expect(result.totalCount).toBeUndefined();
    });
  });

  describe("issues.getComment", () => {
    it("reads one note scoped to its issue", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(glNote);

      const comment = await gl.issues.getComment(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 7 },
        { commentId: "2201" },
      );

      expect(mocks.client).toHaveBeenLastCalledWith("/projects/278964/issues/7/notes/2201");
      expect(comment).toMatchObject({ id: "2201", body: "Hit the same thing on 16.9" });
    });

    it("reads the current comment body on every call", async () => {
      const edited = { ...glNote, body: "Edited after the first read" };
      mockProjectResolve(278964);
      mocks.cachedFetch.mockResolvedValue(glNote);
      mocks.client.mockResolvedValueOnce(glNote).mockResolvedValueOnce(edited);

      await gl.issues.getComment(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 7 },
        { commentId: "2201" },
      );
      const comment = await gl.issues.getComment(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 7 },
        { commentId: "2201" },
      );

      expect(comment.body).toBe("Edited after the first read");
      expect(mocks.client).toHaveBeenCalledTimes(3);
      expect(mocks.cachedFetch).not.toHaveBeenCalled();
    });

    it("answers 404 for a note the list would drop", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(glSystemNote);

      await expect(
        gl.issues.getComment(
          { owner: "gitlab-org", repo: "gitlab-foss", number: 7 },
          { commentId: "2301" },
        ),
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe("createComment", () => {
    it("posts a note on the issue", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(glNote);

      const comment = await gl.issues.createComment(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 7 },
        {
          body: "Hit the same thing on 16.9",
        },
      );

      expect(mocks.client).toHaveBeenLastCalledWith("/projects/278964/issues/7/notes", {
        method: "POST",
        body: { body: "Hit the same thing on 16.9" },
      });
      expect(comment).toMatchObject({ id: "2201", body: "Hit the same thing on 16.9" });
    });

    it("posts on the merge request, not on the issue with the same number", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(glNote);

      await gl.pullRequests.createComment(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 7 },
        { body: "Rebased" },
      );

      expect(mocks.client).toHaveBeenLastCalledWith("/projects/278964/merge_requests/7/notes", {
        method: "POST",
        body: { body: "Rebased" },
      });
    });
  });

  // --- Merge Requests → Pull Requests ---

  describe("pullRequests.list", () => {
    it("fetches merge_requests endpoint and maps to pullRequests", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [glMergeRequest],
        headers: glHeaders(),
      });

      const result = await gl.pullRequests.list({ owner: "gitlab-org", repo: "gitlab-foss" });

      expect(mocks.rawFetch).toHaveBeenCalledWith(
        mocks.client,
        expect.objectContaining({ url: "/projects/278964/merge_requests" }),
      );
      expect(result.items[0]).toMatchObject({
        id: "7001",
        number: 33,
        title: "Refactor auth module",
        assignees: [{ login: "maintainer" }],
        sourceBranch: "refactor/auth",
        targetBranch: "main",
        merged: false,
        draft: false,
        mergeCommitSha: "",
        headSha: "9a6b45222d6f39adda15a820060d9d65adab2359",
        mergeable: true,
        mergeStatus: "ci_must_pass",
        url: "https://gitlab.com/gitlab-org/gitlab-foss/-/merge_requests/33",
      });
    });
  });

  describe("pullRequests.listFiles", () => {
    it("reads changed files and derives counts from available diffs", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [
          {
            old_path: "src/auth.ts",
            new_path: "src/auth.ts",
            new_file: false,
            renamed_file: false,
            deleted_file: false,
            collapsed: false,
            too_large: false,
            diff: "--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,3 +1,4 @@\n unchanged\n-removed\n---counter\n+added\n+added again\n+++counter",
          },
          {
            old_path: "generated.js",
            new_path: "generated.js",
            new_file: false,
            renamed_file: false,
            deleted_file: false,
            collapsed: false,
            too_large: true,
            diff: "",
          },
        ],
        headers: glHeaders({ nextPage: "3", total: "4" }),
      });

      const result = await gl.pullRequests.listFiles(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        {
          cursor: cursorFor("pullRequests.listFiles", {
            page: 2,
            subject: ["gitlab-org", "gitlab-foss", 33],
            filters: {
              perPage: 2,
            },
          }),
          perPage: 2,
        },
      );

      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/merge_requests/33/diffs",
        query: { page: 2, per_page: 2 },
      });
      expect(result).toEqual({
        items: [
          {
            path: "src/auth.ts",
            status: "modified",
            additions: 3,
            deletions: 2,
          },
          {
            path: "generated.js",
            status: "modified",
            additions: null,
            deletions: null,
          },
        ],
        totalCount: 4,
        nextCursor: cursorFor("pullRequests.listFiles", {
          page: 3,
          subject: ["gitlab-org", "gitlab-foss", 33],
          filters: {
            perPage: 2,
          },
        }),
      });
    });
  });

  describe("commits.listChecks", () => {
    it("resolves a branch to its commit and lists that commit's pipelines", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce({ id: glPipeline.sha });
      mocks.rawFetch.mockResolvedValueOnce({
        data: [{ ...glPipeline, status: "running" }],
        headers: glHeaders({ nextPage: "3", total: "5" }),
      });
      mocks.client.mockResolvedValueOnce({ ...glPipeline, name: "verify" });

      const result = await gl.commits.listChecks(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        {
          ref: "feat/checks",
          cursor: cursorFor("commits.listChecks", {
            page: 2,
            subject: ["gitlab-org", "gitlab-foss", "feat/checks"],
            filters: {
              perPage: 1,
            },
          }),
          perPage: 1,
        },
      );

      expect(mocks.client).toHaveBeenNthCalledWith(
        2,
        "/projects/278964/repository/commits/feat%2Fchecks",
      );
      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/pipelines",
        query: { sha: glPipeline.sha, page: 2, per_page: 1 },
      });
      expect(result).toEqual({
        items: [
          {
            id: "9001",
            name: "verify",
            status: "in_progress",
            conclusion: null,
            url: "https://gitlab.com/gitlab-org/gitlab-foss/-/pipelines/9001",
          },
        ],
        totalCount: 5,
        nextCursor: cursorFor("commits.listChecks", {
          page: 3,
          subject: ["gitlab-org", "gitlab-foss", "feat/checks"],
          filters: { perPage: 1 },
        }),
      });
    });

    it("answers NotFoundError for a ref the project lacks", async () => {
      mockProjectResolve(278964);
      mocks.client.mockRejectedValueOnce(makeFetchError(404));

      await expect(
        gl.commits.listChecks({ owner: "gitlab-org", repo: "gitlab-foss" }, { ref: "missing" }),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(mocks.rawFetch).not.toHaveBeenCalled();
    });
  });

  describe("pullRequests.listChecks", () => {
    it("reads and normalizes merge-request pipelines", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(mergeRequestHead(glMergeRequest.sha));
      mocks.rawFetch.mockResolvedValueOnce({
        data: [
          { ...glPipeline, id: 8999, sha: "stale-revision" },
          { ...glPipeline, sha: glMergeRequest.sha, status: "running" },
        ],
        headers: glHeaders(),
      });
      mocks.client.mockResolvedValueOnce({ ...glPipeline, name: "verify", status: "running" });

      const result = await gl.pullRequests.listChecks(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        {
          perPage: 2,
        },
      );

      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/merge_requests/33/pipelines",
        query: { page: 1, per_page: 100 },
      });
      expect(mocks.client).toHaveBeenCalledWith("/projects/278964/pipelines/9001");
      expect(mocks.client).not.toHaveBeenCalledWith("/projects/278964/pipelines/8999");
      expect(result).toEqual({
        items: [
          {
            id: "9001",
            name: "verify",
            status: "in_progress",
            conclusion: null,
            url: "https://gitlab.com/gitlab-org/gitlab-foss/-/pipelines/9001",
          },
        ],
      });
    });

    it("walks stale pipeline pages to preserve normalized pagination", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(mergeRequestHead(glMergeRequest.sha));
      mocks.rawFetch
        .mockResolvedValueOnce({
          data: [{ ...glPipeline, sha: "stale-revision" }],
          headers: glHeaders({ nextPage: "2" }),
        })
        .mockResolvedValueOnce({
          data: [
            { ...glPipeline, sha: glMergeRequest.sha },
            { ...glPipeline, id: 9002, sha: glMergeRequest.sha },
          ],
          headers: glHeaders(),
        });
      mocks.client.mockResolvedValueOnce({ ...glPipeline, name: null });

      const result = await gl.pullRequests.listChecks(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        {
          perPage: 1,
        },
      );

      expect(mocks.rawFetch).toHaveBeenNthCalledWith(1, mocks.client, {
        url: "/projects/278964/merge_requests/33/pipelines",
        query: { page: 1, per_page: 100 },
      });
      expect(mocks.rawFetch).toHaveBeenNthCalledWith(2, mocks.client, {
        url: "/projects/278964/merge_requests/33/pipelines",
        query: { page: 2, per_page: 100 },
      });
      expect(result).toMatchObject({
        items: [expect.objectContaining({ id: "9001" })],
        nextCursor: cursorFor("pullRequests.listChecks", {
          page: 2,
          subject: ["gitlab-org", "gitlab-foss", 33],
          filters: {
            perPage: 1,
          },
        }),
      });
    });

    it("uses stable fallbacks when the pipeline has no name and no URL", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(mergeRequestHead(glMergeRequest.sha));
      mocks.rawFetch.mockResolvedValueOnce({
        data: [{ ...glPipeline, sha: glMergeRequest.sha, web_url: null }],
        headers: glHeaders(),
      });
      mocks.client.mockResolvedValueOnce({ ...glPipeline, name: null, web_url: null });

      const result = await gl.pullRequests.listChecks({
        owner: "gitlab-org",
        repo: "gitlab-foss",
        number: 33,
      });

      expect(result.items[0]).toMatchObject({ name: "pipeline", url: "" });
    });

    it("reads the name of a fork pipeline from the fork", async () => {
      const forkPipeline = { ...glPipeline, project_id: 41372369, sha: glMergeRequest.sha };
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(mergeRequestHead(glMergeRequest.sha));
      mocks.rawFetch.mockResolvedValueOnce({ data: [forkPipeline], headers: glHeaders() });
      mocks.client.mockResolvedValueOnce({
        ...forkPipeline,
        name: "Ruby 3.3.12 MR (community contribution)",
      });

      const result = await gl.pullRequests.listChecks({
        owner: "gitlab-org",
        repo: "gitlab-foss",
        number: 33,
      });

      expect(mocks.client).toHaveBeenCalledWith("/projects/41372369/pipelines/9001");
      expect(result.items).toEqual([
        {
          id: "9001",
          name: "Ruby 3.3.12 MR (community contribution)",
          status: "completed",
          conclusion: "failure",
          url: "https://gitlab.com/gitlab-org/gitlab-foss/-/pipelines/9001",
        },
      ]);
    });

    it("keeps every listed pipeline whose name lookup fails", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(mergeRequestHead(glMergeRequest.sha));
      mocks.rawFetch.mockResolvedValueOnce({
        data: [
          { ...glPipeline, sha: glMergeRequest.sha },
          { ...glPipeline, id: 9002, project_id: 41372369, sha: glMergeRequest.sha },
          { ...glPipeline, id: 9003, sha: glMergeRequest.sha },
          { ...glPipeline, id: 9004, sha: glMergeRequest.sha },
        ],
        headers: glHeaders(),
      });
      mocks.client
        .mockResolvedValueOnce({ ...glPipeline, name: "Ruby 3.3.12 MR" })
        .mockRejectedValueOnce(makeFetchError(403))
        .mockRejectedValueOnce(makeFetchError(404))
        .mockRejectedValueOnce(makeFetchError(429));

      const result = await gl.pullRequests.listChecks({
        owner: "gitlab-org",
        repo: "gitlab-foss",
        number: 33,
      });

      expect(result.items.map((check) => [check.id, check.name])).toEqual([
        ["9001", "Ruby 3.3.12 MR"],
        ["9002", "pipeline"],
        ["9003", "pipeline"],
        ["9004", "pipeline"],
      ]);
      expect(warn).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("pipeline 9004"));
    });

    it("reads the pipeline name again on every call", async () => {
      mockProjectResolve(278964);
      for (const name of ["Ruby 3.3.12 MR", "Ruby 3.3.12 MR [renamed]"]) {
        mocks.client.mockResolvedValueOnce(mergeRequestHead(glMergeRequest.sha));
        mocks.rawFetch.mockResolvedValueOnce({
          data: [{ ...glPipeline, sha: glMergeRequest.sha }],
          headers: glHeaders(),
        });
        mocks.client.mockResolvedValueOnce({ ...glPipeline, name });

        const result = await gl.pullRequests.listChecks({
          owner: "gitlab-org",
          repo: "gitlab-foss",
          number: 33,
        });

        expect(result.items[0]?.name).toBe(name);
      }
      expect(mocks.cachedFetch).not.toHaveBeenCalled();
    });

    it("reads at most five pipeline names at a time", async () => {
      const rows = Array.from({ length: 7 }, (_, index) => ({
        ...glPipeline,
        id: 9100 + index,
        sha: glMergeRequest.sha,
      }));
      let inFlight = 0;
      let peak = 0;
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(mergeRequestHead(glMergeRequest.sha));
      mocks.rawFetch.mockResolvedValueOnce({ data: rows, headers: glHeaders() });
      mocks.client.mockImplementation(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        return { ...glPipeline, name: null };
      });

      const result = await gl.pullRequests.listChecks({
        owner: "gitlab-org",
        repo: "gitlab-foss",
        number: 33,
      });

      expect(mocks.client).toHaveBeenCalledTimes(9);
      expect(peak).toBe(5);
      expect(result.items.map((check) => check.id)).toEqual(rows.map((row) => String(row.id)));
    });

    it("keeps the merged results pipeline GitLab evaluates for the head", async () => {
      const mergeRef = "refs/merge-requests/33/merge";
      const headPipeline = { ...glPipeline, id: 9003, sha: "merge-commit-revision", ref: mergeRef };
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(mergeRequestHead(glMergeRequest.sha, 9003));
      mocks.rawFetch.mockResolvedValueOnce({
        data: [
          { ...headPipeline, status: "success" },
          { ...glPipeline, id: 9002, sha: "previous-merge-commit", ref: mergeRef },
          { ...glPipeline, sha: glMergeRequest.sha, status: "running" },
        ],
        headers: glHeaders(),
      });
      mocks.client
        .mockResolvedValueOnce({ ...headPipeline, name: "Ruby 3.3.12 MR" })
        .mockResolvedValueOnce({ ...glPipeline, name: null });

      const result = await gl.pullRequests.listChecks({
        owner: "gitlab-org",
        repo: "gitlab-foss",
        number: 33,
      });

      expect(mocks.client).toHaveBeenCalledWith("/projects/278964/pipelines/9003");
      expect(mocks.client).toHaveBeenCalledWith("/projects/278964/pipelines/9001");
      expect(result.items.map((check) => [check.id, check.conclusion])).toEqual([
        ["9003", "success"],
        ["9001", null],
      ]);
    });

    it("leaves out the previous head's pipeline that head_pipeline still names", async () => {
      const previousHead = { ...glPipeline, id: 9000, sha: "previous-revision" };
      mocks.client.mockImplementation(async (url: string) => {
        if (url === "/projects/gitlab-org%2Fgitlab-foss") return { id: 278964 };
        if (url === "/projects/278964/merge_requests/33") {
          return { ...glMergeRequest, head_pipeline: previousHead };
        }
        if (url === glGraphqlUrl) return mergeRequestHead(glMergeRequest.sha);
        return { ...glPipeline, name: null };
      });
      mocks.rawFetch.mockResolvedValueOnce({
        data: [{ ...glPipeline, sha: glMergeRequest.sha, status: "running" }, previousHead],
        headers: glHeaders(),
      });

      const result = await gl.pullRequests.listChecks({
        owner: "gitlab-org",
        repo: "gitlab-foss",
        number: 33,
      });

      expect(result.items.map((check) => check.id)).toEqual(["9001"]);
    });

    it("reads the head by project id from the instance's GraphQL endpoint", async () => {
      const selfHosted = new GitLabProvider({
        baseURL: "https://gitlab.example.com/gitlab/",
        token: "glpat-test",
      });
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(mergeRequestHead(glMergeRequest.sha));
      mocks.rawFetch.mockResolvedValueOnce({ data: [], headers: glHeaders() });

      await selfHosted.pullRequests.listChecks({
        owner: "gitlab-org",
        repo: "gitlab-foss",
        number: 33,
      });

      expect(mocks.client).toHaveBeenCalledWith("https://gitlab.example.com/gitlab/api/graphql", {
        method: "POST",
        body: {
          query: expect.stringContaining("headPipeline"),
          variables: { projects: ["gid://gitlab/Project/278964"], iid: "33" },
        },
        retry: 2,
      });
    });

    it("answers a merge request GraphQL cannot find as not found", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce({
        data: { projects: { nodes: [{ mergeRequest: null }] } },
      });

      const error = await gl.pullRequests
        .listChecks({ owner: "gitlab-org", repo: "gitlab-foss", number: 33 })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(NotFoundError);
      expect(error).toMatchObject({ message: "Merge request not found: !33", platform: "gitlab" });
      expect(mocks.rawFetch).not.toHaveBeenCalled();
    });

    it("passes on the first GraphQL error", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce({
        data: null,
        errors: [{ message: "Query has complexity of 300, which exceeds max complexity of 250" }],
      });

      const error = await gl.pullRequests
        .listChecks({ owner: "gitlab-org", repo: "gitlab-foss", number: 33 })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ForgesError);
      expect(error).toMatchObject({
        message: "Query has complexity of 300, which exceeds max complexity of 250",
        platform: "gitlab",
      });
    });
  });

  describe("pullRequests.listReviews", () => {
    const approvals = {
      approved_by: [
        {
          user: { id: 1758950, username: "iamricecake" },
          approved_at: "2026-09-17T10:33:05.619Z",
        },
      ],
    };
    const reviewers = [
      { user: { id: 1758950, username: "iamricecake" }, state: "reviewed" },
      { user: { id: 21826781, username: "GitLabDuo" }, state: "reviewed" },
      { user: { id: 2293, username: "brodock" }, state: "requested_changes" },
      { user: { id: 4, username: "waiting" }, state: "unreviewed" },
      { user: { id: 5, username: "withdrew" }, state: "unapproved" },
      { user: { id: 6, username: "ancient" } },
      { user: { id: 7, username: "drafting" }, state: "review_started" },
    ];

    it("merges approvals with each reviewer's stance, approvals first", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(approvals).mockResolvedValueOnce(reviewers);

      const result = await gl.pullRequests.listReviews({
        owner: "gitlab-org",
        repo: "gitlab-foss",
        number: 33,
      });

      expect(mocks.client).toHaveBeenCalledWith("/projects/278964/merge_requests/33/approvals");
      expect(mocks.client).toHaveBeenCalledWith("/projects/278964/merge_requests/33/reviewers");
      expect(result).toEqual({
        items: [
          {
            id: "1758950",
            state: "approved",
            body: "",
            author: { login: "iamricecake" },
            revision: "",
            submittedAt: "2026-09-17T10:33:05.619Z",
            url: "",
          },
          {
            id: "21826781",
            state: "commented",
            body: "",
            author: { login: "GitLabDuo" },
            revision: "",
            submittedAt: "",
            url: "",
          },
          {
            id: "2293",
            state: "changes_requested",
            body: "",
            author: { login: "brodock" },
            revision: "",
            submittedAt: "",
            url: "",
          },
          {
            id: "5",
            state: "dismissed",
            body: "",
            author: { login: "withdrew" },
            revision: "",
            submittedAt: "",
            url: "",
          },
          {
            id: "7",
            state: "pending",
            body: "",
            author: { login: "drafting" },
            revision: "",
            submittedAt: "",
            url: "",
          },
        ],
        totalCount: 5,
      });
    });

    it("cuts the page locally because neither endpoint paginates", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(approvals).mockResolvedValueOnce(reviewers);

      const result = await gl.pullRequests.listReviews(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        {
          cursor: cursorFor("pullRequests.listReviews", {
            page: 2,
            subject: ["gitlab-org", "gitlab-foss", 33],
            filters: {
              perPage: 3,
            },
          }),
          perPage: 3,
        },
      );

      expect(result).toMatchObject({
        items: [
          expect.objectContaining({ id: "5", state: "dismissed" }),
          expect.objectContaining({ id: "7", state: "pending" }),
        ],
        totalCount: 5,
      });
    });

    it("reports a next page when the stances run past it", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(approvals).mockResolvedValueOnce(reviewers);

      const result = await gl.pullRequests.listReviews(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        {
          perPage: 3,
        },
      );

      expect(result.items.map((review) => review.id)).toEqual(["1758950", "21826781", "2293"]);
      expect(result).toMatchObject({
        nextCursor: cursorFor("pullRequests.listReviews", {
          page: 2,
          subject: ["gitlab-org", "gitlab-foss", 33],
          filters: {
            perPage: 3,
          },
        }),
      });
    });
  });

  describe("releases", () => {
    const glRelease = {
      tag_name: "v1.118.0",
      name: "v1.118.0",
      description: "## Changelog",
      created_at: "2026-09-15T12:29:10.343Z",
      released_at: "2026-09-15T12:29:10.343Z",
      upcoming_release: false,
      author: { id: 40269453, username: "service-code-review-glab" },
      commit: { id: "570955d4252f860d6b0cbf3fd2ec44f86a7e6957" },
      _links: { self: "https://gitlab.com/gitlab-org/cli/-/releases/v1.118.0" },
    };
    const release = {
      id: "v1.118.0",
      tag: "v1.118.0",
      name: "v1.118.0",
      body: "## Changelog",
      draft: false,
      prerelease: false,
      author: { login: "service-code-review-glab" },
      createdAt: "2026-09-15T12:29:10.343Z",
      publishedAt: "2026-09-15T12:29:10.343Z",
      url: "https://gitlab.com/gitlab-org/cli/-/releases/v1.118.0",
    };

    it("lists releases keyed by tag and pages by x-next-page", async () => {
      forge.releases.list.mockReturnValueOnce(
        listing({
          items: raws(glRelease, {
            ...glRelease,
            tag_name: "v1.117.0",
            name: null,
            description: null,
          }),
          total: 157,
          cursor: { nextUrl: "https://gitlab.com/api/v4/projects/278964/releases?page=2" },
        }),
      );

      const result = await gl.releases.list({ owner: "gitlab-org", repo: "cli" }, { perPage: 2 });

      expect(forge.releases.list).toHaveBeenCalledWith(
        repoRef(forge, { owner: "gitlab-org", name: "cli" }),
        {
          perPage: 2,
        },
      );
      expect(result).toEqual({
        items: [release, { ...release, id: "v1.117.0", tag: "v1.117.0", name: "", body: "" }],
        totalCount: 157,
        nextCursor: expect.any(String),
      });
    });

    it("reads one release by its tag, slash and all", async () => {
      forge.releases.getByTag.mockResolvedValueOnce({
        raw: { ...glRelease, tag_name: "release/1.118", author: null, _links: null },
      });

      const result = await gl.releases.get(
        { owner: "gitlab-org", repo: "cli" },
        { tag: "release/1.118" },
      );

      expect(forge.releases.getByTag).toHaveBeenCalledWith(
        repoRef(forge, { owner: "gitlab-org", name: "cli" }),
        "release/1.118",
      );
      expect(result).toEqual({
        ...release,
        id: "release/1.118",
        tag: "release/1.118",
        author: { login: "" },
        url: "",
      });
    });

    it("creates a release with description and ref", async () => {
      forge.releases.create.mockResolvedValueOnce({ raw: glRelease });

      await gl.releases.create(
        { owner: "gitlab-org", repo: "cli" },
        {
          tag: "v1.118.0",
          name: "v1.118.0",
          body: "## Changelog",
          ref: "main",
        },
      );

      expect(forge.releases.create).toHaveBeenCalledWith(
        repoRef(forge, { owner: "gitlab-org", name: "cli" }),
        {
          tag: "v1.118.0",
          name: "v1.118.0",
          body: "## Changelog",
          target: "main",
        },
      );
    });

    it("updates a release by tag with PUT, slash encoded", async () => {
      const ref = {
        forge: "gitlab",
        instance: "gitlab.com",
        repo: repoRef(forge, { owner: "gitlab-org", name: "cli" }),
        id: "release/1.118",
        tag: "release/1.118",
      };
      forge.releases.update.mockResolvedValueOnce({
        raw: { ...glRelease, tag_name: "release/1.118", description: "edited" },
      });

      const result = await gl.releases.update(
        { owner: "gitlab-org", repo: "cli" },
        { tag: "release/1.118", body: "edited" },
      );

      expect(forge.releases.getByTag).not.toHaveBeenCalled();
      expect(forge.releases.update).toHaveBeenCalledWith(ref, { body: "edited" });
      expect(result).toEqual({
        ...release,
        id: "release/1.118",
        tag: "release/1.118",
        body: "edited",
      });
    });

    it.each([
      ["draft", { draft: true }],
      ["prerelease", { prerelease: true }],
    ])("refuses a %s release instead of publishing it", async (_flag, flags) => {
      const error = await gl.releases
        .create({ owner: "gitlab-org", repo: "cli" }, { tag: "v2.0.0", ...flags })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ForgesError);
      expect((error as ForgesError).status).toBe(501);
      await expect(
        gl.releases.update({ owner: "gitlab-org", repo: "cli" }, { tag: "v2.0.0", ...flags }),
      ).rejects.toMatchObject({
        status: 501,
      });
      expect(mocks.client).not.toHaveBeenCalled();
    });

    it("answers an update that only clears absent flags with a read", async () => {
      forge.releases.getByTag.mockResolvedValueOnce({ raw: glRelease });

      const result = await gl.releases.update(
        { owner: "gitlab-org", repo: "cli" },
        { tag: "v1.118.0", draft: false, prerelease: false },
      );

      expect(forge.releases.update).not.toHaveBeenCalled();
      expect(result).toEqual(release);
    });
  });

  describe("pullRequests.search", () => {
    it("searches project merge requests with text, state, and pagination", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [glMergedMR],
        headers: glHeaders({ nextPage: "3", total: "7" }),
      });

      const result = await gl.pullRequests.search(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        {
          query: "runner timeout",
          state: "closed",
          cursor: cursorFor("pullRequests.search", {
            page: 2,
            subject: ["gitlab-org", "gitlab-foss", "runner timeout"],
            filters: { state: "closed", perPage: 1 },
          }),
          perPage: 1,
        },
      );

      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/merge_requests",
        query: {
          search: "runner timeout",
          state: "closed",
          page: 2,
          per_page: 1,
        },
      });
      expect(result).toMatchObject({
        items: [
          {
            number: 34,
            merged: true,
            draft: false,
          },
        ],
        incomplete: false,
        totalCount: 7,
        nextCursor: cursorFor("pullRequests.search", {
          page: 3,
          subject: ["gitlab-org", "gitlab-foss", "runner timeout"],
          filters: { state: "closed", perPage: 1 },
        }),
      });
      expect(result.items[0]).not.toHaveProperty("sourceBranch");
      expect(result.items[0]).not.toHaveProperty("headSha");
    });
  });

  describe("pullRequests.get", () => {
    it("lists what closes_issues reports when asked", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce(glMergedMR);
      mocks.rawFetch
        .mockResolvedValueOnce({
          data: [
            {
              iid: 12,
              title: "Crash on save",
              state: "opened",
              web_url: "https://gitlab.com/gitlab-org/gitlab-foss/-/issues/12",
            },
            { id: "JIRA-5", title: "External ticket" },
          ],
          headers: glHeaders({ nextPage: "2" }),
        })
        .mockResolvedValueOnce({
          data: [
            {
              iid: 13,
              title: "Done already",
              state: "closed",
              web_url: "https://gitlab.com/gitlab-org/gitlab-foss/-/issues/13",
            },
          ],
          headers: glHeaders({ nextPage: "" }),
        });

      const pr = await gl.pullRequests.get(
        { owner: "o", repo: "r", number: 34 },
        { closingIssues: true },
      );

      expect(pr.number).toBe(34);
      expect(pr.closingIssues).toEqual([
        {
          number: 12,
          title: "Crash on save",
          state: "open",
          url: "https://gitlab.com/gitlab-org/gitlab-foss/-/issues/12",
        },
        {
          number: 13,
          title: "Done already",
          state: "closed",
          url: "https://gitlab.com/gitlab-org/gitlab-foss/-/issues/13",
        },
      ]);
      expect(mocks.rawFetch).toHaveBeenNthCalledWith(1, mocks.client, {
        url: "/projects/278964/merge_requests/34/closes_issues",
        query: { page: 1, per_page: 100 },
      });
      expect(mocks.rawFetch).toHaveBeenNthCalledWith(2, mocks.client, {
        url: "/projects/278964/merge_requests/34/closes_issues",
        query: { page: 2, per_page: 100 },
      });
      // One project lookup serves both concurrent reads.
      expect(mocks.client).toHaveBeenCalledTimes(2);
    });

    it("makes no closes_issues request by default", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce(glMergedMR);

      const pr = await gl.pullRequests.get({ owner: "o", repo: "r", number: 34 });

      expect(pr).not.toHaveProperty("closingIssues");
      expect(mocks.rawFetch).not.toHaveBeenCalled();
    });

    it("returns mapped merge request as pull request", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce(glMergedMR);

      const pr = await gl.pullRequests.get({ owner: "o", repo: "r", number: 34 });

      expect(pr.merged).toBe(true);
      expect(pr.state).toBe("closed");
      expect(pr.assignees).toEqual([{ login: "maintainer" }]);
      expect(pr.mergeCommitSha).toBe("cd9bbd8a3e8af73864ca3c7704211309fae8ce0e");
      expect(pr.headSha).toBe("9a6b45222d6f39adda15a820060d9d65adab2359");
      expect(pr.mergeable).toBe(true);
      expect(pr.mergeStatus).toBe("ci_must_pass");
      expect(pr.url).toBe("https://gitlab.com/gitlab-org/gitlab-foss/-/merge_requests/34");
    });

    it("reports when and by whom a merge request was merged", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        ...glMergedMR,
        merge_user: { username: "maintainer" },
        merged_by: { username: "maintainer" },
      });

      const pr = await gl.pullRequests.get({ owner: "o", repo: "r", number: 34 });

      expect(pr.mergedAt).toBe("2024-03-12T10:00:00Z");
      expect(pr.mergedBy).toEqual({ login: "maintainer" });
    });

    it("falls back to the deprecated merged_by", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({ ...glMergedMR, merged_by: { username: "maintainer" } });

      const pr = await gl.pullRequests.get({ owner: "o", repo: "r", number: 34 });

      expect(pr.mergedBy).toEqual({ login: "maintainer" });
    });

    it("ignores the merge user queued on an unmerged merge request", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        ...glMergeRequest,
        merge_when_pipeline_succeeds: true,
        merge_user: { username: "maintainer" },
      });

      const pr = await gl.pullRequests.get({ owner: "o", repo: "r", number: 33 });

      expect(pr.mergedAt).toBeNull();
      expect(pr.mergedBy).toBeNull();
    });

    it.each([
      ["cannot_be_merged", "conflict", false],
      ["unchecked", "checking", null],
    ])("maps merge status %s to %s", async (mergeStatus, detailedMergeStatus, mergeable) => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        ...glMergeRequest,
        merge_status: mergeStatus,
        detailed_merge_status: detailedMergeStatus,
      });

      const pr = await gl.pullRequests.get({ owner: "o", repo: "r", number: 33 });

      expect(pr.mergeable).toBe(mergeable);
      expect(pr.mergeStatus).toBe(detailedMergeStatus);
    });

    it("reads current state on every call", async () => {
      mockProjectResolve(278964);
      mocks.cachedFetch.mockResolvedValue(glMergeRequest);
      mocks.client
        .mockResolvedValueOnce(glMergeRequest)
        .mockResolvedValueOnce({ ...glMergedMR, iid: 33 });

      await gl.pullRequests.get({ owner: "gitlab-org", repo: "gitlab-foss", number: 33 });
      const pr = await gl.pullRequests.get({
        owner: "gitlab-org",
        repo: "gitlab-foss",
        number: 33,
      });

      expect(pr.merged).toBe(true);
      expect(pr.mergeCommitSha).toBe("cd9bbd8a3e8af73864ca3c7704211309fae8ce0e");
      expect(mocks.client).toHaveBeenCalledTimes(3);
      expect(mocks.cachedFetch).not.toHaveBeenCalled();
    });
  });

  describe("pullRequests.create", () => {
    it("maps fields and multiple assignees to the GitLab API", async () => {
      mockProjectResolve(278964);
      mocks.client
        .mockResolvedValueOnce([{ ...glUserSearchHit, id: 9, username: "maintainer" }])
        .mockResolvedValueOnce([{ ...glUserSearchHit, id: 10, username: "reviewer" }])
        .mockResolvedValueOnce(glMergeRequest);

      const pr = await gl.pullRequests.create(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        {
          title: "New MR",
          body: "Description",
          sourceBranch: "feature/x",
          targetBranch: "main",
          assignees: ["maintainer", "reviewer"],
        },
      );

      expect(mocks.client).toHaveBeenLastCalledWith("/projects/278964/merge_requests", {
        method: "POST",
        body: expect.objectContaining({
          title: "New MR",
          description: "Description",
          source_branch: "feature/x",
          target_branch: "main",
          assignee_ids: [9, 10],
        }),
      });
      expect(pr.assignees).toEqual([{ login: "maintainer" }]);
      expect(pr.url).toBe("https://gitlab.com/gitlab-org/gitlab-foss/-/merge_requests/33");
    });

    it("passes draft flag when set to true", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce({ ...glMergeRequest, draft: true });

      await gl.pullRequests.create(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        {
          title: "WIP: Draft MR",
          body: "Work in progress",
          sourceBranch: "draft/feature",
          targetBranch: "main",
          draft: true,
        },
      );

      expect(mocks.client).toHaveBeenLastCalledWith("/projects/278964/merge_requests", {
        method: "POST",
        body: {
          title: "WIP: Draft MR",
          description: "Work in progress",
          source_branch: "draft/feature",
          target_branch: "main",
          draft: true,
        },
      });
    });

    it("omits draft field when not specified", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(glMergeRequest);

      await gl.pullRequests.create(
        { owner: "gitlab-org", repo: "gitlab-foss" },
        {
          title: "Regular MR",
          body: "No draft flag",
          sourceBranch: "feature/y",
          targetBranch: "main",
        },
      );

      const calls = mocks.client.mock.calls;
      const callArgs = calls[calls.length - 1];
      const body = callArgs[1].body;
      expect(body).not.toHaveProperty("draft");
    });
  });

  describe("issues.update", () => {
    const issuePath = "/projects/278964/issues/15";

    it("sends only the changed fields in one PUT on the issue route", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce({ ...glIssue, state: "closed", labels: ["bug", "docs"] });

      const issue = await gl.issues.update(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 15 },
        {
          title: "Login page broken on Safari",
          state: "closed",
          addLabels: ["docs"],
          removeLabels: ["critical"],
        },
      );

      expect(mocks.client).toHaveBeenCalledTimes(2);
      expect(mocks.client).toHaveBeenLastCalledWith(issuePath, {
        method: "PUT",
        body: {
          title: "Login page broken on Safari",
          state_event: "close",
          add_labels: "docs",
          remove_labels: "critical",
        },
      });
      expect(issue.state).toBe("closed");
      expect(issue.labels).toEqual(["bug", "docs"]);
    });

    it("reads the issue before an assignee change and keeps the others", async () => {
      mockProjectResolve(278964);
      mocks.client
        .mockResolvedValueOnce({ ...glIssue, assignees: [{ id: 9, username: "triager" }] })
        .mockResolvedValueOnce([{ ...glUserSearchHit, id: 10, username: "reviewer" }])
        .mockResolvedValueOnce(glIssue);

      await gl.issues.update(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 15 },
        { addAssignees: ["reviewer"] },
      );

      expect(mocks.client).toHaveBeenNthCalledWith(2, issuePath);
      expect(mocks.client).toHaveBeenLastCalledWith(issuePath, {
        method: "PUT",
        body: { assignee_ids: [9, 10] },
      });
    });

    it("unassigns everyone with assignee_id 0", async () => {
      mockProjectResolve(278964);
      mocks.client
        .mockResolvedValueOnce({ ...glIssue, assignees: [{ id: 9, username: "triager" }] })
        .mockResolvedValueOnce({ ...glIssue, assignees: [] });

      await gl.issues.update(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 15 },
        { removeAssignees: ["triager"] },
      );

      expect(mocks.client).toHaveBeenLastCalledWith(issuePath, {
        method: "PUT",
        body: { assignee_id: 0 },
      });
    });

    it("refuses a comma in a label name before any request", async () => {
      await expect(
        gl.issues.update(
          { owner: "gitlab-org", repo: "gitlab-foss", number: 15 },
          { addLabels: ["a,b"] },
        ),
      ).rejects.toMatchObject({ status: 400, message: expect.stringContaining("a,b") });
      expect(mocks.client).not.toHaveBeenCalled();
    });
  });

  describe("pullRequests.merge", () => {
    const merge = "/projects/278964/merge_requests/33/merge";

    it("squashes by flag and sends the title and message as one commit message", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce({
        ...glMergeRequest,
        state: "merged",
        merged_at: "2026-09-28T10:00:00Z",
        merge_commit_sha: "f00d",
      });

      const pr = await gl.pullRequests.merge(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        {
          method: "squash",
          headSha: "abc123",
          title: "feat: dark mode",
          message: "Closes #42.",
        },
      );

      expect(JSON.parse(JSON.stringify(mocks.client.mock.calls[1]))).toEqual([
        merge,
        {
          method: "PUT",
          body: {
            squash: true,
            sha: "abc123",
            squash_commit_message: "feat: dark mode\n\nCloses #42.",
          },
        },
      ]);
      expect(mocks.client).toHaveBeenCalledTimes(2);
      expect(pr.merged).toBe(true);
      expect(pr.mergeCommitSha).toBe("f00d");
    });

    it("turns squash off for a merge commit and leaves it to the project when no method is given", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(glMergeRequest);
      await gl.pullRequests.merge(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        {
          method: "merge",
          title: "Merge dark mode",
        },
      );
      expect(JSON.parse(JSON.stringify(mocks.client.mock.calls[1]?.[1]))).toEqual({
        method: "PUT",
        body: { squash: false, merge_commit_message: "Merge dark mode" },
      });

      mocks.client.mockReset();
      mocks.client.mockResolvedValueOnce(glMergeRequest);
      await gl.pullRequests.merge(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        { title: "Dark mode" },
      );
      // The project ID is cached, so the merge is the only request.
      expect(JSON.parse(JSON.stringify(mocks.client.mock.calls[0]?.[1]))).toEqual({
        method: "PUT",
        body: { merge_commit_message: "Dark mode", squash_commit_message: "Dark mode" },
      });
    });

    it("refuses a rebase and a message without a title before any request", async () => {
      await expect(
        gl.pullRequests.merge(
          { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
          { method: "rebase" },
        ),
      ).rejects.toMatchObject({ status: 501, platform: "gitlab" });
      await expect(
        gl.pullRequests.merge(
          { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
          { message: "Closes #42." },
        ),
      ).rejects.toMatchObject({ status: 400, platform: "gitlab" });
      expect(mocks.client).not.toHaveBeenCalled();
    });

    it("says what to check when GitLab refuses the merge", async () => {
      mockProjectResolve(278964);
      mocks.client.mockRejectedValueOnce(makeFetchError(405, "405 Method Not Allowed"));

      await expect(
        gl.pullRequests.merge(
          { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
          { method: "squash" },
        ),
      ).rejects.toThrow(/Method Not Allowed\. The pull request cannot be merged as it stands/);
    });
  });

  describe("pullRequests.update", () => {
    const mr = "/projects/278964/merge_requests/33";

    it("sends only the changed fields in one PUT", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce({
        ...glMergeRequest,
        state: "closed",
        labels: ["refactor", "docs"],
      });

      const pr = await gl.pullRequests.update(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        {
          body: "New description",
          state: "closed",
          addLabels: ["docs", "api"],
          removeLabels: ["stale"],
        },
      );

      expect(mocks.client).toHaveBeenLastCalledWith(mr, {
        method: "PUT",
        body: {
          description: "New description",
          state_event: "close",
          add_labels: "docs,api",
          remove_labels: "stale",
        },
      });
      expect(mocks.client).toHaveBeenCalledTimes(2);
      expect(pr.state).toBe("closed");
    });

    it("removes a dot-named label, which travels in the body rather than a path", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(glMergeRequest);

      await gl.pullRequests.update(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        { removeLabels: ["."] },
      );

      expect(mocks.client).toHaveBeenLastCalledWith(mr, {
        method: "PUT",
        body: { remove_labels: "." },
      });
    });

    it("refuses a comma in a label name before any request, since GitLab would split it", async () => {
      await expect(
        gl.pullRequests.update(
          { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
          {
            title: "Renamed",
            addLabels: ["frontend,backend"],
          },
        ),
      ).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining("frontend,backend"),
      });
      expect(mocks.client).not.toHaveBeenCalled();
    });

    it("reopens with the reopen state event", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(glMergeRequest);

      await gl.pullRequests.update(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        { state: "open" },
      );

      expect(mocks.client).toHaveBeenLastCalledWith(mr, {
        method: "PUT",
        body: { state_event: "reopen" },
      });
    });

    it("keeps the current assignees and resolves only the added one", async () => {
      mockProjectResolve(278964);
      mocks.client
        .mockResolvedValueOnce({
          ...glMergeRequest,
          assignees: [
            { id: 9, username: "maintainer" },
            { id: 11, username: "former" },
          ],
        })
        .mockResolvedValueOnce([{ ...glUserSearchHit, id: 10, username: "reviewer" }])
        .mockResolvedValueOnce(glMergeRequest);

      await gl.pullRequests.update(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        {
          addAssignees: ["reviewer"],
          removeAssignees: ["Former"],
        },
      );

      expect(mocks.client).toHaveBeenNthCalledWith(2, mr);
      expect(mocks.client).toHaveBeenNthCalledWith(3, "/users", {
        query: { username: "reviewer" },
      });
      expect(mocks.client).toHaveBeenLastCalledWith(mr, {
        method: "PUT",
        body: { assignee_ids: [9, 10] },
      });
    });

    it("looks up a current assignee the response names without an id instead of dropping them", async () => {
      mockProjectResolve(278964);
      mocks.client
        .mockResolvedValueOnce(glMergeRequest)
        .mockResolvedValueOnce([{ ...glUserSearchHit, id: 9, username: "maintainer" }])
        .mockResolvedValueOnce([{ ...glUserSearchHit, id: 10, username: "reviewer" }])
        .mockResolvedValueOnce(glMergeRequest);

      await gl.pullRequests.update(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        {
          addAssignees: ["reviewer"],
        },
      );

      expect(mocks.client).toHaveBeenLastCalledWith(mr, {
        method: "PUT",
        body: { assignee_ids: [9, 10] },
      });
    });

    it("unassigns everyone with assignee_id 0 when the last one is removed", async () => {
      mockProjectResolve(278964);
      mocks.client
        .mockResolvedValueOnce({
          ...glMergeRequest,
          assignees: [{ id: 9, username: "maintainer" }],
        })
        .mockResolvedValueOnce({ ...glMergeRequest, assignees: [] });

      const pr = await gl.pullRequests.update(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        {
          removeAssignees: ["maintainer"],
        },
      );

      expect(mocks.client).toHaveBeenLastCalledWith(mr, {
        method: "PUT",
        body: { assignee_id: 0 },
      });
      expect(pr.assignees).toEqual([]);
    });
  });

  describe("pullRequests.listComments", () => {
    it("fetches merge-request notes by iid and keeps diff notes out", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [glNote, glDiffNote, glLegacyDiffNote],
        headers: glHeaders(),
      });

      const result = await gl.pullRequests.listComments(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 8 },
        {
          cursor: cursorFor("pullRequests.listComments", {
            page: 2,
            subject: ["gitlab-org", "gitlab-foss", 8],
            filters: {
              perPage: 10,
            },
          }),
          perPage: 10,
        },
      );

      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/merge_requests/8/notes",
        query: {
          page: 2,
          per_page: 10,
          order_by: "created_at",
          sort: "asc",
        },
      });
      expect(result.items.map((comment) => comment.id)).toEqual(["2201"]);
      expect(result.nextCursor).toBeUndefined();
    });
  });

  describe("pullRequests.listComments since", () => {
    it("keeps only notes edited from then on, since GitLab takes no such filter", async () => {
      mockProjectResolve(278964);
      const edited = { ...glNote, id: 2203, updated_at: "2024-03-14T10:00:00Z" };
      mocks.rawFetch.mockResolvedValueOnce({ data: [glNote, edited], headers: glHeaders() });

      const result = await gl.pullRequests.listComments(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 8 },
        { since: "2024-03-14T00:00:00Z" },
      );

      expect(result.items.map((comment) => comment.id)).toEqual(["2203"]);
      expect(result.totalCount).toBeUndefined();
    });
  });

  describe("pullRequests.getComment", () => {
    it("reads one note scoped to its merge request", async () => {
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(glNote);

      const comment = await gl.pullRequests.getComment(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 8 },
        { commentId: "2201" },
      );

      expect(mocks.client).toHaveBeenLastCalledWith("/projects/278964/merge_requests/8/notes/2201");
      expect(comment.id).toBe("2201");
    });
  });

  describe("events", () => {
    it("leaves title and state null, since a GitLab note names only the number", async () => {
      const origin = { forge: "gitlab", instance: "gitlab.com" } as const;
      const widgets = { ...origin, owner: "acme", name: "widgets" };
      forge.threads.events.mockReturnValueOnce(
        listing({
          items: [
            {
              ...origin,
              id: "901",
              kind: "referenced",
              kindRaw: "system",
              action: "other",
              summary: "maria mentioned in merge request !5",
              occurredAt: new Date("2026-11-01T10:00:00Z"),
              actor: { ...origin, login: "maria", id: "7" },
              detail: {
                type: "referenced",
                from: { ...origin, repo: widgets, kind: "pull_request", number: "5" },
              },
              source: "poll",
              payload: { id: 901, system: true, body: "mentioned in merge request !5" },
            },
          ],
        }),
      );

      const result = await gl.issues.listEvents({ owner: "acme", repo: "widgets", number: 3 });

      expect(result.items[0]?.reference).toEqual({
        repository: "acme/widgets",
        kind: "pull_request",
        number: 5,
        sha: null,
        title: null,
        state: null,
        url: null,
      });
    });
  });

  describe("reactions", () => {
    const glAward = (id: number, { name, created_at }: { name: string; created_at: string }) => ({
      id,
      name,
      user: { id: 33467498, username: "secresearch2026x", state: "active" },
      created_at,
      updated_at: created_at,
      awardable_id: 382515,
      awardable_type: "Issue",
      url: null,
    });

    it("lists award emoji under GitHub's names and keeps the rest", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [
          glAward(41959775, { name: "thumbsup", created_at: "2026-02-05T18:02:26.874Z" }),
          glAward(41977501, { name: "thumbsdown", created_at: "2026-02-05T23:17:54.303Z" }),
          glAward(41977502, { name: "smile", created_at: "2026-02-05T23:17:55.090Z" }),
          glAward(41977503, { name: "tada", created_at: "2026-02-05T23:17:55.995Z" }),
          glAward(41977504, { name: "eyes", created_at: "2026-02-05T23:17:57.340Z" }),
          glAward(41977505, { name: "fire", created_at: "2026-02-05T23:17:58.020Z" }),
        ],
        headers: glHeaders({ nextPage: "2", total: "8" }),
      });

      const result = await gl.issues.listReactions(
        { owner: "gitlab-org", repo: "gitlab", number: 1 },
        { perPage: 6 },
      );

      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/issues/1/award_emoji",
        query: { page: 1, per_page: 6 },
      });
      expect(result.items.map((reaction) => reaction.content)).toEqual([
        "+1",
        "-1",
        "laugh",
        "hooray",
        "eyes",
        "fire",
      ]);
      expect(result.items[0]).toEqual({
        content: "+1",
        user: { login: "secresearch2026x" },
        createdAt: "2026-02-05T18:02:26.874Z",
      });
      expect(result).toMatchObject({
        totalCount: 8,
        nextCursor: cursorFor("issues.listReactions", {
          page: 2,
          subject: ["gitlab-org", "gitlab", 1],
          filters: {
            perPage: 6,
          },
        }),
      });
    });

    it("reads a merge request's award emoji, not an issue's", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({ data: [], headers: glHeaders({ nextPage: "" }) });

      const result = await gl.pullRequests.listReactions(
        { owner: "gitlab-org", repo: "gitlab", number: 8 },
        {
          cursor: cursorFor("pullRequests.listReactions", {
            page: 2,
            subject: ["gitlab-org", "gitlab", 8],
            filters: {},
          }),
        },
      );

      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/merge_requests/8/award_emoji",
        query: { page: 2, per_page: 30 },
      });
      expect(result).toMatchObject({ items: [] });
    });

    it("reads a note's award emoji under its merge request", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [glAward(1, { name: "heart", created_at: "2026-02-05T23:17:55.995Z" })],
        headers: glHeaders(),
      });

      await gl.pullRequests.listReactions(
        { owner: "gitlab-org", repo: "gitlab", number: 8 },
        { commentId: "2201" },
      );

      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/merge_requests/8/notes/2201/award_emoji",
        query: { page: 1, per_page: 30 },
      });
    });

    it("keeps a name that only looks like an object key", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockResolvedValueOnce({
        data: [glAward(1, { name: "constructor", created_at: "2026-02-05T23:17:55.995Z" })],
        headers: glHeaders(),
      });

      const result = await gl.issues.listReactions({
        owner: "gitlab-org",
        repo: "gitlab",
        number: 1,
      });

      expect(result.items[0]?.content).toBe("constructor");
    });

    it("maps a missing note to NotFoundError", async () => {
      mockProjectResolve(278964);
      mocks.rawFetch.mockRejectedValueOnce(makeFetchError(404));

      await expect(
        gl.issues.listReactions(
          { owner: "gitlab-org", repo: "gitlab", number: 1 },
          { commentId: "9" },
        ),
      ).rejects.toThrow(NotFoundError);
    });
  });

  // --- Users ---

  describe("users.get", () => {
    it("reads the full profile through forges", async () => {
      forge.users.get.mockResolvedValueOnce({ raw: glUser });

      const user = await gl.users.get("johndoe");

      expect(forge.users.get).toHaveBeenCalledWith("johndoe");
      expect(user).toMatchObject({
        id: "1234",
        login: "johndoe",
        name: "John Doe",
        email: "john@example.com",
        bio: "Backend developer",
        company: "Acme",
        location: "Berlin",
        website: "https://johndoe.dev",
        followers: 5,
        following: 3,
        createdAt: "2012-05-23T08:00:58Z",
        url: "https://gitlab.com/johndoe",
      });
    });

    it("falls back to public_email when email is hidden as an empty string", async () => {
      forge.users.get.mockResolvedValueOnce({
        raw: { ...glUser, email: "", public_email: "jane@example.com" },
      });

      const user = await gl.users.get("johndoe");

      expect(user.email).toBe("jane@example.com");
    });

    it("throws NotFoundError with 404 status when user not found", async () => {
      forge.users.get.mockRejectedValueOnce(makeFetchError(404));

      const error = await gl.users.get("ghost").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as NotFoundError).status).toBe(404);
      expect((error as NotFoundError).platform).toBe("gitlab");
    });
  });

  describe("users.authenticated", () => {
    it("fetches /user endpoint", async () => {
      forge.users.me.mockResolvedValueOnce({ raw: glUser });

      const user = await gl.users.authenticated();

      expect(forge.users.me).toHaveBeenCalledOnce();
      expect(user.login).toBe("johndoe");
    });

    it("reads the current authenticated identity on every call", async () => {
      const switched = { ...glUser, id: 5678, username: "janedoe" };
      mocks.cachedFetch.mockResolvedValue(glUser);
      forge.users.me
        .mockResolvedValueOnce({ raw: glUser })
        .mockResolvedValueOnce({ raw: switched });

      await gl.users.authenticated();
      const user = await gl.users.authenticated();

      expect(user.login).toBe("janedoe");
      expect(forge.users.me).toHaveBeenCalledTimes(2);
      expect(mocks.cachedFetch).not.toHaveBeenCalled();
    });
  });

  // --- Field Mapping Verification ---

  describe("field mapping (GitLab → unified)", () => {
    it("maps path_with_namespace → fullName", async () => {
      forge.repos.get.mockResolvedValueOnce({
        raw: {
          ...glProject,
          path_with_namespace: "org/repo",
        },
      });
      const repo = await gl.repos.get({ owner: "org", repo: "repo" });
      expect(repo.fullName).toBe("org/repo");
    });

    it("maps visibility → private boolean", async () => {
      forge.repos.get.mockResolvedValueOnce({
        raw: {
          ...glProject,
          visibility: "private",
        },
      });
      const priv = await gl.repos.get({ owner: "o", repo: "r" });
      expect(priv.private).toBe(true);

      forge.repos.get.mockResolvedValueOnce({
        raw: {
          ...glProject,
          visibility: "public",
        },
      });
      const pub = await gl.repos.get({ owner: "o", repo: "r" });
      expect(pub.private).toBe(false);
    });

    it("maps web_url → url", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: glProject });
      const repo = await gl.repos.get({ owner: "o", repo: "r" });
      expect(repo.url).toBe("https://gitlab.com/gitlab-org/gitlab-foss");
    });

    it("maps http_url_to_repo → cloneUrl", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: glProject });
      const repo = await gl.repos.get({ owner: "o", repo: "r" });
      expect(repo.cloneUrl).toBe("https://gitlab.com/gitlab-org/gitlab-foss.git");
    });

    it('maps null default_branch → "main"', async () => {
      forge.repos.get.mockResolvedValueOnce({
        raw: {
          ...glProject,
          default_branch: null,
        },
      });
      const repo = await gl.repos.get({ owner: "o", repo: "r" });
      expect(repo.defaultBranch).toBe("main");
    });

    it("maps iid → number", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({ ...glIssue, iid: 77 });
      const issue = await gl.issues.get({ owner: "o", repo: "r", number: 77 });
      expect(issue.number).toBe(77);
    });

    it("maps description → body", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        ...glIssue,
        description: "Detailed description",
      });
      const issue = await gl.issues.get({ owner: "o", repo: "r", number: 1 });
      expect(issue.body).toBe("Detailed description");
    });

    it("maps null description → empty string", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        ...glIssue,
        description: null,
      });
      const issue = await gl.issues.get({ owner: "o", repo: "r", number: 1 });
      expect(issue.body).toBe("");
    });

    it("maps author.username → author.login", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        ...glIssue,
        author: { username: "gitlab-user" },
      });
      const issue = await gl.issues.get({ owner: "o", repo: "r", number: 1 });
      expect(issue.author.login).toBe("gitlab-user");
    });

    it("maps source_branch → sourceBranch, target_branch → targetBranch", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        ...glMergeRequest,
        source_branch: "feat/x",
        target_branch: "develop",
      });
      const pr = await gl.pullRequests.get({ owner: "o", repo: "r", number: 1 });
      expect(pr.sourceBranch).toBe("feat/x");
      expect(pr.targetBranch).toBe("develop");
    });

    it("maps merged_at → merged boolean", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        ...glMergeRequest,
        merged_at: null,
      });
      const notMerged = await gl.pullRequests.get({ owner: "o", repo: "r", number: 1 });
      expect(notMerged.merged).toBe(false);

      // Project ID for 'o/r' is cached from first call — no extra resolve needed
      mocks.client.mockResolvedValueOnce({
        ...glMergeRequest,
        merged_at: "2024-01-01T00:00:00Z",
      });
      const merged = await gl.pullRequests.get({ owner: "o", repo: "r", number: 2 });
      expect(merged.merged).toBe(true);
    });

    it("maps GitLab states to unified states", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({ ...glIssue, state: "opened" });
      const opened = await gl.issues.get({ owner: "o", repo: "r", number: 1 });
      expect(opened.state).toBe("open");

      // Project ID for 'o/r' is cached from first call — no extra resolve needed
      mocks.client.mockResolvedValueOnce({ ...glIssue, state: "closed" });
      const closed = await gl.issues.get({ owner: "o", repo: "r", number: 2 });
      expect(closed.state).toBe("closed");
    });

    it("maps merged MR state to closed", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({ ...glMergedMR, state: "merged" });
      const merged = await gl.pullRequests.get({ owner: "o", repo: "r", number: 1 });
      expect(merged.state).toBe("closed");
    });

    it("maps username → login and is_admin → isAdmin for users", async () => {
      forge.users.me.mockResolvedValueOnce({
        raw: {
          ...glUser,
          username: "gitlab-admin",
          is_admin: true,
        },
      });
      const user = await gl.users.authenticated();
      expect(user.login).toBe("gitlab-admin");
      expect(user.isAdmin).toBe(true);
    });

    it("defaults null avatar_url to empty string", async () => {
      forge.users.me.mockResolvedValueOnce({
        raw: {
          ...glUser,
          avatar_url: null,
        },
      });
      const user = await gl.users.authenticated();
      expect(user.avatarUrl).toBe("");
    });

    it("converts numeric id to string", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: glProject });
      const repo = await gl.repos.get({ owner: "o", repo: "r" });
      expect(repo.id).toBe("278964");
    });
  });

  // --- Pagination ---

  describe("pagination", () => {
    it("hands the next page URL back as a cursor with the total", async () => {
      forge.repos.byOwner.mockReturnValueOnce(
        listing({
          items: raws(glProject),
          total: 50,
          cursor: { nextUrl: "https://gitlab.com/api/v4/groups/gitlab-org/projects?page=2" },
        }),
      );

      const result = await gl.repos.list("gitlab-org");

      expect(result.nextCursor).toEqual(expect.any(String));
      expect(result.totalCount).toBe(50);
    });

    it("ends the listing on a page without a cursor", async () => {
      forge.repos.byOwner.mockReturnValueOnce(listing({ items: [] }));

      const result = await gl.repos.list("gitlab-org");

      expect(result.nextCursor).toBeUndefined();
      expect(result.totalCount).toBeUndefined();
    });
  });

  // --- Error Handling ---

  describe("error handling", () => {
    it("throws NotFoundError on 404", async () => {
      forge.repos.get.mockRejectedValueOnce(makeFetchError(404));
      await expect(gl.repos.get({ owner: "x", repo: "nonexistent" })).rejects.toThrow(
        NotFoundError,
      );
    });

    it("throws AuthenticationError on 401", async () => {
      forge.users.me.mockRejectedValueOnce(makeFetchError(401));
      await expect(gl.users.authenticated()).rejects.toThrow(AuthenticationError);
    });

    it("throws RateLimitError on 429", async () => {
      forge.repos.byOwner.mockReturnValueOnce(failing(makeFetchError(429)));
      await expect(gl.repos.list("x")).rejects.toThrow(RateLimitError);
    });

    it("sets platform to gitlab on errors", async () => {
      forge.repos.get.mockRejectedValueOnce(makeFetchError(500));

      const error = await gl.repos.get({ owner: "x", repo: "y" }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ForgesError);
      expect((error as ForgesError).platform).toBe("gitlab");
    });
  });

  // --- Project ID Caching ---

  describe("project ID resolution", () => {
    it("caches project ID across calls to avoid redundant lookups", async () => {
      // First call: resolveProjectId + getIssue
      mockProjectResolve(278964);
      mocks.client.mockResolvedValueOnce(glIssue);
      await gl.issues.get({ owner: "gitlab-org", repo: "gitlab-foss", number: 15 });

      // Second call: uses cached project ID, only getIssue
      mocks.client.mockResolvedValueOnce(glIssue);
      await gl.issues.get({ owner: "gitlab-org", repo: "gitlab-foss", number: 16 });

      // resolveProjectId called only once: 1 (resolve) + 1 (get#15) + 1 (get#16) = 3
      expect(mocks.client).toHaveBeenCalledTimes(3);
    });

    it("getRepo also populates project ID cache", async () => {
      forge.repos.get.mockResolvedValueOnce({ raw: glProject });
      await gl.repos.get({ owner: "gitlab-org", repo: "gitlab-foss" });

      mocks.client.mockResolvedValueOnce(glIssue);
      await gl.issues.get({ owner: "gitlab-org", repo: "gitlab-foss", number: 15 });

      // The issue read goes straight to the cached project id.
      expect(mocks.client).toHaveBeenCalledTimes(1);
      expect(mocks.client).toHaveBeenCalledWith("/projects/278964/issues/15");
    });

    it("evicts least recently used project IDs when cache is full", async () => {
      const smallCacheProvider = new GitLabProvider({
        baseURL: "https://gitlab.com/api/v4",
        token: "glpat-test",
        gitlab: {
          projectIdCacheMax: 1,
        },
      });

      mockProjectResolve(101);
      mocks.client.mockResolvedValueOnce(glIssue);
      await smallCacheProvider.issues.get({ owner: "group", repo: "repo-one", number: 1 });

      mockProjectResolve(202);
      mocks.client.mockResolvedValueOnce(glIssue);
      await smallCacheProvider.issues.get({ owner: "group", repo: "repo-two", number: 1 });

      mockProjectResolve(101);
      mocks.client.mockResolvedValueOnce(glIssue);
      await smallCacheProvider.issues.get({ owner: "group", repo: "repo-one", number: 2 });

      expect(mocks.client).toHaveBeenCalledTimes(6);
    });

    it("expires cached project IDs after TTL", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2024-01-01T00:00:00.000Z"));
        const shortTtlProvider = new GitLabProvider({
          baseURL: "https://gitlab.com/api/v4",
          token: "glpat-test",
          gitlab: {
            projectIdCacheTtl: 1000,
          },
        });

        mockProjectResolve(303);
        mocks.client.mockResolvedValueOnce(glIssue);
        await shortTtlProvider.issues.get({ owner: "group", repo: "repo-ttl", number: 1 });

        vi.advanceTimersByTime(500);
        mocks.client.mockResolvedValueOnce(glIssue);
        await shortTtlProvider.issues.get({ owner: "group", repo: "repo-ttl", number: 2 });

        vi.advanceTimersByTime(1001);
        mockProjectResolve(303);
        mocks.client.mockResolvedValueOnce(glIssue);
        await shortTtlProvider.issues.get({ owner: "group", repo: "repo-ttl", number: 3 });

        expect(mocks.client).toHaveBeenCalledTimes(5);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps most recently used project IDs when cache is full", async () => {
      const smallCacheProvider = new GitLabProvider({
        baseURL: "https://gitlab.com/api/v4",
        token: "glpat-test",
        gitlab: {
          projectIdCacheMax: 2,
        },
      });

      mockProjectResolve(1);
      mocks.client.mockResolvedValueOnce(glIssue);
      await smallCacheProvider.issues.get({ owner: "g", repo: "repo-a", number: 1 });

      mockProjectResolve(2);
      mocks.client.mockResolvedValueOnce(glIssue);
      await smallCacheProvider.issues.get({ owner: "g", repo: "repo-b", number: 1 });

      mocks.client.mockResolvedValueOnce(glIssue);
      await smallCacheProvider.issues.get({ owner: "g", repo: "repo-a", number: 2 });

      mockProjectResolve(3);
      mocks.client.mockResolvedValueOnce(glIssue);
      await smallCacheProvider.issues.get({ owner: "g", repo: "repo-c", number: 1 });

      mockProjectResolve(2);
      mocks.client.mockResolvedValueOnce(glIssue);
      await smallCacheProvider.issues.get({ owner: "g", repo: "repo-b", number: 2 });

      expect(mocks.client).toHaveBeenCalledTimes(9);
    });

    it("prunes expired entries before evicting valid ones", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2024-01-01T00:00:00.000Z"));
        const shortTtlProvider = new GitLabProvider({
          baseURL: "https://gitlab.com/api/v4",
          token: "glpat-test",
          gitlab: {
            projectIdCacheMax: 2,
            projectIdCacheTtl: 1000,
          },
        });

        mockProjectResolve(1);
        mocks.client.mockResolvedValueOnce(glIssue);
        await shortTtlProvider.issues.get({ owner: "g", repo: "repo-a", number: 1 });

        vi.advanceTimersByTime(900);

        mockProjectResolve(2);
        mocks.client.mockResolvedValueOnce(glIssue);
        await shortTtlProvider.issues.get({ owner: "g", repo: "repo-b", number: 1 });

        vi.advanceTimersByTime(200);

        mockProjectResolve(3);
        mocks.client.mockResolvedValueOnce(glIssue);
        await shortTtlProvider.issues.get({ owner: "g", repo: "repo-c", number: 1 });

        mocks.client.mockResolvedValueOnce(glIssue);
        await shortTtlProvider.issues.get({ owner: "g", repo: "repo-b", number: 2 });

        mockProjectResolve(1);
        mocks.client.mockResolvedValueOnce(glIssue);
        await shortTtlProvider.issues.get({ owner: "g", repo: "repo-a", number: 2 });

        expect(mocks.client).toHaveBeenCalledTimes(9);
      } finally {
        vi.useRealTimers();
      }
    });

    it("falls back to default cache settings for invalid config values", async () => {
      const providerWithInvalidConfig = new GitLabProvider({
        baseURL: "https://gitlab.com/api/v4",
        token: "glpat-test",
        gitlab: {
          projectIdCacheMax: 0,
          projectIdCacheTtl: Number.NaN,
        },
      });

      mockProjectResolve(111);
      mocks.client.mockResolvedValueOnce(glIssue);
      await providerWithInvalidConfig.issues.get({ owner: "g", repo: "repo-one", number: 1 });

      mockProjectResolve(222);
      mocks.client.mockResolvedValueOnce(glIssue);
      await providerWithInvalidConfig.issues.get({ owner: "g", repo: "repo-two", number: 1 });

      mocks.client.mockResolvedValueOnce(glIssue);
      await providerWithInvalidConfig.issues.get({ owner: "g", repo: "repo-one", number: 2 });

      expect(mocks.client).toHaveBeenCalledTimes(5);
    });
  });

  describe("comment edits", () => {
    const mr = { owner: "gitlab-org", repo: "gitlab-foss", number: 33 };
    const discussionUrl = `/projects/278964/merge_requests/33/discussions/${glDiscussion.id}`;

    /** Answers by route, so a cached project id cannot shift the queue. */
    function route(responses: Record<string, unknown>) {
      mocks.client.mockImplementation(async (request: unknown, options?: { method?: string }) => {
        /* The discussion read goes through the GET cache, which hands the client { url }. */
        const url = typeof request === "string" ? request : (request as { url: string }).url;
        const key = options?.method === undefined ? url : `${options.method} ${url}`;
        if (key in responses) return responses[key];
        if (url.startsWith("/projects/gitlab-org")) return { id: 278964 };
        throw new Error(`unexpected request ${key}`);
      });
    }

    it("rewrites an issue note through forges once the issue owns it", async () => {
      route({ "/projects/278964/issues/7/notes/2201": glNote });
      forge.threads.updateComment.mockResolvedValueOnce({ raw: { ...glNote, body: "Fixed" } });

      const comment = await gl.issues.updateComment(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 7 },
        { commentId: "2201", body: "Fixed" },
      );

      expect(forge.threads.updateComment).toHaveBeenCalledWith(
        {
          forge: "gitlab",
          instance: "gitlab.com",
          thread: {
            forge: "gitlab",
            instance: "gitlab.com",
            repo: repoRef(forge, { owner: "gitlab-org", name: "gitlab-foss" }),
            kind: "issue",
            number: "7",
          },
          id: "2201",
        },
        "Fixed",
      );
      expect(comment).toMatchObject({ id: "2201", body: "Fixed" });
    });

    it("sends a review discussion reply to the thread tools", async () => {
      route({
        "/projects/278964/merge_requests/33/notes/1129": {
          ...glNote,
          id: 1129,
          type: "DiscussionNote",
          resolvable: true,
        },
      });

      await expect(
        gl.pullRequests.updateComment(mr, { commentId: "1129", body: "Edited" }),
      ).rejects.toMatchObject({
        status: 400,
        message: "Comment 1129 sits in a review thread: edit or delete it through threads",
      });
      expect(forge.threads.updateComment).not.toHaveBeenCalled();
    });

    it("keeps diff notes away from the conversation edit", async () => {
      route({ "/projects/278964/merge_requests/33/notes/2203": glDiffNote });

      await expect(gl.pullRequests.deleteComment(mr, { commentId: "2203" })).rejects.toThrow(
        NotFoundError,
      );
      expect(forge.threads.deleteComment).not.toHaveBeenCalled();
    });

    it("rewrites a thread note on its discussion route and drops the cached discussion", async () => {
      const edited = { ...glDiscussion.notes[0], body: "Extracted, thanks" };
      route({ [discussionUrl]: glDiscussion, [`PUT ${discussionUrl}/notes/1126`]: edited });

      const comment = await gl.threads.updateComment(mr, {
        threadId: glDiscussion.id,
        commentId: "1126",
        body: "Extracted, thanks",
      });

      expect(mocks.client).toHaveBeenLastCalledWith(`${discussionUrl}/notes/1126`, {
        method: "PUT",
        body: { body: "Extracted, thanks" },
      });
      expect(mocks.invalidateCache).toHaveBeenCalledWith(mocks.client, { url: discussionUrl });
      expect(comment).toEqual({
        id: "1126",
        body: "Extracted, thanks",
        author: { login: "reviewer" },
        url: "",
        createdAt: "2024-03-12T09:00:00Z",
      });
    });

    it("deletes a thread note on its discussion route", async () => {
      route({ [discussionUrl]: glDiscussion, [`DELETE ${discussionUrl}/notes/1126`]: "" });

      await gl.threads.deleteComment(mr, { threadId: glDiscussion.id, commentId: "1126" });

      expect(mocks.client).toHaveBeenLastCalledWith(`${discussionUrl}/notes/1126`, {
        method: "DELETE",
      });
      expect(mocks.invalidateCache).toHaveBeenCalledWith(mocks.client, { url: discussionUrl });
    });

    it("deletes nothing when the note sits in another discussion", async () => {
      route({ [discussionUrl]: glDiscussion });

      await expect(
        gl.threads.deleteComment(mr, { threadId: glDiscussion.id, commentId: "2201" }),
      ).rejects.toMatchObject({ status: 404, message: "Comment not found: 2201" });
      expect(mocks.client).not.toHaveBeenCalledWith(expect.any(String), { method: "DELETE" });
    });
  });

  describe("threads", () => {
    it("lists only resolvable merge-request discussions", async () => {
      mockProjectResolve();
      mocks.rawFetch.mockResolvedValueOnce({
        data: [glDiscussion, glIndividualNote],
        headers: glHeaders(),
      });

      const result = await gl.threads.list({
        owner: "gitlab-org",
        repo: "gitlab-foss",
        number: 33,
      });

      expect(mocks.rawFetch).toHaveBeenCalledWith(mocks.client, {
        url: "/projects/278964/merge_requests/33/discussions",
        query: { page: 1, per_page: 50 },
      });
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        id: glDiscussion.id,
        isResolved: false,
        path: "src/auth.ts",
        line: 42,
        startLine: 40,
      });
      expect(result.items[0]?.comments).toHaveLength(2);
      expect(result.nextCursor).toBeUndefined();
    });

    it("walks discussion pages until a filtered page is filled", async () => {
      mockProjectResolve();
      mocks.rawFetch
        .mockResolvedValueOnce({
          data: [glIndividualNote],
          headers: glHeaders({ nextPage: "2" }),
        })
        .mockResolvedValueOnce({
          data: [glDiscussion],
          headers: glHeaders(),
        });

      const result = await gl.threads.list(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        {
          state: "unresolved",
          perPage: 1,
        },
      );

      expect(mocks.rawFetch).toHaveBeenCalledTimes(2);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]?.id).toBe(glDiscussion.id);
    });

    it("stops when a discussion page is empty even if a next page is advertised", async () => {
      mockProjectResolve();
      let calls = 0;
      mocks.rawFetch.mockImplementation(async () => {
        calls += 1;
        if (calls > 3) {
          throw new Error(`pagination looped ${calls} times`);
        }
        return {
          data: [],
          headers: glHeaders({ nextPage: "2" }),
        };
      });

      const result = await gl.threads.list({
        owner: "gitlab-org",
        repo: "gitlab-foss",
        number: 33,
      });

      expect(calls).toBe(1);
      expect(result.items).toEqual([]);
      expect(result.nextCursor).toBeUndefined();
    });

    it("does not advertise a next page when no later discussion matches", async () => {
      mockProjectResolve();
      const resolvedDiscussion = {
        ...glDiscussion,
        id: "resolved-1",
        notes: glDiscussion.notes.map((note) => ({ ...note, resolved: true })),
      };
      mocks.rawFetch
        .mockResolvedValueOnce({
          data: [glDiscussion, resolvedDiscussion],
          headers: glHeaders({ nextPage: "2" }),
        })
        .mockResolvedValueOnce({
          data: [{ ...resolvedDiscussion, id: "resolved-2" }],
          headers: glHeaders(),
        });

      const result = await gl.threads.list(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        {
          state: "unresolved",
          perPage: 1,
        },
      );

      expect(mocks.rawFetch).toHaveBeenCalledTimes(2);
      expect(result.items.map((thread) => thread.id)).toEqual([glDiscussion.id]);
      expect(result.nextCursor).toBeUndefined();
      expect(result.nextCursor).toBeUndefined();
    });

    it("keeps a completed reply successful when cache eviction fails", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        id: 2001,
        body: "Done.",
        author: { username: "dev" },
        created_at: "2024-03-12T12:00:00Z",
        system: false,
      });
      mocks.invalidateCache.mockRejectedValueOnce(new Error("storage backend down"));

      const comment = await gl.threads.reply(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        { threadId: glDiscussion.id, body: "Done." },
      );

      expect(comment.id).toBe("2001");
    });

    it("gets one discussion by id through the GET cache", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce(glDiscussion);

      const thread = await gl.threads.get(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        { threadId: glDiscussion.id },
      );

      expect(mocks.cachedFetch).toHaveBeenCalledWith(mocks.client, {
        url: `/projects/278964/merge_requests/33/discussions/${glDiscussion.id}`,
      });
      expect(thread.comments[0]?.body).toBe("Please extract this helper");
    });

    it("replies by posting a discussion note", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        id: 2001,
        body: "Done.",
        author: { username: "dev" },
        created_at: "2024-03-12T12:00:00Z",
        system: false,
      });

      const comment = await gl.threads.reply(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        { threadId: glDiscussion.id, body: "Done." },
      );

      expect(mocks.client).toHaveBeenLastCalledWith(
        `/projects/278964/merge_requests/33/discussions/${glDiscussion.id}/notes`,
        { method: "POST", body: { body: "Done." } },
      );
      expect(mocks.invalidateCache).toHaveBeenCalledWith(mocks.client, {
        url: `/projects/278964/merge_requests/33/discussions/${glDiscussion.id}`,
      });
      expect(comment.id).toBe("2001");
    });

    it("resolves and unresolves a discussion", async () => {
      mockProjectResolve();
      mocks.client.mockResolvedValueOnce({
        ...glDiscussion,
        notes: glDiscussion.notes.map((note) => ({ ...note, resolved: true })),
      });
      mocks.client.mockResolvedValueOnce(glDiscussion);

      const resolved = await gl.threads.resolve(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        { threadId: glDiscussion.id },
      );
      const unresolved = await gl.threads.unresolve(
        { owner: "gitlab-org", repo: "gitlab-foss", number: 33 },
        { threadId: glDiscussion.id },
      );

      expect(mocks.client).toHaveBeenCalledWith(
        `/projects/278964/merge_requests/33/discussions/${glDiscussion.id}`,
        { method: "PUT", body: { resolved: true } },
      );
      expect(mocks.client).toHaveBeenCalledWith(
        `/projects/278964/merge_requests/33/discussions/${glDiscussion.id}`,
        { method: "PUT", body: { resolved: false } },
      );
      expect(mocks.invalidateCache).toHaveBeenCalledTimes(2);
      expect(resolved.isResolved).toBe(true);
      expect(unresolved.isResolved).toBe(false);
    });
  });
});
