/**
 * UGP - Unified Git Provider
 * Main entry point with factory function and public API exports
 */

import type { Provider } from "./provider.ts";
import type { ProviderConfig } from "./types.ts";
import { resolveCloudflareCredential, resolveToken } from "./auth.ts";
import type { Platform } from "./auth.ts";
import { AuthenticationError, ForgesError } from "./errors.ts";
import { assertProviderConfig } from "./provider-config.ts";
import { lazy, oneAtATime } from "../extensions/shared/lazy.ts";

// --- Type exports ---
export type * from "./types.ts";

export { Provider } from "./provider.ts";
export type { ProviderRawTypes } from "./provider.ts";

// --- Auth exports ---
export { resolveToken } from "./auth.ts";
export type { Platform, AuthResult } from "./auth.ts";

// --- Error exports ---
export {
  ForgesError,
  NotFoundError,
  AuthenticationError,
  PermissionError,
  RateLimitError,
  normalizeError,
  type FixedStatusErrorOptions,
  type ForgesErrorOptions,
} from "./errors.ts";

// --- Utility exports ---
export {
  parseLinkHeader,
  paginate,
  fetchAllPages,
  type LinkHeaderEntry,
  type PaginationOptions,
  type PaginationRequest,
} from "./pagination.ts";

export {
  createForgeClient,
  rawFetch,
  FetchError,
  type ForgeClientOptions,
  type HttpClient,
  type RawFetchResult,
  type RawRequest,
  type RequestOptions,
  type ResponseData,
  type ResponseType,
} from "./http.ts";

export {
  createCache,
  configureStorage,
  cachedFetch,
  clearCache,
  invalidateCache,
  type CacheOptions,
  type CachedFetchOptions,
  type CachedRequest,
} from "./cache.ts";

type ProviderConstructor = new (config: ProviderConfig) => Provider;

/** Every platform createProvider builds: the forges and Cloudflare Artifacts. */
export type ProviderPlatform = Platform | "artifacts";

/**
 * Built-in providers, keyed by platform.
 *
 * Each loader imports one provider module on demand, so a process that talks to
 * GitHub never parses the GitLab or Gitea implementation. The specifiers stay
 * literal for the bundler to split them into their own chunks. Concurrent first
 * calls share one import, and imports of different providers wait their turn,
 * since the uncached jiti Pi loads extensions with hands an overlapping one an
 * empty namespace.
 */
const queued = /* @__PURE__ */ oneAtATime();

const providers: Record<ProviderPlatform, () => Promise<ProviderConstructor>> = {
  github: /* @__PURE__ */ lazy(
    /* @__PURE__ */ queued(() => import("./providers/github.ts").then((m) => m.GitHubProvider)),
  ),
  gitlab: /* @__PURE__ */ lazy(
    /* @__PURE__ */ queued(() => import("./providers/gitlab.ts").then((m) => m.GitLabProvider)),
  ),
  gitea: /* @__PURE__ */ lazy(
    /* @__PURE__ */ queued(() => import("./providers/gitea.ts").then((m) => m.GiteaProvider)),
  ),
  bitbucket: /* @__PURE__ */ lazy(
    /* @__PURE__ */ queued(() =>
      import("./providers/bitbucket.ts").then((m) => m.BitbucketProvider),
    ),
  ),
  gitee: /* @__PURE__ */ lazy(
    /* @__PURE__ */ queued(() => import("./providers/gitee.ts").then((m) => m.GiteeProvider)),
  ),
  "azure-devops": /* @__PURE__ */ lazy(
    /* @__PURE__ */ queued(() =>
      import("./providers/azure-devops.ts").then((m) => m.AzureDevOpsProvider),
    ),
  ),
  gitcafe: /* @__PURE__ */ lazy(
    /* @__PURE__ */ queued(() => import("./providers/gitcafe.ts").then((m) => m.GitCafeProvider)),
  ),
  pushin: /* @__PURE__ */ lazy(
    /* @__PURE__ */ queued(() => import("./providers/pushin.ts").then((m) => m.PushinProvider)),
  ),
  sourcehut: /* @__PURE__ */ lazy(
    /* @__PURE__ */ queued(() =>
      import("./providers/sourcehut.ts").then((m) => m.SourcehutProvider),
    ),
  ),
  "cursor-origin": /* @__PURE__ */ lazy(
    /* @__PURE__ */ queued(() =>
      import("./providers/cursor-origin.ts").then((m) => m.CursorOriginProvider),
    ),
  ),
  tangled: /* @__PURE__ */ lazy(
    /* @__PURE__ */ queued(() => import("./providers/tangled.ts").then((m) => m.TangledProvider)),
  ),
  artifacts: /* @__PURE__ */ lazy(
    /* @__PURE__ */ queued(() =>
      import("./providers/artifacts.ts").then((m) => m.ArtifactsProvider),
    ),
  ),
};

