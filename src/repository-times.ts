import type { Repository } from "./types.ts";

/** The activity fields of a repository. */
export type RepositoryTimes = Pick<Repository, "createdAt" | "updatedAt" | "pushedAt">;

/** Raw platform timestamps, keyed by the field each one fills. */
type RawRepositoryTimes = Readonly<Partial<Record<keyof RepositoryTimes, string | null>>>;

const FIELDS = ["createdAt", "updatedAt", "pushedAt"] as const;

/**
 * Each time as UTC ISO 8601, so rows from any platform compare as plain strings.
 *
 * @param raw - Timestamps as the platform sent them.
 * @returns {RepositoryTimes} The present ones; an unparsable value stays as sent.
 */
export function repositoryTimes(raw: RawRepositoryTimes): RepositoryTimes {
  const times: RepositoryTimes = {};
  for (const field of FIELDS) {
    const value = raw[field];
    if (!value) continue;
    const time = Date.parse(value);
    times[field] = Number.isNaN(time) ? value : new Date(time).toISOString();
  }
  return times;
}
