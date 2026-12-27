import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { registerPiTools, type PiConfirm, type PiRenderers } from "@agntn/tools/pi";

import type * as ForgesTools from "../../dist/tool-operations.d.mts";
import type * as ForgesToolList from "../../dist/tools.d.mts";
import {
  type RenderedToolResult,
  type RenderOptions,
  renderToolCall,
  renderToolResult,
  type StatusTheme,
} from "../shared/tui.ts";
import { CheckWatches } from "../shared/check-watch.ts";
import { lazy } from "../shared/lazy.ts";
import {
  platformLabels,
  REPOSITORY_SECTION,
  repositoryContext,
} from "../shared/repository-context.ts";

// oxlint-disable-next-line eslint/no-control-regex -- Removing terminal control bytes is intentional.
const controlCharacter = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g;
const formatOrLineSeparator = /[\p{Cf}\p{Zl}\p{Zp}]/gu;
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** The adapter keeps lone surrogates and glues words around a stripped escape, so clean first. */
function sanitizeApprovalText(value: string): string {
  const separated = value
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll("\u001B", " \u001B")
    .replaceAll("\u009B", " \u009B")
    .replaceAll("\u009D", " \u009D");
  return stripVTControlCharacters(separated)
    .replace(controlCharacter, " ")
    .replace(formatOrLineSeparator, " ")
    .replace(loneSurrogate, " ");
}

function approvalField(value: string): string {
  return sanitizeApprovalText(value).replaceAll("\n", " ");
}

/** A write that names its account shows it; without one it goes out as the pinned credential. */
function accountLine(account: string | undefined): string[] {
  return account === undefined ? [] : [`Account     ${approvalField(account)}`];
}

/** The approval text names the resolved target, so the dialog matches the write. */
type Resolved<P extends ForgesTools.RepositoryParams> = P & ForgesTools.RepositoryTarget;

function pullRequestApprovalMessage(params: Resolved<ForgesTools.CreatePullRequestParams>): string {
  const body = sanitizeApprovalText(params.body);
  return [
    `Repository  ${approvalField(params.owner)}/${approvalField(params.repo)} on ${platformLabels[params.platform]}`,
    ...accountLine(params.account),
    `Branches    ${approvalField(params.sourceBranch)} → ${approvalField(params.targetBranch)}`,
    `Status      ${params.draft === true ? "Draft" : "Ready for review"}`,
    `Assignees   ${params.assignees?.map(approvalField).join(", ") || "None"}`,
    "",
    "Title",
    approvalField(params.title),
    "",
    "Description",
    body || "(none)",
  ].join("\n");
}

/** On a create an omitted flag is the platform default; on an update it stays as it is. */
function releaseApprovalMessage(
  params: Resolved<ForgesTools.CreateReleaseParams> | Resolved<ForgesTools.UpdateReleaseParams>,
  creating: boolean,
): string {
  const flag = (value: boolean | undefined, [on, off]: readonly [string, string]) =>
    value === undefined && !creating ? "Unchanged" : value === true ? on : off;
  const text = (value: string | undefined, clean: (value: string) => string) =>
    value === undefined ? (creating ? "(none)" : "(unchanged)") : clean(value) || "(none)";
  const target =
    "ref" in params && params.ref !== undefined ? ` (from ${approvalField(params.ref)})` : "";
  return [
    `Repository  ${approvalField(params.owner)}/${approvalField(params.repo)} on ${platformLabels[params.platform]}`,
    ...accountLine(params.account),
    `Tag         ${approvalField(params.tag)}${target}`,
    `Draft       ${flag(params.draft, ["Yes", "No, public at once"])}`,
    `Pre-release ${flag(params.prerelease, ["Yes", "No"])}`,
    "",
    "Title",
    text(params.name, approvalField),
    "",
    "Notes",
    text(params.body, sanitizeApprovalText),
  ].join("\n");
}

