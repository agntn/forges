import type { ForgeProvider as Forge, Repo } from "forges";
import { sourcehut } from "forges/sourcehut";
import { AuthenticationError, ForgesError } from "../errors.ts";
import { assertProviderConfig } from "../provider-config.ts";
import type { Continued, ContinuedPage, Positioned } from "../provider.ts";
import type {
  BranchPage,
  CodeSearchItem,
  CodeSearchOptions,
  CommitSummary,
  ListBranchesOptions,
  ListCommitOptions,
  ProviderConfig,
  RepoRef,
  Repository,
  SearchPageResult,
} from "../types.ts";
import { continuedPage, type ForgeOptions } from "./forge.ts";
import { repositoryFromModel } from "./forge-model.ts";
import { ForgeTreeProvider } from "./forge-tree.ts";

const PLATFORM = "sourcehut";

function instanceRoot(baseURL: string | undefined): string {
  if (!baseURL) return "https://sr.ht";
  const url = URL.parse(baseURL);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.href !== `${url.origin}/` ||
    /^(git|meta|todo|lists|builds)\./i.test(url.hostname)
  ) {
    throw new ForgesError("Use the SourceHut instance root, e.g. https://sr.ht", {
      platform: PLATFORM,
      status: 400,
    });
  }
  return url.origin;
}

function unsupported(message: string): Promise<never> {
  return Promise.reject(new ForgesError(message, { platform: PLATFORM, status: 501 }));
}

function missingToken(): never {
  throw new AuthenticationError(
    "SourceHut requires a token even for public reads. Set SRHT_TOKEN",
    {
      platform: PLATFORM,
    },
  );
}

/** Tickets live on todo, patchsets on lists. */
export class SourcehutProvider extends ForgeTreeProvider {
  constructor(config: ProviderConfig) {
    assertProviderConfig(config, PLATFORM);
    super(PLATFORM, {
      apiBaseURL: instanceRoot(config.baseURL),
      token: config.token,
      fetch: config.fetch,
    });
  }

  protected override createForge(options: ForgeOptions): Forge {
    const auth =
      options.auth.type === "token"
        ? options.auth
        : { type: "token" as const, token: missingToken };
    return sourcehut({ ...options, auth }) as Forge;
  }

  /** The Git service has its own repository IDs. */
  protected override mapRepository(repo: Repo): Repository {
    const mapped = repositoryFromModel(repo);
    const { raw } = repo;
    const id =
      raw && typeof raw === "object" && "id" in raw && typeof raw.id === "number"
        ? String(raw.id)
        : mapped.id;
    return { ...mapped, id, cloneUrl: mapped.url };
  }

  protected override listBranches(
    repo: RepoRef,
    options?: Positioned<ListBranchesOptions>,
  ): Promise<Continued<BranchPage>> {
    if (options?.perPage !== undefined) {
      return unsupported("SourceHut sets the refs page size. Omit perPage");
    }
    return super.listBranches(repo, options);
  }

  protected override listCommits(
    repo: RepoRef,
    options?: Positioned<ListCommitOptions>,
  ): Promise<ContinuedPage<CommitSummary>> {
    const ignored = (["path", "since", "until"] as const).filter(
      (key) => options?.[key] !== undefined,
    );
    if (ignored.length)
      return unsupported(`SourceHut filters commits by ref only. Drop ${ignored.join(", ")}`);
    return super.listCommits(repo, options);
  }

  protected override searchCode(
    text: string,
    options?: Positioned<CodeSearchOptions>,
  ): Promise<Continued<SearchPageResult<CodeSearchItem>>> {
    if (!options?.owner || !options.repo)
      return unsupported("SourceHut code search needs an owner and repository");
    const { owner, repo } = options;
    return this.forgeCall(async (forge) => {
      const ref = this.repoRef(forge, { owner: owner.startsWith("~") ? owner : `~${owner}`, repo });
      const page = await forge.search
        .code({ repo: ref, text, ...this.forgePageOptions(options) })
        .page();
      /** SourceHut counts matching lines, not files. */
      const results = continuedPage(
        { items: page.items, cursor: page.cursor },
        {
          map: ({ path }) => ({
            repository: `${ref.owner}/${repo}`,
            path,
            url: forge.urlFor({ file: { repo: ref, path, at: "HEAD" } }) ?? "",
          }),
        },
      );
      return { ...results, incomplete: false };
    });
  }

  protected override listCiRuns(): Promise<never> {
    return unsupported("SourceHut lists builds for the whole account, not one repository");
  }

  protected override listCommitChecks(): Promise<never> {
    return unsupported("SourceHut has no commit checks");
  }

  protected override updateRelease(): Promise<never> {
    return unsupported("SourceHut releases are read-only");
  }

  protected override readCommentToWrite(): Promise<never> {
    return unsupported("SourceHut comments are read-only");
  }

  protected override listThreads(): Promise<never> {
    return unsupported("Read patchset replies with pullRequests.listComments");
  }

  protected override getThread(): Promise<never> {
    return this.listThreads();
  }

  protected override replyToThread(): Promise<never> {
    return this.listThreads();
  }

  protected override resolveThread(): Promise<never> {
    return this.listThreads();
  }

  protected override unresolveThread(): Promise<never> {
    return this.listThreads();
  }
}
