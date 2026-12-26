/**
 * Cloudflare Artifacts provider implementation
 * Git storage behind the Cloudflare v4 REST API, with key differences:
 * - Base path: /accounts/:account/artifacts/namespaces/:namespace, the namespace playing owner
 * - Bearer token, resolved again for every request because a cf CLI session expires
 * - JSON comes in the v4 envelope, file reads answer with raw bytes
 * - Repositories page by cursor, the commit log by offset
 * - No collaboration layer: issues, pull requests, users and threads answer 501
 */

import type { CloudflareCredential } from "@agntn/credentials/cloudflare";
import { resolveCloudflareCredential } from "../auth.ts";
import { cloudflareArtifacts } from "forges/cloudflare-artifacts";

import {
  createForgeClient,
  credentialScope,
  forgeFetch,
  providerFetch,
  type HttpClient,
} from "../http.ts";
import { version } from "../version.ts";
import { FetchError, ForgesError, NotFoundError, normalizeError } from "../errors.ts";
import { assertProviderConfig, currentToken } from "../provider-config.ts";
import {
  encodeApiResponsePathSegment,
  encodePathSegment,
  normalizeApiBaseURL,
} from "./base-url.ts";
import {
  Provider,
  type Continued,
  type ContinuedPage,
  type Positioned,
  type NumberedPage,
  type WithPage,
  type ProviderRawTypes,
} from "../provider.ts";
import {
  assertContinuationRef,
  buildRepositoryFileFromBytes,
  isCommitSha,
  unreadableEntry,
} from "../repository-contents.ts";
import { repositoryTimes } from "../repository-times.ts";
import type {
  BranchPage,
  Comment,
  Commit,
  CommitIdentity,
  CommitSummary,
  CreateIssueInput,
  CreatePullRequestInput,
  Issue,
  IssueRef,
  ListBranchesOptions,
  ListCommentOptions,
  ListCommitOptions,
  ListOptions,
  ListThreadOptions,
  Owner,
  PullRequest,
  ReplyThreadInput,
  RepoRef,
  Repository,
  RepositoryContents,
  RepositoryContentsOptions,
  RepositoryEntry,
  ProviderConfig,
  Thread,
  ThreadComment,
  User,
} from "../types.ts";

const PLATFORM = "artifacts";
const DEFAULT_BASE_URL = "https://api.cloudflare.com/client/v4";
/** The repository list takes at most 200 per request. */
const REPOSITORY_CHUNK = 200;
/** The commit log takes at most 1000 per request, one of them the row past the page. */
const LOG_LIMIT = 1000;

interface ArtifactsEnvelope<T> {
  result: T;
  result_info?: { cursor?: string };
}

interface ArtifactsRepository {
  id: string;
  name: string;
  description: string | null;
  default_branch: string;
  /** `artifacts:<namespace>/<repo>` for a fork, null for a repository made here. */
  source: string | null;
  remote: string;
  created_at?: string | null;
  updated_at?: string | null;
  last_push_at?: string | null;
}

interface ArtifactsBranches {
  head: { target: string };
  refs: { name: string; short_name: string; hash: string }[];
}

interface ArtifactsCommit {
  hash: string;
  treeHash: string;
  message: string;
  author: { name: string; email: string };
  committer: { name: string; email: string };
  parents: string[];
  /** Unix seconds. */
  authoredAt: number;
  committedAt: number;
}

interface ArtifactsTreeEntry {
  name: string;
  hash: string;
  type: "tree" | "blob" | "symlink" | "gitlink" | "exec";
}

/** A repository with the account URL its links hang off. */
interface ArtifactsRepositoryRecord {
  accountURL: string;
  namespace: string;
  repository: ArtifactsRepository;
}

interface ArtifactsRawTypes extends ProviderRawTypes {
  owner: string;
  repository: ArtifactsRepositoryRecord;
  issue: never;
  pullRequest: never;
  user: never;
  thread: never;
  comment: never;
}

/** Artifacts keeps Git data only, so the forge side of the contract answers 501. */
function missing(feature: string): Promise<never> {
  return Promise.reject(
    new ForgesError(`Cloudflare Artifacts has no ${feature}`, { status: 501, platform: PLATFORM }),
  );
}

