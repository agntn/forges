import type {
  ForgeListing,
  ForgeProvider as Forge,
  RepoRef as ForgeRepoRef,
  TreeEntry,
} from "forges";
import { ForgesError, NotFoundError } from "../errors.ts";
import {
  assertContinuationRef,
  assertFileSize,
  buildRepositoryFileFromBytes,
  isCommitSha,
  unreadableEntry,
} from "../repository-contents.ts";
import type {
  RepoRef,
  RepositoryContents,
  RepositoryContentsOptions,
  RepositoryEntry,
} from "../types.ts";
import { ForgeBackedProvider } from "./forge.ts";

export type TreeAt = Readonly<{ repo: ForgeRepoRef; sha: string; path: string; treeSha?: string }>;

type TreeListing = { listing: ForgeListing<TreeEntry>; prefix: string };

function truncated(listing: ForgeListing<TreeEntry>): boolean {
  return listing.warnings.some(({ code }) => code === "tree_truncated");
}

/** An absent name proves nothing if the forge stopped listing the directory early. */
export async function findTreeEntry(listing: ForgeListing<TreeEntry>, path: string) {
  for await (const entry of listing) {
    if (entry.path === path) return entry;
  }
  if (truncated(listing)) {
    throw new ForgesError("The forge truncated the directory before the path could be verified", {
      status: 422,
    });
  }
  return undefined;
}

function entryOf(entry: Readonly<TreeEntry>): RepositoryEntry {
  return {
    name: entry.path.slice(entry.path.lastIndexOf("/") + 1),
    path: entry.path,
    type: entry.type,
    size: entry.size ?? null,
  };
}

/** A branch can move between the directory and file reads. */
export abstract class ForgeTreeProvider extends ForgeBackedProvider {
  protected treeListing(
    forge: Forge,
    { repo, sha, path }: TreeAt,
  ): TreeListing | Promise<TreeListing> {
    return { listing: forge.contents.tree(repo, { ref: sha, path }), prefix: "" };
  }

  protected override readRepositoryContents(
    ref: RepoRef,
    { path, ...options }: RepositoryContentsOptions & { path: string },
  ): Promise<RepositoryContents> {
    return this.forgeCall(async (forge) => {
      const repo = this.repoRef(forge, ref);
      const sha = isCommitSha(options.ref)
        ? options.ref
        : await forge.contents.resolveRef(repo, options.ref ?? "HEAD");
      assertContinuationRef(options, sha);
      const entry = path === "" ? undefined : await this.#entry(forge, { repo, sha, path });
      if (entry === undefined || entry.type === "directory") {
        const entries: RepositoryEntry[] = [];
        const tree = { repo, sha, path, treeSha: entry?.sha };
        const { listing, prefix } = await this.treeListing(forge, tree);
        for await (const item of listing) {
          const entry = entryOf(item);
          if (prefix) entry.path = prefix + entry.path;
          entries.push(entry);
        }
        return {
          type: "directory",
          path,
          sha,
          entries,
          entriesComplete: truncated(listing) ? null : true,
        };
      }
      if (entry.type !== "file") throw unreadableEntry(path, entry.type);
      assertFileSize(path, entry.size ?? 0);
      const file = await forge.contents.getFile(repo, path, { ref: sha, as: "binary" });
      return buildRepositoryFileFromBytes(
        { path, sha, bytes: file.content as Uint8Array },
        options,
      );
    });
  }

  async #entry(forge: Forge, { repo, sha, path }: TreeAt): Promise<TreeEntry> {
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    try {
      const { listing, prefix } = await this.treeListing(forge, { repo, sha, path: parent });
      const entry = await findTreeEntry(listing, path.slice(prefix.length));
      if (entry) return entry;
    } catch (error) {
      if (!(error instanceof Error && "status" in error && error.status === 404)) throw error;
    }
    throw new NotFoundError(`No file or directory at ${path}`);
  }
}
