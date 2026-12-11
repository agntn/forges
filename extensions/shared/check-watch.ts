import {
  defineTool,
  invokeTool,
  sanitizeLine,
  ToolDefinitionError,
  ToolInputError,
  Type,
  validateInput,
  type ToolCallContext,
  type ToolDefinition,
  type ToolResult,
  type TSchema,
} from "@agntn/tools";

import { forgeToolTitle } from "./tui.ts";

/** The message that wakes the agent. */
export const CHECKS_MESSAGE = "forges-checks";
/** The session entry a reload rebuilds the running watches from. */
export const WATCH_ENTRY = "forges-checks-watch";
/** The tool name, kept here so the extensions and the effect table agree. */
export const WATCH_TOOL = "forges_checks_watch";

const PULL_REQUEST_CHECKS = "forges_pull_requests_checks";
const COMMIT_CHECKS = "forges_commits_checks";
const STEP_SECONDS = 300;
const DEFAULT_MINUTES = 60;
const MAX_MINUTES = 360;
const MAX_WATCHES = 5;
const MAX_FAILURES = 3;
const RETRY_MS = 30_000;
const MIN_ROUND_MS = 10_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const LISTED_FAILURES = 20;
const PASSING: readonly unknown[] = ["success", "skipped", "neutral"];

type CheckTool = typeof PULL_REQUEST_CHECKS | typeof COMMIT_CHECKS;

/** What Pi or OMP lends a watch: a way to wake the agent and a place to keep state. */
export interface WatchSession {
  readonly sendMessage: (message: WatchMessage, options: WatchDelivery) => unknown;
  readonly appendEntry: (customType: string, data: WatchEntry) => void;
}

/** The custom message a finished watch sends. */
export interface WatchMessage {
  readonly customType: typeof CHECKS_MESSAGE;
  readonly content: string;
  readonly display: true;
  readonly details: WatchReport;
}

/** After the current work, and a fresh turn when the session is idle. */
export interface WatchDelivery {
  readonly triggerTurn: true;
  readonly deliverAs: "followUp";
}

/** A watch as the session file keeps it, or the mark that it ended. */
export type WatchEntry = WatchPlan | { readonly key: string; readonly done: true };

/** Everything a watch needs to run again after a reload. */
export interface WatchPlan {
  readonly key: string;
  readonly label: string;
  readonly tool: CheckTool;
  readonly args: Readonly<Record<string, unknown>>;
  /** Epoch milliseconds. */
  readonly until: number;
}

interface WatchSubject {
  readonly target: string;
  readonly headSha?: string;
}

/** How a watch ended, for the message and for scripts. */
export interface WatchReport extends WatchSubject {
  readonly outcome: "passed" | "failed" | "noChecks" | "timedOut" | "error";
  readonly failed: readonly CheckRow[];
  readonly text: string;
}

interface CheckRow {
  readonly id: string;
  readonly name: string;
  readonly conclusion: string | null;
  readonly url: string;
}

/** One read of the checks tool, boiled down to what a watch decides on. */
interface CheckState {
  readonly settled: boolean;
  readonly rows: readonly CheckRow[];
  readonly pending: readonly string[];
  readonly more: boolean;
  readonly cursor: string | undefined;
  readonly sha: string | undefined;
  /** The head a pull request still points at when it isn't the headSha asked for. */
  readonly staleHead: string | undefined;
  readonly platform: string;
}

interface WatchTarget {
  /** Platform and repository, the part of the key a pinned commit keeps. */
  readonly scope: string;
  readonly key: string;
  readonly label: string;
  readonly tool: CheckTool;
  readonly args: Readonly<Record<string, unknown>>;
  readonly minutes: number;
}

interface WatchAnswer {
  readonly platform: string;
  readonly result: {
    readonly target: string;
    readonly watching: boolean;
    readonly until: string | null;
    readonly checks: number;
    readonly pending: readonly string[];
    readonly report: WatchReport | null;
  };
}

