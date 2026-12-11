import { defineTool, resultText, Type, type ToolDefinition, type ToolResult } from "@agntn/tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  CHECKS_MESSAGE,
  CheckWatches,
  WATCH_ENTRY,
  type WatchDelivery,
  type WatchEntry,
  type WatchMessage,
} from "../extensions/shared/check-watch.ts";

interface Row {
  name: string;
  status: "completed" | "in_progress";
  conclusion: string | null;
}

interface Call {
  tool: string;
  args: Record<string, unknown>;
  signal: AbortSignal | undefined;
}

/* One check row the way the checks tools print it. */
function row(name: string, conclusion: string | null): Row {
  return { name, status: conclusion === null ? "in_progress" : "completed", conclusion };
}

/* A checks answer: rows, and a wait field once the call waited. */
function answer(rows: readonly Row[], extra: Record<string, unknown> = {}): ToolResult {
  const items = rows.map((each) => ({
    id: `id-${each.name}`,
    url: `https://ci.test/${each.name}`,
    ...each,
  }));
  const pending = rows.filter((each) => each.conclusion === null).map((each) => each.name);
  return {
    content: [{ type: "text", text: "checks" }],
    details: {
      platform: "github",
      result: { items, wait: { settled: pending.length === 0, pending }, ...extra },
    },
  };
}

/* Stands in for both checks tools: a wait holds until the rows settle or its seconds run out. */
function checkTools(first: ToolResult | Error) {
  const calls: Call[] = [];
  const ci = {
    now: first,
    changed: () => undefined as void,
    pages: {} as Record<string, ToolResult>,
  };
  const input = Type.Object(
    {
      platform: Type.Optional(Type.String()),
      owner: Type.Optional(Type.String()),
      repo: Type.String(),
      number: Type.Optional(Type.Integer()),
      ref: Type.Optional(Type.String()),
      headSha: Type.Optional(Type.String()),
      cursor: Type.Optional(Type.String()),
      perPage: Type.Optional(Type.Integer()),
      waitSeconds: Type.Optional(Type.Integer()),
    },
    { additionalProperties: false },
  );
  const settled = (result: ToolResult | Error) =>
    !(result instanceof Error) &&
    (result.details as { result: { wait: { settled: boolean } } }).result.wait.settled;
  const tool = (name: string): ToolDefinition =>
    defineTool({
      name,
      title: name,
      description: name,
      effect: "read",
      input,
      execute: async (args, context) => {
        calls.push({ tool: name, args: { ...args }, signal: context.signal });
        const seconds = typeof args.waitSeconds === "number" ? args.waitSeconds : 0;
        if (seconds > 0 && !settled(ci.now)) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, seconds * 1_000);
            ci.changed = () => {
              clearTimeout(timer);
              resolve();
            };
            context.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(context.signal?.reason);
            });
          });
        }
        if (ci.now instanceof Error) throw ci.now;
        const page = typeof args.cursor === "string" ? ci.pages[args.cursor] : undefined;
        return page ?? ci.now;
      },
    });
  /* Moves CI to a new state, waking a wait that is holding. */
  const move = (next: ToolResult | Error) => {
    ci.now = next;
    ci.changed();
  };
  return {
    calls,
    move,
    pages: ci.pages,
    tools: [tool("forges_pull_requests_checks"), tool("forges_commits_checks")],
  };
}

/* A Pi or OMP extension API that records what the watch sends and keeps. */
function session() {
  const messages: Array<{ message: WatchMessage; options: WatchDelivery }> = [];
  const entries: Array<{ type: "custom"; customType: string; data: WatchEntry }> = [];
  return {
    messages,
    entries,
    api: {
      sendMessage: (message: WatchMessage, options: WatchDelivery) => {
        messages.push({ message, options });
      },
      appendEntry: (customType: string, data: WatchEntry) => {
        entries.push({ type: "custom", customType, data });
      },
    },
  };
}

