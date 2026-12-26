import { assertAssignees } from "./assignees.ts";
import { ForgesError } from "./errors.ts";
import { assertIssueMetadata, assertNoIssueMetadata, hasIssueMetadata } from "./issue-fields.ts";
import type {
  CreatePullRequestReviewInput,
  DismissPullRequestReviewInput,
  MergePullRequestInput,
  PullRequestReviewCommentInput,
  UpdateIssueInput,
} from "./types.ts";

const MAX_LABELS = 100;
export const MAX_REVIEW_COMMENTS = 50;
/** A blocker outside this repo needs both names. */
export const BLOCKER_REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9_-]*\/\.*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

/** The input field a refusal names, and the platform it came from. */
interface Field {
  field: string;
  platform?: string;
}

function assertLabels(labels: unknown, about: Field): void {
  const { field, platform } = about;
  if (labels === undefined) return;
  if (
    !Array.isArray(labels) ||
    labels.length > MAX_LABELS ||
    labels.some((name) => typeof name !== "string" || name.length === 0)
  ) {
    throw new ForgesError(`${field} must be an array of at most ${MAX_LABELS} non-empty names`, {
      status: 400,
      platform,
    });
  }
}

function overlap(
  change: Readonly<{
    added: readonly string[] | undefined;
    removed: readonly string[] | undefined;
  }>,
  key: (value: string) => string,
): string[] {
  const { added, removed } = change;
  if (!added?.length || !removed?.length) return [];
  const removedKeys = new Set(removed.map(key));
  return added.filter((value) => removedKeys.has(key(value)));
}

/**
 * Rejects an update that would change nothing or asks for two opposite things,
 * before any request goes out. Logins compare case-insensitively, as every
 * platform treats them; label names compare exactly.
 */
function assertUpdate(
  input: UpdateIssueInput,
  about: Readonly<{ subject: string; platform?: string; metadata?: boolean }>,
): void {
  const { subject, platform, metadata = false } = about;
  assertAssignees(input.addAssignees, platform);
  assertAssignees(input.removeAssignees, platform);
  assertLabels(input.addLabels, { field: "addLabels", platform });
  assertLabels(input.removeLabels, { field: "removeLabels", platform });
  if (input.title !== undefined && input.title.trim() === "") {
    throw new ForgesError(`${subject} title must not be empty`, { status: 400, platform });
  }
  if (input.state !== undefined && input.state !== "open" && input.state !== "closed") {
    throw new ForgesError(`${subject} state must be "open" or "closed"`, { status: 400, platform });
  }

  const assignees = overlap(
    { added: input.addAssignees, removed: input.removeAssignees },
    (login) => login.toLowerCase(),
  );
  const labels = overlap({ added: input.addLabels, removed: input.removeLabels }, (name) => name);
  const conflicts = [...assignees, ...labels];
  if (conflicts.length > 0) {
    throw new ForgesError(`Cannot both add and remove: ${conflicts.join(", ")}`, {
      status: 400,
      platform,
    });
  }

  const changes =
    metadata ||
    input.title !== undefined ||
    input.body !== undefined ||
    input.state !== undefined ||
    [input.addAssignees, input.removeAssignees, input.addLabels, input.removeLabels].some(
      (list) => list !== undefined && list.length > 0,
    );
  if (!changes) {
    throw new ForgesError(`${subject} update needs at least one change`, { status: 400, platform });
  }
}

export function assertIssueUpdate(input: UpdateIssueInput, platform?: string): void {
  assertIssueMetadata(input, platform);
  assertUpdate(input, { subject: "Issue", platform, metadata: hasIssueMetadata(input) });
}

export function assertPullRequestUpdate(input: UpdateIssueInput, platform?: string): void {
  assertNoIssueMetadata(input, platform);
  assertUpdate(input, { subject: "Pull request", platform });
}

const MERGE_METHODS: ReadonlySet<unknown> = new Set(["merge", "squash", "rebase"]);