/**
 * Create a provider instance.
 * If no token is provided, attempts to auto-detect from:
 *   1. Environment variables (GITHUB_TOKEN, GITLAB_TOKEN, etc.)
 *   2. CLI tools (gh, glab)
 *   3. CLI config files (~/.config/gh/hosts.yml, etc.)
 *
 * `artifacts` takes a Cloudflare token and account instead: from the config,
 * then `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, then the cf CLI session.
 *
 * A token function runs on demand, not at construction.
 */
export async function createProvider(
  platform: ProviderPlatform,
  config?: ProviderConfig,
): Promise<Provider> {
  if (!Object.hasOwn(providers, platform)) {
    throw new ForgesError(
      `Unsupported platform: ${platform}. Supported: ${Object.keys(providers).join(", ")}`,
      { platform },
    );
  }
  assertProviderConfig(config, platform);

  if (typeof config?.token === "function") {
    const ProviderClass = await providers[platform]();
    if (platform === "azure-devops" && config.baseURL === undefined) {
      const baseURL = resolveToken(platform, { token: "" })?.organization;
      return new ProviderClass({ ...config, baseURL });
    }
    return new ProviderClass(config);
  }

  if (platform === "artifacts") {
    const { accountId } = await resolveCloudflareCredential({
      token: config?.token,
      accountId: config?.accountId,
    });
    const ArtifactsProvider = await providers.artifacts();
    return new ArtifactsProvider({ ...config, accountId });
  }

  const resolved = resolveToken(platform, {
    token: config?.token,
    baseURL: config?.baseURL,
    username: config?.username,
  });

  if (!resolved) {
    const login = cliHint(platform);
    const pass = platform === "tangled" ? "{ username: '...', token: '...' }" : "{ token: '...' }";
    throw new AuthenticationError(
      `No auth token found for ${platform}. Set ${envHint(platform)}` +
        (login === undefined ? `, or pass ${pass}.` : `, pass ${pass}, or log in with ${login}.`),
      { platform },
    );
  }

  const ProviderClass = await providers[platform]();
  return new ProviderClass({
    ...config,
    token: resolved.token,
    ...(resolved.username === undefined ? {} : { username: resolved.username }),
    ...(config?.baseURL === undefined && resolved.organization !== undefined
      ? { baseURL: resolved.organization }
      : {}),
  });
}

function envHint(platform: string): string {
  switch (platform) {
    case "github":
      return "GITHUB_TOKEN";
    case "gitlab":
      return "GITLAB_TOKEN";
    case "gitea":
      return "GITEA_TOKEN";
    case "bitbucket":
      return "BITBUCKET_TOKEN, or BITBUCKET_API_TOKEN with BITBUCKET_EMAIL";
    case "gitee":
      return "GITEE_TOKEN";
    case "azure-devops":
      return "AZURE_DEVOPS_EXT_PAT";
    case "gitcafe":
      return "CAFE_TOKEN";
    case "pushin":
      return "PUSHIN_TOKEN";
    case "sourcehut":
      return "SRHT_TOKEN";
    case "cursor-origin":
      return "CURSOR_AUTH_TOKEN";
    case "tangled":
      return "TANGLED_HANDLE with TANGLED_PASSWORD, an app password";
    default:
      return `${platform.toUpperCase()}_TOKEN`;
  }
}

/** The login a CLI keeps for the platform; Bitbucket and Gitee have none. */
function cliHint(platform: string): string | undefined {
  switch (platform) {
    case "github":
      return "`gh auth login`";
    case "gitlab":
      return "`glab auth login`";
    case "gitea":
      return "`tea login add`";
    case "azure-devops":
      return "`az devops login`";
    case "gitcafe":
      return "`cafe auth login`";
    case "pushin":
      return "`pun login`";
    case "sourcehut":
      return "`hut init`";
    case "cursor-origin":
      return "`origin auth login`";
    case "bitbucket":
    case "gitee":
    case "tangled":
      return undefined;
    default:
      return "the platform CLI";
  }
}

export default createProvider;