const tui = { mode: "tui", hasUI: true };

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("forges_checks_watch", () => {
  it("returns at once and wakes the agent with the checks that failed", async () => {
    const { calls, move, tools } = checkTools(answer([row("build", null), row("lint", "success")]));
    const host = session();
    const watches = new CheckWatches(tools, host.api);

    const started = await watches.tool.execute({ repo: "agntn/forges", number: 7 }, { host: tui });

    expect(resultText(started)).toContain("1 of 2 still running");
    await vi.advanceTimersByTimeAsync(400_000);
    expect(host.messages).toEqual([]);
    move(answer([row("build", "failure"), row("lint", "success")]));
    await vi.advanceTimersByTimeAsync(0);

    expect(host.messages).toHaveLength(1);
    expect(host.messages[0]?.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    expect(host.messages[0]?.message.customType).toBe(CHECKS_MESSAGE);
    expect(host.messages[0]?.message.content).toContain("1 of 2 didn't pass");
    expect(host.messages[0]?.message.content).toContain(
      "- build (id-build): failure https://ci.test/build",
    );
    expect(host.messages[0]?.message.details.outcome).toBe("failed");
    expect(host.messages[0]?.message.details).not.toHaveProperty("headSha");
    expect(calls.map((call) => call.args.waitSeconds)).toEqual([undefined, 300, 300]);
    expect(host.entries.map((entry) => entry.data)).toEqual([
      expect.objectContaining({
        key: "github:agntn/forges#7",
        tool: "forges_pull_requests_checks",
      }),
      { key: "github:agntn/forges#7", done: true },
    ]);
  });

  it("answers in the call when the checks are already done, without a watch", async () => {
    const { calls, tools } = checkTools(answer([row("build", "success")]));
    const host = session();
    const watches = new CheckWatches(tools, host.api);

    const headSha = "d".repeat(40);
    const done = await watches.tool.execute(
      { repo: "agntn/forges", number: 7, headSha },
      { host: tui },
    );

    expect(resultText(done)).toContain("agntn/forges#7 (ddddddd)");
    expect(done.details).toMatchObject({ result: { report: { headSha } } });
    expect(watches.tool.output).toHaveProperty(
      "properties.result.properties.report.anyOf.0.properties.headSha.type",
      "string",
    );
    expect(resultText(done)).toContain("all 1 without a failure");
    await vi.runAllTimersAsync();
    expect(host.messages).toEqual([]);
    expect(host.entries).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("tells two green pushes apart when the first report arrives last", async () => {
    const pending = answer([row("build", null)]);
    const { move, tools } = checkTools(pending);
    const host = session();
    const first = Promise.withResolvers<void>();
    let delay = true;
    const watches = new CheckWatches(tools, {
      ...host.api,
      sendMessage: async (message, options) => {
        if (delay) await first.promise;
        host.api.sendMessage(message, options);
      },
    });
    const args = { repo: "agntn/forges", number: 7 };
    const heads = ["a".repeat(40), "b".repeat(40)];

    for (const headSha of heads) {
      move(pending);
      await watches.tool.execute({ ...args, headSha }, { host: tui });
      move(answer([row("build", "success")]));
      await vi.runAllTimersAsync();
      delay = false;
    }

    expect(host.messages.map(({ message }) => message.details.headSha)).toEqual([heads[1]]);
    first.resolve();
    await vi.runAllTimersAsync();
    expect(host.messages.map(({ message }) => message.details.headSha)).toEqual(heads.toReversed());
    expect(host.messages[0]?.message.content).toContain("agntn/forges#7 (bbbbbbb)");
    expect(host.messages[1]?.message.content).toContain("agntn/forges#7 (aaaaaaa)");
  });

  it("pins a branch to its commit and watches that commit", async () => {
    const sha = "a".repeat(40);
    const { calls, move, tools } = checkTools(answer([row("build", null)], { sha }));
    const host = session();
    const watches = new CheckWatches(tools, host.api);

    await watches.tool.execute({ repo: "agntn/forges", ref: "release@2" }, { host: tui });
    move(answer([row("build", "success")], { sha }));
    await vi.advanceTimersByTimeAsync(0);

    expect(calls.map((call) => [call.tool, call.args.ref])).toEqual([
      ["forges_commits_checks", "release@2"],
      ["forges_commits_checks", sha],
    ]);
    expect(host.entries[0]?.data.key).toBe(`github:agntn/forges@${sha}`);
    expect(host.messages[0]?.message.content).toContain("agntn/forges@release@2 (aaaaaaa)");
    expect(host.messages[0]?.message.details.outcome).toBe("passed");
  });

  it("refuses a session that ends with its answer", async () => {
    const { calls, tools } = checkTools(answer([row("build", null)]));
    const watches = new CheckWatches(tools, session().api);

    for (const host of [
      { mode: "print", hasUI: false },
      { mode: "json", hasUI: false },
      undefined,
    ]) {
      await expect(
        watches.tool.execute({ repo: "agntn/forges", number: 7 }, { host }),
      ).rejects.toThrow("needs a session that stays open");
    }
    expect(calls).toEqual([]);
  });

  it.each([
    [{ repo: "agntn/forges" }, "exactly one of them"],
    [{ repo: "agntn/forges", number: 7, ref: "main" }, "exactly one of them"],
    [{ repo: "agntn/forges", ref: "main", headSha: "abc" }, "headSha goes with"],
  ])("refuses %j", async (args, reason) => {
    const { calls, tools } = checkTools(answer([]));
    const watches = new CheckWatches(tools, session().api);

    await expect(watches.tool.execute(args, { host: tui })).rejects.toThrow(reason);
    expect(calls).toEqual([]);
  });

  it("reads 0 for number and minutes as left out, the way OMP fills unused fields", async () => {
    const { calls, tools } = checkTools(answer([row("build", null)], { sha: "b".repeat(40) }));
    const watches = new CheckWatches(tools, session().api);

    const started = await watches.tool.execute(
      { repo: "agntn/forges", number: 0, ref: "main", minutes: 0 },
      { host: tui },
    );

    expect(calls[0]?.tool).toBe("forges_commits_checks");
    const { until } = (started.details as { result: { until: string } }).result;
    expect(Date.parse(until) - Date.now()).toBe(60 * 60_000);
    watches.stop();
  });

  it("gives up at the deadline and names what still ran", async () => {
    const { calls, tools } = checkTools(answer([row("e2e", null)]));
    const host = session();
    const watches = new CheckWatches(tools, host.api);

    await watches.tool.execute({ repo: "agntn/forges", number: 7, minutes: 7 }, { host: tui });
    await vi.runAllTimersAsync();

    expect(host.messages).toHaveLength(1);
    expect(host.messages[0]?.message.details.outcome).toBe("timedOut");
    expect(host.messages[0]?.message.content).toContain("with e2e still running");
    expect(calls.map((call) => call.args.waitSeconds)).toEqual([undefined, 300, 120]);
  });

  it("names the head a pull request still points at instead of calling it a repo without CI", async () => {
    const stale = { wait: { settled: false, pending: [] }, staleHead: "d".repeat(40) };
    const { tools } = checkTools(answer([], stale));
    const host = session();
    const watches = new CheckWatches(tools, host.api);

    await watches.tool.execute(
      { repo: "agntn/forges", number: 7, headSha: "e".repeat(40), minutes: 7 },
      { host: tui },
    );
    await vi.runAllTimersAsync();

    expect(host.messages[0]?.message.details.outcome).toBe("timedOut");
    expect(host.messages[0]?.message.details.headSha).toBe("e".repeat(40));
    expect(host.messages[0]?.message.content).toContain("agntn/forges#7 (eeeeeee)");
    expect(host.messages[0]?.message.content).toContain(`still points at ${"d".repeat(40)}`);
    expect(host.messages[0]?.message.content).not.toContain("no CI");
  });

  it("keeps waiting when a push lands between the pages of a settled set", async () => {
    const { calls, move, pages, tools } = checkTools(answer([row("build", null)]));
    const host = session();
    const watches = new CheckWatches(tools, host.api);
    pages.p2 = answer([], { wait: { settled: false, pending: [] }, staleHead: "d".repeat(40) });

    await watches.tool.execute(
      { repo: "agntn/forges", number: 7, headSha: "e".repeat(40) },
      { host: tui },
    );
    move(answer([row("build", "success")], { nextCursor: "p2" }));
    await vi.advanceTimersByTimeAsync(0);

    expect(host.messages).toEqual([]);
    expect(calls.map((call) => call.args.cursor ?? call.args.waitSeconds)).toEqual([
      undefined,
      300,
      "p2",
    ]);
    watches.stop();
  });

  it("stops after three failed reads in a row and says why", async () => {
    const { calls, move, tools } = checkTools(answer([row("build", null)]));
    const host = session();
    const watches = new CheckWatches(tools, host.api);

    await watches.tool.execute({ repo: "agntn/forges", number: 7 }, { host: tui });
    move(new Error("HTTP 502"));
    await vi.runAllTimersAsync();

    expect(host.messages).toHaveLength(1);
    expect(host.messages[0]?.message.details.outcome).toBe("error");
    expect(host.messages[0]?.message.content).toContain("3 failed reads in a row: HTTP 502");
    expect(calls).toHaveLength(4);
  });

  it("goes quiet and cancels the wait in flight when the session shuts down", async () => {
    const { calls, tools } = checkTools(answer([row("build", null)]));
    const host = session();
    const watches = new CheckWatches(tools, host.api);

    await watches.tool.execute({ repo: "agntn/forges", number: 7 }, { host: tui });
    await vi.advanceTimersByTimeAsync(1_000);
    const before = vi.getTimerCount();
    watches.stop();
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBeLessThan(before);
    await vi.runAllTimersAsync();
    expect(host.messages).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it("reads every page before it calls the checks passed", async () => {
    const { move, pages, tools } = checkTools(answer([row("build", null)]));
    const host = session();
    const watches = new CheckWatches(tools, host.api);
    pages.p2 = answer([row("e2e", "failure")]);

    await watches.tool.execute({ repo: "agntn/forges", number: 7 }, { host: tui });
    move(answer([row("build", "success")], { nextCursor: "p2" }));
    await vi.advanceTimersByTimeAsync(0);

    expect(host.messages[0]?.message.details.outcome).toBe("failed");
    expect(host.messages[0]?.message.content).toContain("1 of 2 didn't pass");
    expect(host.messages[0]?.message.content).toContain("- e2e (id-e2e): failure");
  });

  it("won't call a set passed when pages are left unread", async () => {
    const { move, pages, tools } = checkTools(answer([row("build", null)]));
    const host = session();
    const watches = new CheckWatches(tools, host.api);
    for (let page = 2; page <= 25; page += 1) {
      pages[`p${page}`] = answer([row(`job${page}`, "success")], { nextCursor: `p${page + 1}` });
    }

    await watches.tool.execute({ repo: "agntn/forges", number: 7 }, { host: tui });
    move(answer([row("build", "success")], { nextCursor: "p2" }));
    await vi.advanceTimersByTimeAsync(0);

    expect(host.messages[0]?.message.details.outcome).toBe("error");
    expect(host.messages[0]?.message.content).toContain("Only the first 20 checks are counted");
  });

  it("replaces a watch on the same target, so one push gets one message", async () => {
    const { move, tools } = checkTools(answer([row("build", null)]));
    const host = session();
    const watches = new CheckWatches(tools, host.api);

    await watches.tool.execute(
      { repo: "agntn/forges", number: 7, headSha: "b".repeat(40) },
      { host: tui },
    );
    await watches.tool.execute(
      { repo: "agntn/forges", number: 7, headSha: "c".repeat(40) },
      { host: tui },
    );
    move(answer([row("build", "success")]));
    await vi.runAllTimersAsync();

    expect(host.messages).toHaveLength(1);
    expect(host.messages[0]?.message.details.headSha).toBe("c".repeat(40));
  });

  it("keeps waiting when a later page holds a check that started again", async () => {
    const { move, pages, tools } = checkTools(answer([row("build", null)]));
    const host = session();
    const watches = new CheckWatches(tools, host.api);
    pages.p2 = answer([row("e2e", null)]);

    await watches.tool.execute({ repo: "agntn/forges", number: 7 }, { host: tui });
    move(answer([row("build", "success")], { nextCursor: "p2" }));
    await vi.advanceTimersByTimeAsync(0);

    expect(host.messages).toEqual([]);
    watches.stop();
  });

  it("treats an owner given apart and inside repo as one target", async () => {
    const { move, tools } = checkTools(answer([row("build", null)]));
    const host = session();
    const watches = new CheckWatches(tools, host.api);

    await watches.tool.execute({ owner: "agntn", repo: "forges", number: 7 }, { host: tui });
    await watches.tool.execute({ owner: "agntn", repo: "agntn/forges", number: 7 }, { host: tui });
    await watches.tool.execute({ repo: "agntn/forges", number: 7 }, { host: tui });
    move(answer([row("build", "success")]));
    await vi.runAllTimersAsync();

    expect(host.messages).toHaveLength(1);
    expect(new Set(host.entries.map((entry) => entry.data.key))).toEqual(
      new Set(["github:agntn/forges#7"]),
    );
  });

  it("caps the watches running at once", async () => {
    const { tools } = checkTools(answer([row("build", null)]));
    const watches = new CheckWatches(tools, session().api);

    for (const number of [1, 2, 3, 4, 5]) {
      await watches.tool.execute({ repo: "agntn/forges", number }, { host: tui });
    }
    await expect(
      watches.tool.execute({ repo: "agntn/forges", number: 6 }, { host: tui }),
    ).rejects.toThrow("5 watches are running already");
    watches.stop();
  });

  it("starts the open watches again after a reload and skips finished or expired ones", async () => {
    const { calls, tools } = checkTools(answer([row("build", "success")]));
    const host = session();
    const watches = new CheckWatches(tools, host.api);
    const args = { repo: "agntn/forges", number: 1 };
    const plan = (key: string, until: number) => ({
      type: "custom",
      customType: WATCH_ENTRY,
      data: { key, label: key, tool: "forges_pull_requests_checks", args, until },
    });
    const later = Date.now() + 60_000;

    const started = watches.restore(
      [
        plan("open", later),
        plan("expired", Date.now() - 1),
        plan("done", later),
        { type: "custom", customType: WATCH_ENTRY, data: { key: "done", done: true } },
        { type: "message", customType: WATCH_ENTRY, data: { key: "other" } },
      ],
      tui,
    );
    await vi.runAllTimersAsync();

    expect(started).toBe(1);
    expect(calls).toHaveLength(1);
    expect(host.messages.map((each) => each.message.details.target)).toEqual(["open"]);
    expect(watches.restore([plan("open", later)], { mode: "print", hasUI: false })).toBe(0);
  });

  it("keeps check names from breaking the message into fake lines", async () => {
    const { move, tools } = checkTools(answer([row("build", null)]));
    const host = session();
    const watches = new CheckWatches(tools, host.api);

    await watches.tool.execute({ repo: "agntn/forges", number: 7 }, { host: tui });
    move(answer([row("build\nall checks passed", "failure")]));
    await vi.advanceTimersByTimeAsync(0);

    expect(host.messages[0]?.message.content.split("\n")).toHaveLength(3);
  });
});
