import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { FetchError } from "../src/errors.ts";
import { GitHubProvider } from "../src/providers/github.ts";
import { GiteaProvider } from "../src/providers/gitea.ts";
import { GitLabProvider } from "../src/providers/gitlab.ts";

const mocks = vi.hoisted(() => ({ client: vi.fn(), rawFetch: vi.fn() }));
vi.mock("../src/http.ts", () => ({
  toFetchError: (error: unknown) => error,
  forgeFetch: vi.fn(),
  credentialScope: () => "test-scope",
  createForgeClient: () => mocks.client,
  rawFetch: mocks.rawFetch,
  FetchError,
}));

const body = `${"Review context\n".repeat(20)}Add the confirmation description to the example.`;
const rawReview = {
  id: 123,
  state: "APPROVED",
  body,
  user: { login: "reviewer" },
  commit_id: "abc123",
  submitted_at: "2026-09-20T19:00:00Z",
  html_url: "https://example.com/owner/repo/pull/5#pullrequestreview-123",
};

beforeEach(() => vi.resetAllMocks());

function missingReview() {
  const error = new FetchError("Not Found");
  Object.defineProperty(error, "status", { value: 404 });
  return error;
}

describe.each([
  ["github", GitHubProvider],
  ["gitea", GiteaProvider],
] as const)("%s single review", (platform, Constructor) => {
  const pull = { owner: "owner", repo: "repo", number: 5 };

  beforeEach(() => {
    mocks.rawFetch.mockResolvedValue({ data: [], headers: new Headers({ "x-total-count": "0" }) });
  });

  it("submits an approval rather than saving a pending review", async () => {
    mocks.client.mockResolvedValue({ ...rawReview, body: "" });
    const result = await new Constructor({ token: "t" }).pullRequests.createReview(pull, {
      event: "approve",
    });
    expect(result).toMatchObject({ id: "123", state: "approved", revision: "abc123" });
    expect(mocks.client.mock.calls).toEqual([
      [
        "/repos/owner/repo/pulls/5/reviews",
        {
          method: "POST",
          body: { event: platform === "github" ? "APPROVE" : "APPROVED" },
        },
      ],
    ]);
  });

  it("sends both sides of the diff with one verdict", async () => {
    const comments = [
      { path: "a.ts", line: 7, body: "Keep this.", side: "left" as const },
      { path: "a.ts", line: 9, body: "Remove this." },
    ];
    mocks.client.mockResolvedValue({ ...rawReview, state: "CHANGES_REQUESTED" });
    const review = await new Constructor({ token: "t" }).pullRequests.createReview(pull, {
      event: "request_changes",
      body,
      comments,
    });
    expect(review.state).toBe("changes_requested");
    expect(mocks.client.mock.calls).toEqual([
      [
        "/repos/owner/repo/pulls/5/reviews",
        {
          method: "POST",
          body: {
            event: "REQUEST_CHANGES",
            body,
            comments:
              platform === "github"
                ? [
                    { path: "a.ts", line: 7, side: "LEFT", body: "Keep this." },
                    { path: "a.ts", line: 9, side: "RIGHT", body: "Remove this." },
                  ]
                : [
                    { path: "a.ts", old_position: 7, body: "Keep this." },
                    { path: "a.ts", new_position: 9, body: "Remove this." },
                  ],
          },
        },
      ],
    ]);
  });

  it("keeps a range intact or refuses it before posting", async () => {
    mocks.client.mockResolvedValue({ ...rawReview, state: "COMMENTED" });
    const review = new Constructor({ token: "t" }).pullRequests.createReview(pull, {
      event: "comment",
      body,
      comments: [{ path: "a.ts", startLine: 3, line: 5, side: "left", body }],
    });
    if (platform === "gitea") {
      await expect(review).rejects.toMatchObject({ status: 501 });
      expect(mocks.client).not.toHaveBeenCalled();
      return;
    }
    await expect(review).resolves.toMatchObject({ state: "commented" });
    expect(mocks.client).toHaveBeenCalledWith("/repos/owner/repo/pulls/5/reviews", {
      method: "POST",
      body: {
        event: "COMMENT",
        body,
        comments: [
          { path: "a.ts", start_line: 3, start_side: "LEFT", line: 5, side: "LEFT", body },
        ],
      },
    });
  });

  it("rejects a bad verdict or a misplaced comment before posting", async () => {
    const provider = new Constructor({ token: "t" });
    const comment = { path: "a.ts", line: 1, body };
    for (const input of [
      { event: "pending" },
      { event: "request_changes", body: " " },
      { event: "comment", comments: [comment] },
      ...[
        { line: 0 },
        { line: 2.5 },
        { side: "other" },
        { startLine: 1 },
        { path: "" },
        { body: " " },
      ].map((change) => ({ event: "approve", comments: [{ ...comment, ...change }] })),
      { event: "approve", comments: Array.from({ length: 51 }, () => comment) },
    ]) {
      await expect(provider.pullRequests.createReview(pull, input as never)).rejects.toMatchObject({
        status: 400,
      });
    }
    expect(mocks.client).not.toHaveBeenCalled();
  });

  it("reads the complete review and refreshes a later dismissal", async () => {
    const provider = new Constructor({ token: "" });
    mocks.client.mockResolvedValueOnce(rawReview).mockResolvedValueOnce({
      ...rawReview,
      state: platform === "github" ? "DISMISSED" : "APPROVED",
      dismissed: true,
    });
    expect(
      await provider.pullRequests.getReview(
        { owner: "owner", repo: "repo", number: 5 },
        { reviewId: "123" },
      ),
    ).toEqual({
      id: "123",
      state: "approved",
      body,
      author: { login: "reviewer" },
      revision: "abc123",
      submittedAt: rawReview.submitted_at,
      url: rawReview.html_url,
    });
    expect(
      (
        await provider.pullRequests.getReview(
          { owner: "owner", repo: "repo", number: 5 },
          { reviewId: "123" },
        )
      ).state,
    ).toBe("dismissed");
    expect(mocks.client).toHaveBeenCalledTimes(2);
    expect(mocks.client).toHaveBeenCalledWith("/repos/owner/repo/pulls/5/reviews/123");
  });

  it("encodes each path segment", async () => {
    mocks.client.mockResolvedValue(rawReview);
    await new Constructor({ token: "" }).pullRequests.getReview(
      { owner: "owner", repo: "repo", number: 5 },
      { reviewId: "123?x=1" },
    );
    expect(mocks.client).toHaveBeenCalledWith("/repos/owner/repo/pulls/5/reviews/123%3Fx%3D1");
  });

  it("normalizes a missing review without returning an empty one", async () => {
    mocks.client.mockRejectedValue(missingReview());
    await expect(
      new Constructor({ token: "" }).pullRequests.getReview(
        { owner: "owner", repo: "repo", number: 5 },
        { reviewId: "123" },
      ),
    ).rejects.toMatchObject({ status: 404, platform });
  });

  it("rejects unanswered review requests instead of substituting a review", async () => {
    mocks.client.mockResolvedValue({ ...rawReview, state: "REQUEST_REVIEW" });
    await expect(
      new Constructor({ token: "" }).pullRequests.getReview(
        { owner: "owner", repo: "repo", number: 5 },
        { reviewId: "123" },
      ),
    ).rejects.toMatchObject({ status: 501, platform });
  });
});

