import { ForgesError } from "./errors.ts";
import { isCommitSha, normalizeRepositoryPath, searchReadOptions } from "./repository-contents.ts";
import type {
  RepositoryContents,
  RepositoryFileMatch,
  RepositoryFileSearch,
  RepositoryFileSearchOptions,
} from "./types.ts";

function validate({ query, context = 40, offset = 0, ref }: RepositoryFileSearchOptions): void {
  if (!ref || !/^[^\r\n]{1,256}$/u.test(query)) {
    throw new ForgesError(
      "File search needs a ref and a single-line query of 1 to 256 Unicode characters",
      { status: 400 },
    );
  }
  if (!Number.isInteger(context) || context < 0 || context > 100) {
    throw new ForgesError("File search context must be an integer from 0 to 100", { status: 400 });
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new ForgesError("File search offset must be a non-negative integer", { status: 400 });
  }
  if (offset > 0 && !isCommitSha(ref)) {
    throw new ForgesError("Continue a file search with the returned commit SHA", { status: 409 });
  }
}

function scan(text: string, { query, context = 40, offset = 0 }: RepositoryFileSearchOptions) {
  if (offset > text.length || (offset > 0 && text[offset - 1] !== "\n")) {
    throw new ForgesError("File search offset must start a line", { status: 400 });
  }
  const matches: RepositoryFileMatch[] = [];
  let line = 0;
  let start = 0;
  while (start < text.length) {
    line++;
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline;
    const row = text.slice(start, text[end - 1] === "\r" ? end - 1 : end);
    const hit = start < offset ? -1 : row.indexOf(query);
    if (hit >= 0) {
      if (matches.length === 50) return { matches, nextOffset: start, complete: false };
      const tail = hit + query.length;
      matches.push({
        line,
        before: row.slice(Math.max(0, hit - context), hit),
        match: query,
        after: row.slice(tail, tail + context),
      });
    }
    start = end + 1;
  }
  return { matches, nextOffset: null, complete: true };
}

export async function searchFile(
  options: RepositoryFileSearchOptions,
  read: (request: { path: string; ref: string }) => Promise<RepositoryContents>,
): Promise<RepositoryFileSearch> {
  validate(options);
  const path = normalizeRepositoryPath(options.path);
  if (!path) throw new ForgesError("File search needs a file path", { status: 400 });
  const incomplete = { path, matches: [], complete: false, nextOffset: null };
  const { request, resolvedSha } = searchReadOptions(path, options.ref);
  let file: RepositoryContents;
  try {
    file = await read(request);
  } catch (error) {
    const sha = resolvedSha();
    if (!sha || !(error instanceof ForgesError) || ![404, 413, 422].includes(error.status ?? 0))
      throw error;
    return {
      ...incomplete,
      sha,
      skipped: error.status === 413 ? "oversized" : "unreadable",
    };
  }
  const { sha } = file;
  if (file.type === "directory") return { ...incomplete, sha, skipped: "directory" };
  if (file.binary) return { ...incomplete, sha, skipped: "binary" };
  if (file.truncated) return { ...incomplete, sha, skipped: "unreadable" };
  return { path, sha, skipped: null, ...scan(file.content, options) };
}
