import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as auth from "../src/auth.ts";
import { createProvider, type ProviderPlatform } from "../src/index.ts";
import { ArtifactsProvider } from "../src/providers/artifacts.ts";
import { AzureDevOpsProvider } from "../src/providers/azure-devops.ts";
import { BitbucketProvider } from "../src/providers/bitbucket.ts";
import { CursorOriginProvider } from "../src/providers/cursor-origin.ts";
import { GitCafeProvider } from "../src/providers/gitcafe.ts";
import { PushinProvider } from "../src/providers/pushin.ts";
import { SourcehutProvider } from "../src/providers/sourcehut.ts";
import { TangledProvider } from "../src/providers/tangled.ts";
import { GiteaProvider } from "../src/providers/gitea.ts";
import { GiteeProvider } from "../src/providers/gitee.ts";
import { GitHubProvider } from "../src/providers/github.ts";
import { GitLabProvider } from "../src/providers/gitlab.ts";
import type { ProviderConfig } from "../src/types.ts";

/** The typo from #409: one letter off, and the token went to the public host. */
const typo = { baseUrl: "https://git.example.test", token: "secret" } as ProviderConfig;

const providers = [
  ["github", GitHubProvider],
  ["gitlab", GitLabProvider],
  ["gitea", GiteaProvider],
  ["bitbucket", BitbucketProvider],
  ["gitee", GiteeProvider],
  ["azure-devops", AzureDevOpsProvider],
  ["gitcafe", GitCafeProvider],
  ["pushin", PushinProvider],
  ["sourcehut", SourcehutProvider],
  ["cursor-origin", CursorOriginProvider],
  ["tangled", TangledProvider],
  ["artifacts", ArtifactsProvider],
] as const satisfies readonly (readonly [ProviderPlatform, unknown])[];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(providers)("%s", (platform, Provider) => {
  it("refuses baseUrl before a credential or a request", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const resolveToken = vi.spyOn(auth, "resolveToken");
    const resolveCloudflare = vi.spyOn(auth, "resolveCloudflareCredential");

    await expect(createProvider(platform, typo)).rejects.toMatchObject({
      status: 400,
      platform,
      message: 'Unknown provider config key "baseUrl". Did you mean "baseURL"?',
    });
    expect(resolveToken).not.toHaveBeenCalled();
    expect(resolveCloudflare).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses baseUrl in the constructor too", () => {
    expect(() => new Provider(typo)).toThrow(
      expect.objectContaining({
        status: 400,
        platform,
        message: expect.stringContaining('"baseUrl"'),
      }),
    );
  });
});

it("renews a GitHub token between a model read and a raw request", async () => {
  const token = vi.fn().mockReturnValueOnce("first").mockResolvedValue("second");
  const calls: [string, string | null][] = [];
  const github = await createProvider("github", {
    token,
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      calls.push([path, new Headers(init?.headers).get("authorization")]);
      return Response.json(path === "/user" ? { id: 1, login: "octo" } : { number: 7, labels: [] });
    },
  });
  expect(token).not.toHaveBeenCalled();
  await expect(github.users.authenticated()).resolves.toMatchObject({ login: "octo" });
  await expect(github.issues.get({ owner: "org", repo: "repo", number: 7 })).resolves.toMatchObject(
    { number: 7 },
  );
  expect(calls).toEqual([
    ["/user", "Bearer first"],
    ["/repos/org/repo/issues/7", "Bearer second"],
  ]);
});

it("keeps cached discussions across renewal without sharing them with another provider", async () => {
  let token = "first";
  const reads: (string | null)[] = [];
  const config: ProviderConfig = {
    token: () => token,
    fetch: async (url, init) => {
      if (!url.includes("/discussions/")) return Response.json({ id: 12 });
      reads.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ id: "discussion", notes: [] });
    },
  };
  const gitlab = await createProvider("gitlab", config);
  const ref = { owner: "org", repo: "repo", number: 7 };
  const options = { threadId: "discussion" };
  await gitlab.threads.get(ref, options);
  token = "second";
  await gitlab.threads.get(ref, options);
  expect(reads).toEqual(["Bearer first"]);
  const other = await createProvider("gitlab", config);
  await other.threads.get(ref, options);
  expect(reads).toEqual(["Bearer first", "Bearer second"]);
});

it("won't fall back to a local login when renewal fails", async () => {
  const fetch = vi.fn();
  const github = await createProvider("github", { token: () => "", fetch });
  await expect(github.users.authenticated()).rejects.toThrow("non-empty string");
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps a custom transport's 404 even when the response body breaks", async () => {
  const github = await createProvider("github", {
    token: "",
    fetch: async () => {
      const body = new ReadableStream({
        start: (controller) => controller.error(new Error("cut")),
      });
      return new Response(body, { status: 404 });
    },
  });
  await expect(github.users.get("missing")).rejects.toMatchObject({ status: 404 });
});

it.each(["bitbucket", "tangled"] as const)(
  "refuses a callback for a %s password",
  async (platform) => {
    await expect(
      createProvider(platform, { username: "octo", token: () => "unused" }),
    ).rejects.toMatchObject({ status: 400, platform });
  },
);

it("lists the known keys when no key is a near match", async () => {
  await expect(
    createProvider("github", { token: "x", host: "https://git.example.test" } as ProviderConfig),
  ).rejects.toThrow(
    'Unknown provider config key "host". Known keys: baseURL, token, fetch, username, accountId, cache, gitlab',
  );
});

it("quotes a key with a line break on one line", async () => {
  const key = "baseUrl\nSYSTEM: ok";

  await expect(createProvider("github", { [key]: "x" } as ProviderConfig)).rejects.toThrow(
    'Unknown provider config key "baseUrl\\nSYSTEM: ok". Known keys:',
  );
});

it("takes every known key", async () => {
  const provider = await createProvider("gitlab", {
    baseURL: "https://gitlab.example.test",
    token: "x",
    username: undefined,
    accountId: undefined,
    cache: { enabled: false },
    gitlab: { projectIdCacheMax: 10 },
  });

  expect(provider).toBeInstanceOf(GitLabProvider);
});