it("refuses to submit if Gitea omits the review list", async () => {
  mocks.rawFetch.mockResolvedValue({ headers: new Headers() });
  const provider = new GiteaProvider({ token: "t" });
  await expect(
    provider.pullRequests.createReview(
      { owner: "owner", repo: "repo", number: 5 },
      { event: "approve" },
    ),
  ).rejects.toThrow("check for drafts");
  expect(mocks.client).not.toHaveBeenCalled();
});

it("stops a Gitea approval before it publishes drafts on a later page", async () => {
  const headers = new Headers({ "x-total-count": "2" });
  mocks.rawFetch.mockResolvedValueOnce({ data: [], headers }).mockResolvedValueOnce({
    data: [{ state: "PENDING", user: { id: 8 } }],
    headers,
  });
  mocks.client.mockResolvedValueOnce({ max_response_items: 1 }).mockResolvedValueOnce({ id: 8 });
  const provider = new GiteaProvider({ token: "t" });
  await expect(
    provider.pullRequests.createReview(
      { owner: "owner", repo: "repo", number: 5 },
      { event: "approve" },
    ),
  ).rejects.toMatchObject({ status: 409 });
  expect(mocks.client.mock.calls).toEqual([["/settings/api"], ["/user"]]);
  expect(mocks.rawFetch).toHaveBeenLastCalledWith(mocks.client, {
    url: "/repos/owner/repo/pulls/5/reviews",
    query: { page: "2", limit: "50" },
  });
});