/** Polls checks in the background and wakes the agent once, when they finish. */
export class CheckWatches {
  /** Registered with the other forges tools. */
  readonly tool: ToolDefinition;
  readonly #checks: ReadonlyMap<string, ToolDefinition>;
  readonly #session: WatchSession;
  readonly #running = new Map<string, AbortController>();

  /**
   * @param tools - The forges tools, which hold both check readers.
   * @param session - Pi's or OMP's extension API.
   */
  constructor(tools: readonly ToolDefinition[], session: WatchSession) {
    this.#checks = new Map(
      tools
        .filter((tool) => tool.name === PULL_REQUEST_CHECKS || tool.name === COMMIT_CHECKS)
        .map((tool) => [tool.name, tool]),
    );
    this.#session = session;
    this.tool = watchTool(this.#checkTool(PULL_REQUEST_CHECKS), (input, context) =>
      this.#start(input, context),
    );
  }

  /**
   * Restarts the watches a reload or resume cut off, skipping the expired ones.
   *
   * @param entries - The entries on the session's current branch.
   * @param host - The session context, to tell a lasting session from a print run.
   * @returns {number} How many watches started again.
   */
  restore(entries: readonly unknown[], host: unknown): number {
    if (!staysOpen(host)) return 0;
    let started = 0;
    for (const plan of openPlans(entries)) {
      if (!this.#resumable(plan)) continue;
      this.#launch(plan, this.#reserve(plan.key));
      started += 1;
    }
    return started;
  }

  /** Stops every watch without a word, as the session goes away. */
  stop(): void {
    for (const controller of this.#running.values()) controller.abort();
    this.#running.clear();
  }

  #checkTool(name: string): ToolDefinition {
    const tool = this.#checks.get(name);
    if (tool === undefined) throw new ToolDefinitionError(`${WATCH_TOOL} needs ${name}`);
    return tool;
  }

  #resumable(plan: WatchPlan): boolean {
    if (plan.until <= Date.now() || this.#running.has(plan.key)) return false;
    if (this.#running.size >= MAX_WATCHES) return false;
    return validateInput(this.#checkTool(plan.tool), plan.args).ok;
  }

  #reserve(key: string): AbortSignal {
    const controller = new AbortController();
    this.#running.set(key, controller);
    return controller.signal;
  }

  async #start(input: unknown, context: ToolCallContext): Promise<ToolResult<WatchAnswer>> {
    if (!staysOpen(context.host)) throw new Error(SHORT_SESSION);
    const asked = watchTarget(input);
    const first = await invokeTool(
      this.#checkTool(asked.tool),
      { ...asked.args, perPage: PAGE_SIZE },
      context.signal === undefined ? {} : { signal: context.signal },
    );
    const state = checkState(first.details);
    const target = pinned(asked, state);
    if (concludedAlready(state)) {
      this.#end(target.key);
      return finishedAnswer(target, state);
    }
    const others = [...this.#running.keys()].filter((key) => key !== target.key);
    if (others.length >= MAX_WATCHES) {
      throw new Error(`${MAX_WATCHES} watches are running already; let one report first.`);
    }
    this.#running.get(target.key)?.abort();
    const plan: WatchPlan = {
      key: target.key,
      label: target.label,
      tool: target.tool,
      args: target.args,
      until: Date.now() + target.minutes * 60_000,
    };
    this.#session.appendEntry(WATCH_ENTRY, plan);
    this.#launch(plan, this.#reserve(plan.key));
    return startedAnswer(plan, state);
  }

  #end(key: string): void {
    const running = this.#running.get(key);
    if (running === undefined) return;
    running.abort();
    this.#running.delete(key);
    this.#session.appendEntry(WATCH_ENTRY, { key, done: true });
  }

  #launch(plan: WatchPlan, signal: AbortSignal): void {
    const tool = this.#checkTool(plan.tool);
    const read = async (extra: Readonly<Record<string, unknown>>) =>
      await invokeTool(tool, { ...plan.args, perPage: PAGE_SIZE, ...extra }, { signal });
    watchChecks(read, { plan, signal })
      .then((report) => {
        if (report === undefined || signal.aborted) return undefined;
        return this.#deliver(plan, report);
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.#running.get(plan.key)?.signal === signal) this.#running.delete(plan.key);
      });
  }

  #deliver(plan: WatchPlan, report: WatchReport): unknown {
    this.#session.appendEntry(WATCH_ENTRY, { key: plan.key, done: true });
    return this.#session.sendMessage(
      { customType: CHECKS_MESSAGE, content: report.text, display: true, details: report },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  }
}

