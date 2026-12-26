import { describe, expect, it, vi } from "vite-plus/test";
import { createProvider } from "../src/index.ts";

const repo = { owner: "org", repo: "demo" };
const actions = "/repos/org/demo/actions";
const job = {
  id: 81,
  run_id: 17,
  run_attempt: 1,
  name: "test",
  status: "completed",
  conclusion: "failure",
  started_at: null,
  completed_at: null,
  html_url: "https://github.com/org/demo/actions/runs/17/job/81",
};

describe("GitHub Actions reruns", () => {
  it("returns the original run on an empty 201 and finds the replacement by its new job id", async () => {
    const requests: string[] = [];
    const github = await createProvider("github", {
      token: "test",
      fetch: async (input, init) => {
        const path = new URL(input).pathname;
        requests.push(`${init?.method ?? "GET"} ${path}`);
        if (path === `${actions}/jobs/81`) return Response.json(job);
        if (path === `${actions}/jobs/81/rerun`) return new Response(null, { status: 201 });
        return Response.json({
          total_count: 1,
          jobs: [{ ...job, id: 92, run_attempt: 2, status: "queued", conclusion: null }],
        });
      },
    });
    const receipt = await github.ciRuns.rerunJob(repo, { jobId: "81" });
    expect(receipt).toEqual({ jobId: "81", runId: "17", accepted: true });
    const latest = await github.ciRuns.listJobs(repo, { runId: receipt.runId });
    expect(latest.items).toMatchObject([
      { id: "92", attempt: 2, status: "queued", conclusion: null },
    ]);
    expect(requests).toEqual([
      `GET ${actions}/jobs/81`,
      `POST ${actions}/jobs/81/rerun`,
      `GET ${actions}/runs/17/jobs`,
    ]);
  });

  it.each([403, 503])("never replays a POST after HTTP %i", async (status) => {
    const fetch = vi.fn(async (input: string) =>
      new URL(input).pathname.endsWith("/rerun")
        ? Response.json({ message: "Rerun unavailable" }, { status })
        : Response.json(job),
    );
    const github = await createProvider("github", { token: "test", fetch });
    await expect(github.ciRuns.rerunJob(repo, { jobId: "81" })).rejects.toMatchObject({
      status,
      platform: "github",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("stops before the POST if the caller cancelled during the lookup", async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () => {
      controller.abort();
      return Response.json(job);
    });
    const github = await createProvider("github", { token: "test", fetch });
    const request = { jobId: "81", signal: controller.signal };
    await expect(github.ciRuns.rerunJob(repo, request)).rejects.toThrow(/abort/i);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["lookup", "check run", "rerun"])("interrupts a pending %s request", async (stage) => {
    const controller = new AbortController();
    const stopped = vi.fn();
    const github = await createProvider("github", {
      token: "test",
      fetch: async (input, init) => {
        if (new URL(input).pathname === `${actions}/jobs/81` && stage !== "lookup") {
          return stage === "rerun" ? Response.json(job) : new Response(null, { status: 404 });
        }
        init?.signal?.addEventListener("abort", stopped, { once: true });
        controller.abort();
        init?.signal?.throwIfAborted();
        return new Response(null, { status: 201 });
      },
    });

    const request = { jobId: "81", signal: controller.signal };
    const pending = github.ciRuns.rerunJob(repo, request);
    await expect(pending).rejects.toThrow(/abort/i);
    if (stage === "rerun") {
      await expect(pending).rejects.toThrow("GitHub may have accepted the rerun. Check run 17");
    } else {
      await expect(pending).rejects.not.toThrow("may have accepted");
    }
    expect(stopped).toHaveBeenCalledOnce();
  });

  it("does not treat an unrelated 200 as acceptance", async () => {
    const github = await createProvider("github", {
      token: "test",
      fetch: async () => Response.json(job),
    });
    await expect(github.ciRuns.rerunJob(repo, { jobId: "81" })).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining("Check run 17 before retrying"),
    });
  });

  it("does not start a job when the lookup identifies a different one", async () => {
    const fetch = vi.fn(async () => Response.json(job));
    const github = await createProvider("github", { token: "test", fetch });
    await expect(github.ciRuns.rerunJob(repo, { jobId: "82" })).rejects.toMatchObject({
      status: 502,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps each page on the requested attempt, including jobs without run_attempt", async () => {
    const path = `${actions}/runs/17/attempts/1/jobs`;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname !== path || url.searchParams.get("per_page") !== "1") {
        return new Response(null, { status: 404 });
      }
      if (url.searchParams.get("page") === "2") {
        return Response.json({
          total_count: 2,
          jobs: [{ ...job, id: 83, run_attempt: undefined }],
        });
      }
      return Response.json(
        { total_count: 2, jobs: [job] },
        {
          headers: { link: `<https://api.github.com${path}?per_page=1&page=2>; rel="next"` },
        },
      );
    });
    const github = await createProvider("github", { token: "", fetch });
    const options = { runId: "17", attempt: 1, perPage: 1 };
    const first = await github.ciRuns.listJobs(repo, options);
    expect(first.items).toMatchObject([{ id: "81", attempt: 1, conclusion: "failure" }]);
    expect(first.nextCursor).toBeDefined();
    const next = { ...options, cursor: first.nextCursor };
    for (const attempt of [2, undefined]) {
      await expect(github.ciRuns.listJobs(repo, { ...next, attempt })).rejects.toMatchObject({
        status: 400,
      });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    const second = await github.ciRuns.listJobs(repo, next);
    expect(second.items.map((row) => row.id)).toEqual(["83"]);
    expect(second.items[0]).not.toHaveProperty("attempt");
    expect(second.totalCount).toBe(2);
    expect(second.nextCursor).toBeUndefined();
  });

  it("refuses malformed targets, anonymous writes and unsupported attempts before I/O", async () => {
    const fetch = vi.fn();
    const github = await createProvider("github", { token: "", fetch });
    for (const jobId of ["0", "1/../2", "1?debug=true"]) {
      await expect(github.ciRuns.rerunJob(repo, { jobId })).rejects.toMatchObject({ status: 400 });
    }
    await expect(github.ciRuns.rerunJob(repo, { jobId: "81" })).rejects.toMatchObject({
      status: 401,
    });
    for (const attempt of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(github.ciRuns.listJobs(repo, { runId: "17", attempt })).rejects.toMatchObject({
        status: 400,
      });
    }
    const gitlab = await createProvider("gitlab", { token: "test", fetch });
    await expect(gitlab.ciRuns.rerunJob(repo, { jobId: "81" })).rejects.toMatchObject({
      status: 501,
    });
    await expect(gitlab.ciRuns.listJobs(repo, { runId: "17", attempt: 1 })).rejects.toMatchObject({
      status: 501,
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});