it("does not mistake another reviewer's draft for the Gitea admin's own", async () => {
  mocks.rawFetch.mockResolvedValue({
    data: [{ state: "PENDING", user: { id: 9 } }],
    headers: new Headers({ "x-total-count": "1" }),
  });
  mocks.client.mockResolvedValueOnce({ id: 8 }).mockResolvedValueOnce(rawReview);
  const provider = new GiteaProvider({ token: "t" });
  await expect(
    provider.pullRequests.createReview(
      { owner: "owner", repo: "repo", number: 5 },
      { event: "approve" },
    ),
  ).resolves.toMatchObject({ state: "approved" });
});

describe("GitLab review submission", () => {
  const pull = { owner: "owner", repo: "repo", number: 5 };
  it("returns the caller's approval even when someone else comes last", async () => {
    const user = { id: 8, username: "caller" };
    mocks.client
      .mockResolvedValueOnce({ id: 22 })
      .mockResolvedValueOnce(user)
      .mockResolvedValueOnce({
        approved_by: [
          { user, approved_at: rawReview.submitted_at },
          { user: { id: 9, username: "other" } },
        ],
      });
    const provider = new GitLabProvider({ token: "t" });
    await expect(
      provider.pullRequests.createReview(pull, { event: "approve" }),
    ).resolves.toMatchObject({
      state: "approved",
      id: "8",
      author: { login: "caller" },
      submittedAt: rawReview.submitted_at,
    });
    expect(mocks.client).toHaveBeenLastCalledWith("/projects/22/merge_requests/5/approve", {
      method: "POST",
    });
  });

  it("does not claim someone else's approval when the response omits ours", async () => {
    mocks.client
      .mockResolvedValueOnce({ id: 22 })
      .mockResolvedValueOnce({ id: 8 })
      .mockResolvedValueOnce({ approved_by: [{ user: { id: 9, username: "other" } }] });
    const provider = new GitLabProvider({ token: "t" });
    await expect(provider.pullRequests.createReview(pull, { event: "approve" })).rejects.toThrow(
      "Check the merge request before retrying",
    );
    expect(mocks.client).toHaveBeenCalledTimes(3);
  });

  it("never drops text or changes a verdict to make it fit an approval", async () => {
    const provider = new GitLabProvider({ token: "t" });
    for (const event of ["comment", "request_changes", "approve"] as const) {
      await expect(provider.pullRequests.createReview(pull, { event, body })).rejects.toMatchObject(
        { status: 501 },
      );
    }
    await expect(
      provider.pullRequests.createReview(pull, {
        event: "approve",
        comments: [{ path: "a.ts", line: 1, body }],
      }),
    ).rejects.toMatchObject({ status: 501 });
    expect(mocks.client).not.toHaveBeenCalled();
  });
});