/** Rejects a merge method, head or title the platform would misread, before the merge goes out. */
export function assertMergeInput(input: MergePullRequestInput, platform?: string): void {
  if (input.method !== undefined && !MERGE_METHODS.has(input.method)) {
    throw new ForgesError('Merge method must be "merge", "squash" or "rebase"', {
      status: 400,
      platform,
    });
  }
  if (input.headSha !== undefined && input.headSha.trim() === "") {
    throw new ForgesError("Merge headSha must not be empty", { status: 400, platform });
  }
  if (input.title !== undefined && input.title.trim() === "") {
    throw new ForgesError("Merge commit title must not be empty", { status: 400, platform });
  }
}

/** Both forges show the message beside the review, so a blank one is refused. */
export function assertDismissInput(input: DismissPullRequestReviewInput, platform?: string): void {
  if (input.reviewId.trim() === "") {
    throw new ForgesError("Review id must not be empty", { status: 400, platform });
  }
  if (input.message.trim() === "") {
    throw new ForgesError("A dismissal needs a message saying why the review no longer applies", {
      status: 400,
      platform,
    });
  }
}

const REVIEW_EVENTS = ["approve", "request_changes", "comment"];

function isText(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

function validLine(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function reviewCommentFault(comment: PullRequestReviewCommentInput): string | undefined {
  if (!isText(comment.path)) return "needs a path";
  if (!isText(comment.body)) return "needs a body";
  if (!validLine(comment.line)) return "needs a positive line number";
  if (comment.side !== undefined && !["left", "right"].includes(comment.side)) {
    return 'takes side "left" or "right"';
  }
  return comment.startLine === undefined ||
    (validLine(comment.startLine) && comment.startLine < comment.line)
    ? undefined
    : "takes a startLine of 1 or more, before its line";
}

function assertReviewComments(comments: unknown, platform?: string): void {
  if (comments === undefined) return;
  if (!Array.isArray(comments) || comments.length > MAX_REVIEW_COMMENTS) {
    throw new ForgesError(`comments must be an array of at most ${MAX_REVIEW_COMMENTS}`, {
      status: 400,
      platform,
    });
  }
  for (const [index, comment] of comments.entries()) {
    const fault =
      typeof comment === "object" && comment !== null
        ? reviewCommentFault(comment as PullRequestReviewCommentInput)
        : "must be an object";
    if (fault !== undefined) {
      throw new ForgesError(`Review comment ${index + 1} ${fault}`, { status: 400, platform });
    }
  }
}

function assertGitLabApproval(input: CreatePullRequestReviewInput): void {
  if (input.event !== "approve" || input.body !== undefined || input.comments?.length) {
    throw new ForgesError("GitLab accepts only approvals without a body or inline comments", {
      status: 501,
      platform: "gitlab",
    });
  }
}

export function assertReviewInput(input: CreatePullRequestReviewInput, platform?: string): void {
  if (!REVIEW_EVENTS.includes(input.event)) {
    throw new ForgesError('Review event must be "approve", "request_changes" or "comment"', {
      status: 400,
      platform,
    });
  }
  if (input.body !== undefined && typeof input.body !== "string") {
    throw new ForgesError("Review body must be a string", { status: 400, platform });
  }
  assertReviewComments(input.comments, platform);
  if (platform === "gitlab") return assertGitLabApproval(input);
  if (input.event !== "approve" && !isText(input.body)) {
    throw new ForgesError("A comment or request for changes needs a review body", {
      status: 400,
      platform,
    });
  }
}

/**
 * The assignee list after an update, for platforms that only take the whole list.
 * Current logins keep their order and spelling; added ones follow.
 */
export function nextAssignees(
  current: readonly string[],
  input: Pick<UpdateIssueInput, "addAssignees" | "removeAssignees">,
): string[] {
  const removed = new Set(input.removeAssignees?.map((login) => login.toLowerCase()));
  const next = current.filter((login) => !removed.has(login.toLowerCase()));
  const present = new Set(next.map((login) => login.toLowerCase()));
  for (const login of input.addAssignees ?? []) {
    if (present.has(login.toLowerCase())) continue;
    present.add(login.toLowerCase());
    next.push(login);
  }
  return next;
}

/** Whether the update touches assignees at all. */
export function changesAssignees(
  input: Pick<UpdateIssueInput, "addAssignees" | "removeAssignees">,
): boolean {
  return Boolean(input.addAssignees?.length || input.removeAssignees?.length);
}