function repositoryURL(accountURL: string, { owner, repo }: RepoRef): string {
  return `${accountURL}/namespaces/${encodeURIComponent(owner)}/repos/${encodeURIComponent(repo)}`;
}

/** Unix seconds as ISO 8601, or empty when the API sent no usable time. */
function isoFromSeconds(seconds: number): string {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function mapIdentity(identity: { name: string; email: string }, seconds: number): CommitIdentity {
  return { name: identity.name, email: identity.email, date: isoFromSeconds(seconds) };
}

function entryType(type: ArtifactsTreeEntry["type"]): RepositoryEntry["type"] {
  if (type === "tree") return "directory";
  if (type === "symlink") return "symlink";
  if (type === "gitlink") return "submodule";
  return "file";
}

export class ArtifactsProvider extends Provider<ArtifactsRawTypes> {
  private readonly apiBaseURL: string;
  private readonly token: ProviderConfig["token"];
  readonly #transport: typeof forgeFetch;
  private accountId: string | undefined;
  private client: HttpClient | undefined;
  private clientKey: string | undefined;

  /**
   * Create a Cloudflare Artifacts provider.
   *
   * @param config Provider configuration. `baseURL` defaults to
   * `https://api.cloudflare.com/client/v4`. Without `token` and `accountId`,
   * every request takes them from `@agntn/credentials`: `CLOUDFLARE_API_TOKEN`
   * and `CLOUDFLARE_ACCOUNT_ID`, then the cf CLI session.
   */
  constructor(config: ProviderConfig) {
    assertProviderConfig(config, PLATFORM);
    super(PLATFORM);
    this.apiBaseURL = normalizeApiBaseURL(config.baseURL, {
      fallbackBaseURL: DEFAULT_BASE_URL,
      apiPath: "/client/v4",
    });
    this.token = config.token === "" ? undefined : config.token;
    this.#transport = config.fetch ? providerFetch(config.fetch) : forgeFetch;
    this.accountId = config.accountId;
  }

  protected override mapOwner(raw: string): Owner {
    return { login: raw, avatarUrl: "" };
  }

  protected override mapRepository(raw: ArtifactsRepositoryRecord): Repository {
    const { accountURL, namespace, repository } = raw;
    const parent = repository.source?.startsWith("artifacts:")
      ? repository.source.slice("artifacts:".length)
      : null;
    const [parentNamespace, parentName] = parent?.split("/") ?? [];
    return {
      id: String(repository.id),
      name: repository.name,
      fullName: `${namespace}/${repository.name}`,
      description: repository.description ?? "",
      private: true,
      defaultBranch: repository.default_branch,
      url: repositoryURL(accountURL, { owner: namespace, repo: repository.name }),
      cloneUrl: repository.remote,
      isFork: parent !== null,
      parent:
        parent === null
          ? null
          : {
              fullName: parent,
              url:
                parentNamespace && parentName
                  ? repositoryURL(accountURL, { owner: parentNamespace, repo: parentName })
                  : "",
            },
      viewerPermission: null,
      merge: null,
      owner: this.mapOwner(namespace),
      ...repositoryTimes({
        createdAt: repository.created_at,
        updatedAt: repository.updated_at,
        pushedAt: repository.last_push_at,
      }),
    };
  }

  protected override mapIssue(raw: never): Issue {
    return raw;
  }

  protected override mapPullRequest(raw: never): PullRequest {
    return raw;
  }

  protected override mapUser(raw: never): User {
    return raw;
  }

  protected override mapThread(raw: never): Thread {
    return raw;
  }

  protected override mapComment(raw: never): Comment {
    return raw;
  }

  /** Artifacts pages by its own cursor, which the next page carries as a token. */
  protected override async listRepos(
    owner: string,
    options?: Positioned<ListOptions>,
  ): Promise<ContinuedPage<Repository>> {
    try {
      const at = options?.at;
      if (at !== undefined && !("token" in at)) {
        throw new ForgesError("cursor is not one this listing returned", {
          status: 400,
          platform: PLATFORM,
        });
      }
      const response = await this.withCredential((client) =>
        client<ArtifactsEnvelope<ArtifactsRepository[]>>(`${this.namespacePath(owner)}/repos`, {
          query: { limit: Math.min(options?.perPage ?? 30, REPOSITORY_CHUNK), cursor: at?.token },
        }),
      );
      const accountURL = await this.accountURL();
      const cursor = response.result_info?.cursor;
      return {
        items: response.result.map((repository) =>
          this.mapRepository({ accountURL, namespace: owner, repository }),
        ),
        ...(cursor ? { next: { token: cursor } } : {}),
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async getRepo(ref: RepoRef): Promise<Repository> {
    try {
      const response = await this.withCredential((client) =>
        client<ArtifactsEnvelope<ArtifactsRepository>>(this.repoPath(ref)),
      );
      return this.mapRepository({
        accountURL: await this.accountURL(),
        namespace: ref.owner,
        repository: response.result,
      });
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async branchSubject(ref: RepoRef): Promise<readonly string[]> {
    const accountId = this.accountId || (await this.#resolveAccount());
    return [PLATFORM, this.accountBase(accountId), this.repoPath(ref)];
  }

  protected override async listBranches(
    ref: RepoRef,
    options?: Positioned<ListBranchesOptions>,
  ): Promise<Continued<BranchPage>> {
    try {
      const at = options?.at;
      if (at !== undefined && !("token" in at)) {
        throw new ForgesError("cursor is not one this listing returned", {
          status: 400,
          platform: PLATFORM,
        });
      }
      const { result, result_info } = await this.withCredential((client) =>
        client<ArtifactsEnvelope<ArtifactsBranches>>(`${this.repoPath(ref)}/refs`, {
          query: {
            prefix: `refs/heads/${options?.prefix ?? ""}`,
            limit: options?.perPage ?? 30,
            cursor: at?.token,
          },
        }),
      );
      const token = result_info?.cursor;
      return {
        items: result.refs.map((branch) => ({
          name: branch.short_name,
          sha: branch.hash,
          isDefault: branch.name === result.head.target,
          isProtected: null,
        })),
        ...(token ? { next: { token } } : {}),
        incomplete: Boolean(token),
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async readRepositoryContents(
    ref: RepoRef,
    { path, ...options }: RepositoryContentsOptions & { path: string },
  ): Promise<RepositoryContents> {
    try {
      const route = this.repoPath(ref);
      const commit = await this.resolveCommit(ref, options.ref);
      assertContinuationRef(options, commit.hash);
      if (path !== "") {
        const file = await this.readFile(route, { sha: commit.hash, path });
        if (file !== null) {
          return buildRepositoryFileFromBytes({ path, sha: commit.hash, bytes: file }, options);
        }
      }
      const tree = await this.walkTree(route, { hash: commit.treeHash, path });
      return {
        type: "directory",
        path,
        sha: commit.hash,
        entries: tree.map((entry) => ({
          name: entry.name,
          path: path === "" ? entry.name : `${path}/${entry.name}`,
          type: entryType(entry.type),
          size: null,
        })),
        entriesComplete: true,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async listCommits(
    ref: RepoRef,
    options?: WithPage<ListCommitOptions>,
  ): Promise<NumberedPage<CommitSummary>> {
    if (
      options?.path !== undefined ||
      options?.since !== undefined ||
      options?.until !== undefined
    ) {
      return Promise.reject(
        new ForgesError(
          "Cloudflare Artifacts reads the log by ref only. Drop path, since and until",
          { status: 501, platform: PLATFORM },
        ),
      );
    }
    const page = options?.page ?? 1;
    const perPage = options?.perPage ?? 30;
    try {
      const commits = await this.log(ref, {
        ref: options?.ref,
        offset: (page - 1) * perPage,
        limit: perPage + 1,
      });
      if (commits.length === 0 && page === 1 && options?.ref !== undefined) {
        throw new NotFoundError(`No commits at ref ${options.ref}`, { platform: PLATFORM });
      }
      const hasNextPage = commits.length > perPage;
      const url = repositoryURL(await this.accountURL(), ref);
      return {
        items: commits.slice(0, perPage).map((commit) => this.mapCommit(url, commit)),
        hasNextPage,
        nextPage: hasNextPage ? page + 1 : undefined,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override async getCommit(ref: RepoRef, { sha }: { sha: string }): Promise<Commit> {
    try {
      const commit = await this.resolveCommit(ref, sha);
      return {
        ...this.mapCommit(repositoryURL(await this.accountURL(), ref), commit),
        files: [],
        filesComplete: null,
      };
    } catch (error) {
      throw normalizeError(error, PLATFORM);
    }
  }

  protected override listIssues(): Promise<NumberedPage<Issue>> {
    return missing("issues");
  }

  protected override getIssue(): Promise<Issue> {
    return missing("issues");
  }

  protected override createIssue(_ref: RepoRef, _input: CreateIssueInput): Promise<Issue> {
    return missing("issues");
  }

  protected override listPullRequests(): Promise<NumberedPage<PullRequest>> {
    return missing("pull requests");
  }

  protected override getPullRequest(): Promise<PullRequest> {
    return missing("pull requests");
  }

  protected override createPullRequest(
    _ref: RepoRef,
    _input: CreatePullRequestInput,
  ): Promise<PullRequest> {
    return missing("pull requests");
  }

  protected override listIssueComments(
    _issue: IssueRef,
    _options?: WithPage<ListCommentOptions>,
  ): Promise<NumberedPage<Comment>> {
    return missing("comments");
  }

  protected override listPullRequestComments(
    _pull: IssueRef,
    _options?: WithPage<ListCommentOptions>,
  ): Promise<NumberedPage<Comment>> {
    return missing("comments");
  }

  protected override getIssueComment(): Promise<Comment> {
    return missing("comments");
  }

  protected override getPullRequestComment(): Promise<Comment> {
    return missing("comments");
  }

  protected override getUser(): Promise<User> {
    return missing("users");
  }

  protected override getAuthenticatedUser(): Promise<User> {
    return missing("users");
  }

  protected override listThreads(
    _pull: IssueRef,
    _options?: WithPage<ListThreadOptions>,
  ): Promise<NumberedPage<Thread>> {
    return missing("review threads");
  }

  protected override getThread(): Promise<Thread> {
    return missing("review threads");
  }

  protected override replyToThread(
    _pull: IssueRef,
    _input: ReplyThreadInput & { threadId: string },
  ): Promise<ThreadComment> {
    return missing("review threads");
  }

  protected override resolveThread(): Promise<Thread> {
    return missing("review threads");
  }

  protected override unresolveThread(): Promise<Thread> {
    return missing("review threads");
  }

  private mapCommit(repoURL: string, raw: ArtifactsCommit): CommitSummary {
    return {
      sha: raw.hash,
      message: raw.message,
      author: mapIdentity(raw.author, raw.authoredAt),
      committer: mapIdentity(raw.committer, raw.committedAt),
      parents: raw.parents,
      url: `${repoURL}/commit/${raw.hash}`,
    };
  }

  /** A full SHA-1 is read as it is. A branch, a tag or no ref at all goes through the log. */
  private async resolveCommit(target: RepoRef, ref: string | undefined): Promise<ArtifactsCommit> {
    if (isCommitSha(ref)) {
      const response = await this.withCredential((client) =>
        client<ArtifactsEnvelope<ArtifactsCommit>>(`${this.repoPath(target)}/commit/${ref}`),
      );
      return response.result;
    }
    const [commit] = await this.log(target, { ref, offset: 0, limit: 1 });
    if (commit === undefined) {
      throw new NotFoundError(
        ref === undefined ? "The repository has no commits yet" : `No commits at ref ${ref}`,
        { platform: PLATFORM },
      );
    }
    return commit;
  }

  /** An unknown ref, `HEAD` included, gets an empty log, so `HEAD` goes out as no ref. */
  private async log(
    target: RepoRef,
    { ref, offset, limit }: { ref: string | undefined; offset: number; limit: number },
  ): Promise<ArtifactsCommit[]> {
    if (limit > LOG_LIMIT) {
      throw new ForgesError(`Cloudflare Artifacts reads at most ${LOG_LIMIT - 1} commits a page`, {
        status: 400,
        platform: PLATFORM,
      });
    }
    const response = await this.withCredential((client) =>
      client<ArtifactsEnvelope<ArtifactsCommit[]>>(`${this.repoPath(target)}/log`, {
        query: { ref: ref === "HEAD" ? undefined : ref, offset, limit },
      }),
    );
    return response.result;
  }

  /** The file route answers 404 for a directory too, so null sends the caller to the tree. */
  private async readFile(
    route: string,
    { sha, path }: { sha: string; path: string },
  ): Promise<Uint8Array | null> {
    try {
      const bytes = await this.withCredential((client) =>
        client(`${route}/file`, { query: { ref: sha, path }, responseType: "arrayBuffer" }),
      );
      return new Uint8Array(bytes);
    } catch (error) {
      if (error instanceof FetchError && error.status === 404) return null;
      throw error;
    }
  }

  /** Follow a path down the trees, one request per directory. Only the last step may be a file. */
  private async walkTree(
    route: string,
    { hash, path }: { hash: string; path: string },
  ): Promise<ArtifactsTreeEntry[]> {
    let entries = await this.readTree(route, hash);
    if (path === "") return entries;
    const segments = path.split("/");
    for (const [index, segment] of segments.entries()) {
      const entry = entries.find((candidate) => candidate.name === segment);
      if (entry === undefined || (entry.type !== "tree" && index < segments.length - 1)) {
        throw new NotFoundError(`Repository path not found: ${path}`, { platform: PLATFORM });
      }
      if (entry.type !== "tree") throw unreadableEntry(path, entry.type);
      entries = await this.readTree(route, entry.hash);
    }
    return entries;
  }

  private async readTree(route: string, hash: string): Promise<ArtifactsTreeEntry[]> {
    const response = await this.withCredential((client) =>
      client<ArtifactsEnvelope<ArtifactsTreeEntry[]>>(
        `${route}/tree/${encodeApiResponsePathSegment(hash)}`,
      ),
    );
    return response.result;
  }

  private namespacePath(namespace: string): string {
    return `/namespaces/${encodePathSegment(namespace, "Owner")}`;
  }

  private repoPath({ owner, repo }: RepoRef): string {
    return `${this.namespacePath(owner)}/repos/${encodePathSegment(repo, "Repository name")}`;
  }

  private async accountURL(): Promise<string> {
    return this.accountBase(this.accountId || (await this.credential()).accountId);
  }

  private accountBase(accountId: string): string {
    return `${this.apiBaseURL.replace(/\/+$/u, "")}/accounts/${encodePathSegment(accountId, "Account id")}/artifacts`;
  }

  private async credential(refresh = false): Promise<CloudflareCredential> {
    const token =
      typeof this.token === "function" ? await currentToken(this.token, PLATFORM) : this.token;
    return resolveCloudflareCredential({ token, accountId: this.accountId, refresh });
  }

  /** A token can rotate. The account behind a continuation can't. */
  async #resolveAccount(): Promise<string> {
    const { accountId } = await this.credential();
    this.accountId ||= accountId;
    return this.accountId;
  }

  /** One request under the account path, sent again once after a 401 on a cf session token. */
  private async withCredential<T>(send: (client: HttpClient) => Promise<T>): Promise<T> {
    if (typeof this.token === "function") {
      const accountId = this.accountId || (await this.#resolveAccount());
      const resolve = this.token;
      this.client ??= this.#createClient(accountId, () => currentToken(resolve, PLATFORM));
      return send(this.client);
    }
    const credential = await this.credential();
    try {
      return await send(this.clientFor(credential));
    } catch (error) {
      if (credential.source !== "cli" || !(error instanceof FetchError) || error.status !== 401) {
        throw error;
      }
      return send(this.clientFor(await this.credential(true)));
    }
  }

  /** One client per token and account, rebuilt when a cf session token rolls over. */
  private clientFor(credential: CloudflareCredential): HttpClient {
    const key = `${credential.accountId}\n${credential.token}`;
    if (this.client === undefined || this.clientKey !== key) {
      this.client = this.#createClient(credential.accountId, credential.token);
      this.clientKey = key;
    }
    return this.client;
  }

  #createClient(accountId: string, token: NonNullable<ProviderConfig["token"]>): HttpClient {
    const baseURL = this.accountBase(accountId);
    const forge = cloudflareArtifacts({
      accountId,
      baseUrl: this.apiBaseURL,
      auth: { type: "token", token },
      userAgent: `forges/${version}`,
      fetch: this.#transport,
    });
    return createForgeClient(() => Promise.resolve(forge), {
      scope: credentialScope(baseURL, typeof token === "function" ? crypto.randomUUID() : token),
      prefix: new URL(baseURL).pathname.slice(
        new URL(this.apiBaseURL).pathname.replace(/\/+$/u, "").length,
      ),
    });
  }
}
