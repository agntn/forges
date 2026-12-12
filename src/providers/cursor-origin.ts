import type {
  ForgeProvider as Forge,
  Tag as ForgeTag,
  ThreadKind,
  ThreadRef,
  TreeEntry,
} from "forges";
import { cursorOrigin } from "forges/cursor-origin";
import { isCursorOriginBaseURL } from "../../extensions/shared/cursor-origin.ts";
import { AuthenticationError, ForgesError, NotFoundError } from "../errors.ts";
import { slicePage } from "../pagination.ts";
import { assertProviderConfig } from "../provider-config.ts";
import type { Positioned } from "../provider.ts";
import type {
  IssueRef,
  ListCommentOptions,
  ListCommitOptions,
  ListEventOptions,
  ListTagsOptions,
  ProviderConfig,
  RepoRef,
  Tag,
} from "../types.ts";
import { encodePathSegment } from "./base-url.ts";
import type { ForgeOptions } from "./forge.ts";
import { ForgeTreeProvider, type TreeAt } from "./forge-tree.ts";

const PLATFORM = "cursor-origin";
const API = "https://api.cursor.com";

type GitRef = { object?: { type: string; sha: string } };

function unsupported(message: string): never {
  throw new ForgesError(message, { platform: PLATFORM, status: 501 });
}

function missingToken(): never {
  throw new AuthenticationError(
    "Cursor Origin needs an Origin access token. Set CURSOR_AUTH_TOKEN",
    {
      platform: PLATFORM,
    },
  );
}

/** Experimental: Cursor Origin still calls its v1alpha1 API Early Beta. */
export class CursorOriginProvider extends ForgeTreeProvider {
  constructor(config: ProviderConfig) {
    assertProviderConfig(config, PLATFORM);
    if (config.baseURL && !isCursorOriginBaseURL(config.baseURL)) {
      throw new ForgesError(`Use ${API} for Cursor Origin`, { platform: PLATFORM, status: 400 });
    }
    super(PLATFORM, { apiBaseURL: API, token: config.token, fetch: config.fetch });
  }

  protected override createForge(options: ForgeOptions): Forge {
    const auth =
      options.auth.type === "token"
        ? options.auth
        : { type: "token" as const, token: missingToken };
    return cursorOrigin({ ...options, auth }) as Forge;
  }

  /** Origin can truncate a recursive walk. Each subtree has its own SHA. */
  protected override async *treeEntries(
    forge: Forge,
    { repo, sha, path, treeSha }: TreeAt,
  ): AsyncIterable<TreeEntry> {
    let ref = treeSha ?? sha;
    if (path && !treeSha) {
      for (const name of path.split("/")) {
        const { items } = await forge.contents.tree(repo, { ref }).page();
        const dir = items.find((item) => item.path === name && item.type === "directory");
        if (!dir?.sha) throw new NotFoundError(`No directory at ${path}`, { platform: PLATFORM });
        ref = dir.sha;
      }
    }
    for await (const item of forge.contents.tree(repo, { ref })) {
      yield path ? { ...item, path: `${path}/${item.path}` } : item;
    }
  }

  protected override listCommits(repo: RepoRef, options?: Positioned<ListCommitOptions>) {
    if (options?.path !== undefined || options?.until !== undefined) {
      unsupported("Cursor Origin filters commits by ref and since only. Drop path and until");
    }
    return super.listCommits(repo, options);
  }

  protected override listPullRequestComments(
    pull: IssueRef,
    options?: Positioned<ListCommentOptions>,
  ) {
    if (options?.since !== undefined) unsupported("Cursor Origin cannot filter comments by since");
    return super.listPullRequestComments(pull, options);
  }

  /** Matching refs come back in one array, even for a one-tag page. */
  protected override listTags(repo: RepoRef, options?: Positioned<ListTagsOptions>) {
    return this.forgeCall(async (forge) => {
      const tags = await forge.contents.tags(this.repoRef(forge, repo)).page();
      const page = slicePage(tags.items, options);
      const items: Tag[] = [];
      for (const tag of page.items) items.push(await this.#peel(repo, tag));
      return { ...page, items };
    });
  }

  async #peel(repo: RepoRef, tag: ForgeTag): Promise<Tag> {
    let { object } = tag.raw as GitRef;
    if (object?.type === "tag") {
      const path = `/repos/${encodePathSegment(repo.owner)}/${encodePathSegment(repo.repo)}/git/tags`;
      const seen = new Set<string>();
      while (object?.type === "tag") {
        if (seen.has(object.sha) || seen.size >= 32) {
          throw new ForgesError("Cursor Origin returned a cyclic or excessively deep tag chain", {
            platform: PLATFORM,
            status: 502,
          });
        }
        seen.add(object.sha);
        ({ object } = await this.client<GitRef>(`${path}/${encodePathSegment(object.sha)}`));
      }
    }
    return { name: tag.name, sha: object?.type === "commit" ? object.sha : null };
  }

  protected override async listPullRequestEvents(
    pull: IssueRef,
    options?: Positioned<ListEventOptions>,
  ) {
    return slicePage((await super.listPullRequestEvents(pull)).items, options);
  }

  protected override threadRef(
    forge: Forge,
    thread: Readonly<IssueRef & { kind: ThreadKind }>,
  ): ThreadRef {
    if (thread.kind !== "pull_request")
      unsupported("Cursor Origin has pull requests but no issues");
    return super.threadRef(forge, thread);
  }

  protected override listIssues(): never {
    return unsupported("Cursor Origin has pull requests but no issues");
  }

  protected override createIssue(): never {
    return unsupported("Cursor Origin has pull requests but no issues");
  }

  protected override listThreads(): never {
    return unsupported("Cursor Origin reviews do not include inline threads");
  }

  protected override getThread(): never {
    return this.listThreads();
  }

  protected override replyToThread(): never {
    return this.listThreads();
  }

  protected override resolveThread(): never {
    return this.listThreads();
  }

  protected override unresolveThread(): never {
    return this.listThreads();
  }
}