/** Type and field lines show up only when an issue update touches them. */
function metadataLines(params: Partial<ForgesTools.UpdateIssueParams>): string[] {
  const type =
    params.clearType === true ? "Clear" : params.type ? approvalField(params.type) : undefined;
  const fields = [
    ...Object.entries(params.fields ?? {}).map(
      ([name, value]) => `${approvalField(name)}=${approvalField(String(value))}`,
    ),
    ...(params.clearFields ?? []).map((name) => `-${approvalField(name)}`),
  ].join(", ");
  return [
    ...(type === undefined ? [] : [`Type        ${type}`]),
    ...(fields === "" ? [] : [`Fields      ${fields}`]),
  ];
}

/** An update lists only what it changes; everything else stays as it is. */
function updateApprovalMessage(params: Resolved<ForgesTools.UpdateIssueParams>): string {
  const changes = (added: string[] | undefined, removed: string[] | undefined) =>
    [
      ...(added ?? []).map((value) => `+${approvalField(value)}`),
      ...(removed ?? []).map((value) => `-${approvalField(value)}`),
    ].join(", ") || "Unchanged";
  const state =
    params.state === undefined ? "Unchanged" : params.state === "closed" ? "Close" : "Reopen";
  return [
    `Repository  ${approvalField(params.owner)}/${approvalField(params.repo)} on ${platformLabels[params.platform]}`,
    ...accountLine(params.account),
    `Number      #${params.number}`,
    `State       ${state}`,
    `Assignees   ${changes(params.addAssignees, params.removeAssignees)}`,
    `Labels      ${changes(params.addLabels, params.removeLabels)}`,
    ...metadataLines(params),
    "",
    "Title",
    params.title === undefined ? "(unchanged)" : approvalField(params.title),
    "",
    "Description",
    params.body === undefined ? "(unchanged)" : sanitizeApprovalText(params.body) || "(none)",
  ].join("\n");
}

function mergeApprovalMessage(params: Resolved<ForgesTools.MergePullRequestParams>): string {
  return [
    `Repository  ${approvalField(params.owner)}/${approvalField(params.repo)} on ${platformLabels[params.platform]}`,
    ...accountLine(params.account),
    `Number      #${params.number}`,
    `Method      ${params.method === undefined ? "Platform default" : approvalField(params.method)}`,
    `Head        ${params.headSha === undefined ? "Any" : approvalField(params.headSha)}`,
    "",
    "Commit title",
    params.title === undefined ? "(platform default)" : approvalField(params.title),
    "",
    "Commit message",
    params.message === undefined
      ? "(platform default)"
      : sanitizeApprovalText(params.message) || "(none)",
  ].join("\n");
}

function reviewApprovalMessage(
  params: Resolved<ForgesTools.CreatePullRequestReviewParams>,
): string {
  const lines = [
    `Repository  ${approvalField(params.owner)}/${approvalField(params.repo)} on ${platformLabels[params.platform]}`,
    ...accountLine(params.account),
    `Number      #${params.number}`,
    `Event       ${params.event}`,
    "",
    "Review",
    sanitizeApprovalText(params.body ?? "") || "(none)",
  ];
  for (const [index, comment] of (params.comments ?? []).entries()) {
    const start = comment.startLine === undefined ? "" : `${comment.startLine}-`;
    lines.push(
      "",
      `Comment ${index + 1}   ${approvalField(comment.path)}:${start}${comment.line} (${comment.side ?? "right"})`,
      sanitizeApprovalText(comment.body),
    );
  }
  return lines.join("\n");
}

function dismissApprovalMessage(
  params: Resolved<ForgesTools.DismissPullRequestReviewParams>,
): string {
  return [
    `Repository  ${approvalField(params.owner)}/${approvalField(params.repo)} on ${platformLabels[params.platform]}`,
    ...accountLine(params.account),
    `Number      #${params.number}`,
    `Review      ${approvalField(params.reviewId)}`,
    "",
    "Message",
    sanitizeApprovalText(params.message) || "(none)",
  ].join("\n");
}