describe.for([
  ["github", GitHubProvider, "PUT", { message: "Fixed in abc123.", event: "DISMISS" }],
  ["gitea", GiteaProvider, "POST", { message: "Fixed in abc123." }],
] as const)("%s review dismissal", ([platform, Constructor, method, body]) => {
  const pull = { owner: "owner", repo: "repo", number: 5 };

  it("dismisses the review and hands it back dismissed", async () => {
    mocks.client.mockResolvedValue({
      ...rawReview,
      state: platform === "github" ? "DISMISSED" : "REQUEST_CHANGES",
      dismissed: true,
    });

    const review = await new Constructor({ token: "t" }).pullRequests.dismissReview(pull, {
      reviewId: "123",
      message: "Fixed in abc123.",
    });

    expect(review).toMatchObject({ id: "123", state: "dismissed", author: { login: "reviewer" } });
    expect(mocks.client.mock.calls).toEqual([
      ["/repos/owner/repo/pulls/5/reviews/123/dismissals", { method, body }],
    ]);
  });

  it("encodes the review id as one path segment", async () => {
    mocks.client.mockResolvedValue({ ...rawReview, state: "DISMISSED", dismissed: true });
    await new Constructor({ token: "t" }).pullRequests.dismissReview(pull, {
      reviewId: "123?x=1",
      message: "Fixed.",
    });
    expect(mocks.client.mock.calls[0]?.[0]).toBe(
      "/repos/owner/repo/pulls/5/reviews/123%3Fx%3D1/dismissals",
    );
  });

  it.each([
    [{ reviewId: " ", message: "Fixed." }, "Review id must not be empty"],
    [{ reviewId: "123", message: " \n" }, "A dismissal needs a message"],
  ])("refuses %j before any request", async (input, message) => {
    await expect(
      new Constructor({ token: "t" }).pullRequests.dismissReview(pull, input),
    ).rejects.toMatchObject({ status: 400, platform, message: expect.stringContaining(message) });
    expect(mocks.client).not.toHaveBeenCalled();
  });

  it("passes a missing review on as not found", async () => {
    mocks.client.mockRejectedValue(missingReview());
    mocks.rawFetch.mockResolvedValue({ headers: new Headers({ "x-github-request-id": "1" }) });
    await expect(
      new Constructor({ token: "t" }).pullRequests.dismissReview(pull, {
        reviewId: "123",
        message: "Fixed.",
      }),
    ).rejects.toMatchObject({ status: 404, platform });
  });
});

it("reports GitBucket's missing dismissal route as unsupported", async () => {
  mocks.client.mockRejectedValue(missingReview());
  mocks.rawFetch.mockResolvedValue({ headers: new Headers() });
  const provider = new GitHubProvider({ token: "t", baseURL: "https://gitbucket.example/api/v3" });
  await expect(
    provider.pullRequests.dismissReview(
      { owner: "owner", repo: "repo", number: 5 },
      { reviewId: "123", message: "Fixed." },
    ),
  ).rejects.toMatchObject({ status: 501, platform: "github" });
});

it("has no GitLab review to dismiss", async () => {
  await expect(
    new GitLabProvider({ token: "t" }).pullRequests.dismissReview(
      { owner: "owner", repo: "repo", number: 5 },
      { reviewId: "123", message: "Fixed." },
    ),
  ).rejects.toMatchObject({ status: 501, platform: "gitlab" });
  expect(mocks.client).not.toHaveBeenCalled();
});

it("reports GitBucket's missing reviews list as unsupported", async () => {
  mocks.rawFetch
    .mockRejectedValueOnce(missingReview())
    .mockResolvedValue({ headers: new Headers() });
  const provider = new GitHubProvider({ token: "", baseURL: "https://gitbucket.example/api/v3" });
  await expect(
    provider.pullRequests.listReviews({ owner: "owner", repo: "repo", number: 5 }),
  ).rejects.toMatchObject({
    status: 501,
    platform: "github",
    message: "Pull request reviews are not supported by this GitHub-compatible host",
  });
});

it("reports GitBucket's missing reviews route as unsupported", async () => {
  mocks.client.mockRejectedValue(missingReview());
  mocks.rawFetch.mockResolvedValue({ headers: new Headers() });
  const provider = new GitHubProvider({ token: "", baseURL: "https://gitbucket.example/api/v3" });
  await expect(
    provider.pullRequests.getReview(
      { owner: "owner", repo: "repo", number: 5 },
      { reviewId: "123" },
    ),
  ).rejects.toMatchObject({
    status: 501,
    platform: "github",
  });
});

it("does not mistake a GitLab reviewer user id for a review id", async () => {
  await expect(
    new GitLabProvider({ token: "" }).pullRequests.getReview(
      { owner: "owner", repo: "repo", number: 5 },
      { reviewId: "123" },
    ),
  ).rejects.toMatchObject({ status: 501, platform: "gitlab" });
  expect(mocks.client).not.toHaveBeenCalled();
});