const SHORT_SESSION = `${WATCH_TOOL} needs a session that stays open, interactive or RPC: this one ends with its answer, so nothing would be left to wake. Pass waitSeconds to ${PULL_REQUEST_CHECKS} or ${COMMIT_CHECKS} instead.`;

/**
 * The tool, borrowing the repository fields of the pull-request checks so both stay one schema.
 *
 * @param checks - The pull-request checks tool.
 * @param start - Runs one call.
 * @returns {ToolDefinition} The watch tool.
 */
function watchTool(
  checks: ToolDefinition,
  start: (input: unknown, context: ToolCallContext) => Promise<ToolResult<WatchAnswer>>,
): ToolDefinition {
  const shared = (key: string): TSchema => {
    const schema = checks.input.properties[key];
    if (schema === undefined) throw new ToolDefinitionError(`${checks.name} has no ${key}`);
    return schema;
  };
  return defineTool({
    name: WATCH_TOOL,
    title: forgeToolTitle(WATCH_TOOL, "Watch Checks"),
    description:
      `Watch the checks of one pull request, or of one commit, branch or tag, in the background. The call returns at once with the current count; once every check concludes, a message names the ones that didn't pass and starts a new turn. Checks already done come back in the answer instead. The watch ends after minutes, with a message naming what still ran, and with the session; it starts again after a reload. Pi and OMP only, in an interactive or RPC session. ` +
      `Pass number for a pull request or ref for a commit, never both. Watching the same target again replaces the earlier watch, so watch a pull request again with the new headSha after each push.`,
    snippet: "Wait for CI in the background and get a message when every check is done.",
    guidelines: [
      `Use ${WATCH_TOOL} after a push instead of calling ${PULL_REQUEST_CHECKS} with waitSeconds again and again, then go on with other work.`,
    ],
    effect: "read",
    openWorld: true,
    input: Type.Object(
      {
        platform: shared("platform"),
        owner: shared("owner"),
        repo: shared("repo"),
        number: Type.Optional(
          Type.Integer({
            description: "Pull request whose checks to watch; 0 or omitted watches ref instead",
            minimum: 0,
          }),
        ),
        ref: Type.Optional(
          Type.String({
            description:
              "Commit SHA, branch or tag to watch without a pull request; a branch is pinned to its commit now",
            minLength: 1,
          }),
        ),
        headSha: shared("headSha"),
        minutes: Type.Optional(
          Type.Integer({
            description: `Give up after this many minutes, up to ${MAX_MINUTES}; 0 or omitted means ${DEFAULT_MINUTES}`,
            minimum: 0,
            maximum: MAX_MINUTES,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    output: watchOutput(),
    execute: start,
  });
}

/**
 * The `details` schema of the call's answer.
 *
 * @returns {ReturnType<typeof Type.Object>} The schema Pi and OMP hand scripts.
 */
function watchOutput(): ReturnType<typeof Type.Object> {
  const row = Type.Object({
    id: Type.String(),
    name: Type.String(),
    conclusion: Type.Union([Type.String(), Type.Null()]),
    url: Type.String(),
  });
  const report = Type.Object({
    target: Type.String(),
    headSha: Type.Optional(Type.String()),
    outcome: Type.Enum(["passed", "failed", "noChecks", "timedOut", "error"]),
    failed: Type.Array(row),
    text: Type.String(),
  });
  return Type.Object({
    platform: Type.String(),
    result: Type.Object({
      target: Type.String(),
      watching: Type.Boolean(),
      until: Type.Union([Type.String(), Type.Null()]),
      checks: Type.Integer(),
      pending: Type.Array(Type.String()),
      report: Type.Union([report, Type.Null()]),
    }),
  });
}

/**
 * True in a TUI or RPC session; a print or JSON run exits before any watch could report.
 *
 * @param host - Pi's or OMP's `ctx`.
 * @returns {boolean} Whether the session outlives the call.
 */
function staysOpen(host: unknown): boolean {
  if (typeof host !== "object" || host === null) return false;
  const mode: unknown = Reflect.get(host, "mode");
  if (mode === "tui" || mode === "rpc") return true;
  return mode === undefined && Reflect.get(host, "hasUI") === true;
}

/**
 * Reads the target from the arguments, refusing a call that names both kinds or neither.
 *
 * @param input - Arguments that passed the schema.
 * @returns {WatchTarget} The target, its key and the checks tool that reads it.
 */
function watchTarget(input: unknown): WatchTarget {
  const args = record(input);
  const number = typeof args.number === "number" ? args.number : 0;
  const ref = text(args.ref);
  if (number > 0 === (ref !== undefined)) {
    throw refusal("pass number for a pull request or ref for a commit, exactly one of them", "");
  }
  if (ref !== undefined && text(args.headSha) !== undefined) {
    throw refusal("headSha goes with a pull request number, not with ref", "/headSha");
  }
  const place = only(args, ["platform", "owner", "repo"]);
  const repository = repositoryName(args);
  const platform = text(args.platform) ?? "github";
  const at = ref === undefined ? `#${number}` : `@${ref}`;
  const scope = `${platform}:${repository.toLowerCase()}`;
  const minutes =
    typeof args.minutes === "number" && args.minutes > 0 ? args.minutes : DEFAULT_MINUTES;
  return {
    scope,
    key: `${scope}${at}`,
    label: sanitizeLine(`${repository}${at}`),
    tool: ref === undefined ? PULL_REQUEST_CHECKS : COMMIT_CHECKS,
    args: ref === undefined ? { ...place, number, ...only(args, ["headSha"]) } : { ...place, ref },
    minutes,
  };
}

/**
 * One spelling per repository, whether the owner came apart or inside `repo`.
 *
 * @param args - Arguments that passed the schema.
 * @returns {string} `owner/name`.
 */
function repositoryName(args: Readonly<Record<string, unknown>>): string {
  const repo = text(args.repo) ?? "";
  const owner = text(args.owner);
  return repo.includes("/") || owner === undefined ? repo : `${owner}/${repo}`;
}

/**
 * Pins a branch or tag to the commit the first read found, so a later push gets its own watch.
 *
 * @param target - The target as asked.
 * @param state - The first read.
 * @returns {WatchTarget} The target the watch follows.
 */
function pinned(target: WatchTarget, state: CheckState): WatchTarget {
  if (target.tool !== COMMIT_CHECKS || state.sha === undefined) return target;
  const ref = text(target.args.ref);
  const sha = sanitizeLine(state.sha);
  const label =
    ref === undefined || ref === state.sha ? target.label : `${target.label} (${sha.slice(0, 7)})`;
  return {
    ...target,
    key: `${target.scope}@${state.sha.toLowerCase()}`,
    label,
    args: { ...target.args, ref: state.sha },
  };
}

/**
 * An input refusal in the words every surface already uses.
 *
 * @param problem - What is wrong.
 * @param at - JSON pointer of the argument, empty for the call as a whole.
 * @returns {ToolInputError} The refusal.
 */
function refusal(problem: string, at: string): ToolInputError {
  const line = `Invalid arguments${at === "" ? "" : ` at ${at}`}: ${problem}`;
  return new ToolInputError([line], [{ line, at, problem }], WATCH_TOOL);
}

/** A queued message still belongs to the push that started the watch. */
function watchSubject(plan: Pick<WatchPlan, "args" | "label">): WatchSubject {
  const headSha = text(plan.args.headSha);
  return headSha === undefined ? { target: plan.label } : { target: plan.label, headSha };
}

/** Short SHA for the reader, full SHA for scripts. */
function watchLabel({ target, headSha }: WatchSubject): string {
  return headSha === undefined ? target : `${target} (${sanitizeLine(headSha).slice(0, 7)})`;
}

/**
 * Waits in steps of up to five minutes until the checks settle, time runs out or the session goes.
 *
 * @param read - One checks read with extra arguments, a wait or a cursor.
 * @param loop - The plan, and the signal the session aborts.
 * @returns {Promise<WatchReport | undefined>} The report to send, none once aborted.
 */
async function watchChecks(
  read: (extra: Readonly<Record<string, unknown>>) => Promise<ToolResult>,
  loop: Readonly<{ plan: WatchPlan; signal: AbortSignal }>,
): Promise<WatchReport | undefined> {
  const { plan, signal } = loop;
  const subject = watchSubject(plan);
  let failures = 0;
  let last: CheckState | undefined;
  while (!signal.aborted) {
    const startedAt = Date.now();
    const left = plan.until - startedAt;
    if (left <= 0) return timedOut(subject, last);
    const outcome = await readRound(read, left);
    if (signal.aborted) return undefined;
    let pause = MIN_ROUND_MS - (Date.now() - startedAt);
    if ("error" in outcome) {
      failures += 1;
      if (failures >= MAX_FAILURES) return failedReport(subject, outcome.error);
      pause = RETRY_MS;
    } else {
      failures = 0;
      last = outcome.state;
      if (last.settled) return settledReport(subject, last);
    }
    if (pause > 0) await pauseFor(pause, signal);
  }
  return undefined;
}

/**
 * Sleeps, waking early when the session goes.
 *
 * @param milliseconds - How long.
 * @param signal - The session's signal.
 * @returns {Promise<void>} Resolves either way.
 */
async function pauseFor(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * One wait, then the remaining pages once it settles, as a state or the error it ended on.
 *
 * @param read - The checks read.
 * @param left - Milliseconds the watch has left.
 * @returns {Promise<{ state: CheckState } | { error: unknown }>} What the reads gave.
 */
async function readRound(
  read: (extra: Readonly<Record<string, unknown>>) => Promise<ToolResult>,
  left: number,
): Promise<{ state: CheckState } | { error: unknown }> {
  const waitSeconds = Math.max(1, Math.min(STEP_SECONDS, Math.ceil(left / 1_000)));
  try {
    const first = checkState((await read({ waitSeconds })).details);
    return { state: first.settled ? await restOf(read, first) : first };
  } catch (error) {
    return { error };
  }
}

/**
 * Settlement covers every page, so the report reads every page too.
 *
 * @param read - The checks read.
 * @param first - The settled first page.
 * @returns {Promise<CheckState>} The state with the rows of every page.
 */
async function restOf(
  read: (extra: Readonly<Record<string, unknown>>) => Promise<ToolResult>,
  first: CheckState,
): Promise<CheckState> {
  let state = first;
  for (let page = 1; state.cursor !== undefined && page < MAX_PAGES; page += 1) {
    const next = checkState((await read({ cursor: state.cursor })).details);
    if (next.staleHead !== undefined) return { ...next, settled: false };
    state = { ...state, rows: [...state.rows, ...next.rows], more: next.more, cursor: next.cursor };
  }
  return state.rows.some((row) => row.conclusion === null) ? { ...state, settled: false } : state;
}

/**
 * The parts of a checks answer a watch reads; anything malformed reads as unsettled.
 *
 * @param details - `details` of a checks tool answer.
 * @returns {CheckState} The state.
 */
function checkState(details: unknown): CheckState {
  const answer = record(details);
  const result = record(answer.result);
  const rows = Array.isArray(result.items) ? result.items.map(checkRow) : [];
  const wait = record(result.wait);
  return {
    settled: wait.settled === true,
    rows,
    pending: Array.isArray(wait.pending)
      ? wait.pending.filter((name) => typeof name === "string")
      : [],
    more: text(result.nextCursor) !== undefined,
    cursor: text(result.nextCursor),
    staleHead: text(result.staleHead),
    sha: text(result.sha),
    platform: text(answer.platform) ?? "github",
  };
}

/**
 * One check row, cleaned for the model's context.
 *
 * @param item - A row of the checks page.
 * @returns {CheckRow} Its id, name, conclusion and URL.
 */
function checkRow(item: unknown): CheckRow {
  const row = record(item);
  const status = text(row.status);
  return {
    id: sanitizeLine(text(row.id) ?? ""),
    name: sanitizeLine(text(row.name) ?? "unnamed"),
    conclusion: status === "completed" ? sanitizeLine(text(row.conclusion) ?? "unknown") : null,
    url: sanitizeLine(text(row.url) ?? ""),
  };
}

/**
 * True when one page holds the whole set and every check on it concluded.
 *
 * @param state - The first read.
 * @returns {boolean} Whether there is nothing left to wait for.
 */
function concludedAlready(state: CheckState): boolean {
  if (state.more || state.rows.length === 0) return false;
  return state.rows.every((row) => row.conclusion !== null);
}

/**
 * The message for a set that concluded.
 *
 * @param subject - Which PR or commit finished.
 * @param state - The settled read.
 * @returns {WatchReport} The report.
 */
function settledReport(subject: WatchSubject, state: CheckState): WatchReport {
  const label = watchLabel(subject);
  if (state.rows.length === 0) {
    const text = `${WATCH_TOOL}: no check ran on ${label}; it looks like there's no CI for it.`;
    return { ...subject, outcome: "noChecks", failed: [], text };
  }
  const failed = state.rows.filter((row) => !PASSING.includes(row.conclusion));
  const lines =
    failed.length === 0
      ? [`${WATCH_TOOL}: checks on ${label} finished, all ${state.rows.length} without a failure.`]
      : [
          `${WATCH_TOOL}: checks on ${label} finished, ${failed.length} of ${state.rows.length} didn't pass:`,
          ...failed
            .slice(0, LISTED_FAILURES)
            .map((row) => `- ${row.name} (${row.id}): ${row.conclusion} ${row.url}`),
          ...(failed.length > LISTED_FAILURES
            ? [`- and ${failed.length - LISTED_FAILURES} more`]
            : []),
          "forges_ci_jobs_log reads a failed Actions job by its check id.",
        ];
  if (state.more) {
    lines.push(
      `Only the first ${state.rows.length} checks are counted; read the rest with a cursor.`,
    );
  }
  return {
    ...subject,
    outcome: failed.length > 0 ? "failed" : state.more ? "error" : "passed",
    failed,
    text: lines.join("\n"),
  };
}

/**
 * The message for a watch that ran out of minutes.
 *
 * @param subject - Which PR or commit we waited for.
 * @param last - The last read that got through, if any.
 * @returns {WatchReport} The report.
 */
function timedOut(subject: WatchSubject, last: CheckState | undefined): WatchReport {
  const label = watchLabel(subject);
  if (last?.staleHead !== undefined) {
    const head = sanitizeLine(last.staleHead);
    const text = `${WATCH_TOOL}: stopped watching checks on ${label} at its deadline: the pull request still points at ${head}, not at headSha. Call ${WATCH_TOOL} again with the same headSha to keep waiting; take ${head} only if that push isn't the latest.`;
    return { ...subject, outcome: "timedOut", failed: [], text };
  }
  if (last !== undefined && last.rows.length === 0) {
    const text = `${WATCH_TOOL}: no check showed up on ${label} before the deadline; maybe it has no CI.`;
    return { ...subject, outcome: "noChecks", failed: [], text };
  }
  const pending = last?.pending ?? [];
  const running =
    pending.length === 0
      ? ""
      : ` with ${pending.slice(0, LISTED_FAILURES).map(sanitizeLine).join(", ")} still running`;
  const text = `${WATCH_TOOL}: stopped watching checks on ${label} at its deadline${running}. Call ${WATCH_TOOL} again to keep waiting.`;
  return { ...subject, outcome: "timedOut", failed: [], text };
}

/**
 * The message for a watch whose reads kept failing.
 *
 * @param subject - Which PR or commit we tried to read.
 * @param error - The last failure.
 * @returns {WatchReport} The report.
 */
function failedReport(subject: WatchSubject, error: unknown): WatchReport {
  const label = watchLabel(subject);
  const reason = sanitizeLine(error instanceof Error ? error.message : String(error));
  const text = `${WATCH_TOOL}: stopped watching checks on ${label} after ${MAX_FAILURES} failed reads in a row: ${reason}`;
  return { ...subject, outcome: "error", failed: [], text };
}

/**
 * The answer when the checks were done before the watch began.
 *
 * @param target - The target.
 * @param state - The first read.
 * @returns {ToolResult<WatchAnswer>} The answer, with the report inside.
 */
function finishedAnswer(target: WatchTarget, state: CheckState): ToolResult<WatchAnswer> {
  const report = settledReport(watchSubject(target), state);
  return answer(report.text, {
    platform: state.platform,
    result: {
      target: target.label,
      watching: false,
      until: null,
      checks: state.rows.length,
      pending: [],
      report,
    },
  });
}

/**
 * The answer once the watch runs.
 *
 * @param plan - The watch.
 * @param state - The first read.
 * @returns {ToolResult<WatchAnswer>} The answer.
 */
function startedAnswer(plan: WatchPlan, state: CheckState): ToolResult<WatchAnswer> {
  const until = new Date(plan.until).toISOString();
  const running = state.rows.filter((row) => row.conclusion === null).length;
  const count =
    state.rows.length === 0
      ? "no check listed yet"
      : `${running} of ${state.rows.length} still running`;
  return answer(
    `Watching checks on ${plan.label} until ${until}, ${count}. A message arrives when they finish; carry on meanwhile.`,
    {
      platform: state.platform,
      result: {
        target: plan.label,
        watching: true,
        until,
        checks: state.rows.length,
        pending: state.rows.filter((row) => row.conclusion === null).map((row) => row.name),
        report: null,
      },
    },
  );
}

/**
 * Wraps a text and its details.
 *
 * @param line - What the model reads.
 * @param details - What scripts read.
 * @returns {ToolResult<WatchAnswer>} The result.
 */
function answer(line: string, details: WatchAnswer): ToolResult<WatchAnswer> {
  return { content: [{ type: "text", text: line }], details };
}

/**
 * The watches the session file still has open, last word per key.
 *
 * @param entries - The session's entries.
 * @returns {WatchPlan[]} The open plans.
 */
function openPlans(entries: readonly unknown[]): WatchPlan[] {
  const plans = new Map<string, WatchPlan>();
  for (const entry of entries) {
    const row = record(entry);
    if (row.type !== "custom" || row.customType !== WATCH_ENTRY) continue;
    const data = record(row.data);
    const key = text(data.key);
    if (key === undefined) continue;
    if (data.done === true) plans.delete(key);
    else {
      const plan = savedPlan(key, data);
      if (plan !== undefined) plans.set(key, plan);
    }
  }
  return [...plans.values()];
}

/**
 * A plan read back from the session file, or nothing when it doesn't hold together.
 *
 * @param key - The plan's key.
 * @param data - The entry's data.
 * @returns {WatchPlan | undefined} The plan.
 */
function savedPlan(key: string, data: Readonly<Record<string, unknown>>): WatchPlan | undefined {
  const label = text(data.label);
  const tool =
    data.tool === PULL_REQUEST_CHECKS || data.tool === COMMIT_CHECKS ? data.tool : undefined;
  const args = typeof data.args === "object" && data.args !== null ? record(data.args) : undefined;
  if (label === undefined || tool === undefined || args === undefined) return undefined;
  if (typeof data.until !== "number" || !Number.isFinite(data.until)) return undefined;
  return { key, label: sanitizeLine(label), tool, args, until: data.until };
}

/**
 * A value's own fields, or none.
 *
 * @param value - Anything.
 * @returns {Readonly<Record<string, unknown>>} Its fields.
 */
function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : {};
}

/**
 * A non-empty string, or nothing.
 *
 * @param value - Anything.
 * @returns {string | undefined} The string.
 */
function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * The listed fields that are present.
 *
 * @param args - Arguments.
 * @param keys - Fields to keep.
 * @returns {Record<string, unknown>} The kept fields.
 */
function only(
  args: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(
    keys.flatMap((key) => (args[key] === undefined ? [] : [[key, args[key]]])),
  );
}