/** Names both ends: the issue leaves under one number and lands under another. */
function transferApprovalMessage(
  params: Resolved<ForgesTools.TransferIssueParams>,
  target: Readonly<ForgesTools.RepositoryTarget>,
): string {
  return [
    `Repository  ${approvalField(params.owner)}/${approvalField(params.repo)} on ${platformLabels[params.platform]}`,
    ...accountLine(params.account),
    `Number      #${params.number}`,
    `Move to     ${approvalField(target.owner)}/${approvalField(target.repo)}`,
  ].join("\n");
}

type CommentTarget = Resolved<ForgesTools.DeleteCommentParams> &
  Partial<Pick<ForgesTools.UpdateThreadCommentParams, "threadId" | "body">>;

/** An edit shows the new body whole, and a delete names the comment it takes away. */
function commentApprovalMessage(params: CommentTarget): string {
  return [
    `Repository  ${approvalField(params.owner)}/${approvalField(params.repo)} on ${platformLabels[params.platform]}`,
    ...accountLine(params.account),
    `Number      #${params.number}`,
    ...(params.threadId === undefined ? [] : [`Thread      ${approvalField(params.threadId)}`]),
    `Comment     ${approvalField(params.commentId)}`,
    ...(params.body === undefined
      ? []
      : ["", "New body", sanitizeApprovalText(params.body) || "(none)"]),
  ].join("\n");
}

function commentConfirm(title: string): PiConfirm {
  return async (input) => ({
    title,
    message: commentApprovalMessage(await resolved<ForgesTools.DeleteCommentParams>(input)),
  });
}

/** Current source in development, the built package in distributions. */
function fromCheckout(module: string): string {
  const source = new URL(`../../src/${module}.ts`, import.meta.url);
  return existsSync(fileURLToPath(source))
    ? source.href
    : new URL(`../../dist/${module}.mjs`, import.meta.url).href;
}

/** Only the approval dialogs need it: the target they name is the one the write goes to. */
const loadToolOperations = /* @__PURE__ */ lazy(
  async () => (await import(fromCheckout("tool-operations"))) as typeof ForgesTools,
);

/** The target the write goes to; the adapter already checked the input against the schema. */
async function resolved<P extends ForgesTools.RepositoryParams>(
  input: unknown,
): Promise<Resolved<P>> {
  return (await loadToolOperations()).repositoryTarget(input as P);
}

