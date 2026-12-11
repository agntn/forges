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