/** Pi asks before publishing, overwriting text or starting jobs. */
const confirm: Record<string, PiConfirm> = {
  forges_ci_jobs_rerun: async (input) => {
    const params = await resolved<ForgesTools.RerunCiJobParams>(input);
    return {
      title: "Rerun GitHub Actions job?",
      message: [
        `Repository  ${approvalField(params.owner)}/${approvalField(params.repo)} on GitHub`,
        ...accountLine(params.account),
        `Job         ${approvalField(params.jobId)}`,
        "",
        "GitHub also reruns dependent jobs, including any deployments.",
      ].join("\n"),
    };
  },
  forges_releases_create: async (input) => ({
    title: "Create release?",
    message: releaseApprovalMessage(await resolved<ForgesTools.CreateReleaseParams>(input), true),
  }),
  forges_releases_update: async (input) => ({
    title: "Update release?",
    message: releaseApprovalMessage(await resolved<ForgesTools.UpdateReleaseParams>(input), false),
  }),
  forges_issues_update: async (input) => ({
    title: "Update issue?",
    message: updateApprovalMessage(await resolved<ForgesTools.UpdateIssueParams>(input)),
  }),
  forges_issues_transfer: async (input) => {
    const params = await resolved<ForgesTools.TransferIssueParams>(input);
    const target = (await loadToolOperations()).transferTarget(params);
    return { title: "Transfer issue?", message: transferApprovalMessage(params, target) };
  },
  forges_pull_requests_create: async (input) => ({
    title: "Create pull request?",
    message: pullRequestApprovalMessage(await resolved<ForgesTools.CreatePullRequestParams>(input)),
  }),
  forges_pull_requests_update: async (input) => ({
    title: "Update pull request?",
    message: updateApprovalMessage(await resolved<ForgesTools.UpdatePullRequestParams>(input)),
  }),
  forges_pull_requests_ready: async (input) => {
    const params = await resolved<ForgesTools.MarkPullRequestReadyParams>(input);
    return {
      title: "Mark draft ready for review?",
      message: [
        `Repository  ${approvalField(params.owner)}/${approvalField(params.repo)} on ${platformLabels[params.platform]}`,
        ...accountLine(params.account),
        `Number      #${params.number}`,
        "GitHub may notify reviewers.",
      ].join("\n"),
    };
  },
  forges_pull_requests_merge: async (input) => ({
    title: "Merge pull request?",
    message: mergeApprovalMessage(await resolved<ForgesTools.MergePullRequestParams>(input)),
  }),
  forges_pull_requests_reviews_create: async (input) => ({
    title: "Submit review?",
    message: reviewApprovalMessage(
      await resolved<ForgesTools.CreatePullRequestReviewParams>(input),
    ),
  }),
  forges_pull_requests_reviews_dismiss: async (input) => ({
    title: "Dismiss review?",
    message: dismissApprovalMessage(
      await resolved<ForgesTools.DismissPullRequestReviewParams>(input),
    ),
  }),
  forges_issues_comments_update: commentConfirm("Edit issue comment?"),
  forges_issues_comments_delete: commentConfirm("Delete issue comment?"),
  forges_pull_requests_comments_update: commentConfirm("Edit pull request comment?"),
  forges_pull_requests_comments_delete: commentConfirm("Delete pull request comment?"),
  forges_threads_comments_update: commentConfirm("Edit review thread comment?"),
  forges_threads_comments_delete: commentConfirm("Delete review thread comment?"),
};

function statusRenderers(name: string, title: string): PiRenderers {
  return {
    renderCall(args: unknown, theme: StatusTheme, context: RenderOptions) {
      return new Text(renderToolCall({ name, label: title, args, options: context }, theme), 0, 0);
    },
    renderResult(
      result: RenderedToolResult,
      options: RenderOptions,
      theme: StatusTheme,
      context?: Readonly<{ isError?: boolean }>,
    ) {
      return new Text(
        renderToolResult({ name, result, isError: context?.isError === true, options }, theme),
        0,
        0,
      );
    },
  };
}

/** A section, not a new prompt: Pi patches only what changed and the cache stays warm. */
async function addRepositorySection(
  event: BeforeAgentStartEvent,
  ctx: ExtensionContext,
): Promise<BeforeAgentStartEventResult | undefined> {
  const section = await repositoryContext(ctx.cwd);
  const sections = event.systemPromptOptions?.sections;
  if (sections === undefined) {
    if (section === undefined) return undefined;
    const tagged = `<${REPOSITORY_SECTION}>\n${section}\n</${REPOSITORY_SECTION}>`;
    return { systemPrompt: `${event.systemPrompt}\n\n${tagged}` };
  }
  if (section === undefined) delete sections[REPOSITORY_SECTION];
  else sections[REPOSITORY_SECTION] = section;
  return undefined;
}

/** Registers the forges tools, with their status lines and the approval dialogs. */
export default async function forgesExtension(pi: ExtensionAPI): Promise<void> {
  const { forgesTools } = (await import(fromCheckout("tools"))) as typeof ForgesToolList;
  const watches = new CheckWatches(forgesTools(), pi);
  const tools = [...forgesTools(), watches.tool];
  registerPiTools(pi, tools, {
    renderers: Object.fromEntries(
      tools.map((tool) => [tool.name, statusRenderers(tool.name, tool.title)]),
    ),
    confirm,
  });
  pi.on("before_agent_start", addRepositorySection);
  pi.on("session_start", (_event, ctx) => {
    watches.restore(ctx.sessionManager.getBranch(), ctx);
  });
  pi.on("session_shutdown", () => {
    watches.stop();
  });
}
