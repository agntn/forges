import { FetchError, ForgesError, normalizeError, NotFoundError } from "../errors.ts";
import { type HttpClient, rawFetch } from "../http.ts";
import { paginationFromLink } from "../pagination.ts";
import type { BranchRequirements } from "../types.ts";

interface Protection {
  enabled?: boolean;
  required_status_checks?: {
    enforcement_level?: string;
    contexts?: string[];
    checks?: { context: string; app_id?: number | null }[];
  };
  required_pull_request_reviews?: { required_approving_review_count?: number };
}

interface Branch {
  name: string;
  protected: boolean;
  protection?: Protection;
}

interface Workflow {
  repository_id: number;
  path: string;
  ref?: string;
  sha?: string;
}

interface Rule {
  type: string;
  parameters?: {
    required_status_checks?: { context: string; integration_id?: number | null }[];
    required_approving_review_count?: number;
    workflows?: Workflow[];
  };
}

function invalid(field: string): never {
  throw new ForgesError(`GitHub returned invalid ${field} for the branch`, { status: 502 });
}

/** A 403 can also be a rate limit. */
function denied(error: unknown): boolean {
  const { status } = normalizeError(error, "github");
  return status === 403 || status === 404;
}

/** A generic 404 can hide protection from a non-admin. */
async function readProtection(client: HttpClient, url: string): Promise<Protection | undefined> {
  try {
    return await client<Protection>(url);
  } catch (error) {
    const body: unknown = error instanceof FetchError && error.status === 404 ? error.data : null;
    if (
      body &&
      typeof body === "object" &&
      "message" in body &&
      body.message === "Branch not protected"
    ) {
      return {};
    }
    if (denied(error)) return undefined;
    throw error;
  }
}

class Requirements {
  readonly checks = new Map<string, BranchRequirements["requiredChecks"][number]>();
  readonly workflows = new Map<string, BranchRequirements["requiredWorkflows"][number]>();
  readonly unavailable = new Set<BranchRequirements["unavailable"][number]>();
  approvals = 0;

  check(name: string, app?: number | null): void {
    if (!name || typeof name !== "string") invalid("check name");
    const appId = app == null || app === -1 ? null : String(app);
    this.checks.set(`${appId}:${name}`, { name, appId });
  }

  workflow({ repository_id: id, path, ref, sha }: Workflow): void {
    if (
      !Number.isSafeInteger(id) ||
      id < 1 ||
      !path ||
      typeof path !== "string" ||
      (ref !== undefined && typeof ref !== "string") ||
      (sha !== undefined && typeof sha !== "string")
    ) {
      invalid("workflow reference");
    }
    const file = { repositoryId: String(id), path, ref: ref ?? null, sha: sha ?? null };
    this.workflows.set(JSON.stringify(file), file);
  }

  reviews(count: number | undefined): void {
    if (count === undefined || !Number.isInteger(count) || count < 0) invalid("approval count");
    this.approvals = Math.max(this.approvals, count);
  }

  protection(source: Protection): void {
    const reviews = source.required_pull_request_reviews;
    if (reviews) {
      const count = reviews.required_approving_review_count;
      if (count === undefined) this.unavailable.add("branchProtection");
      else this.reviews(count);
    }
    const status = source.required_status_checks;
    if (!status || status.enforcement_level === "off") return;
    const detailed = new Set<string>();
    for (const check of status.checks ?? []) {
      this.check(check.context, check.app_id);
      detailed.add(check.context);
    }
    for (const context of status.contexts ?? []) {
      if (!detailed.has(context)) this.check(context);
    }
  }

  rule({ type, parameters }: Rule): void {
    if (type !== "pull_request" && type !== "required_status_checks" && type !== "workflows")
      return;
    if (parameters === undefined) {
      this.unavailable.add("rulesets");
    } else if (type === "pull_request") {
      this.reviews(parameters.required_approving_review_count);
    } else if (type === "workflows") {
      if (!Array.isArray(parameters.workflows)) invalid("required workflows");
      for (const workflow of parameters.workflows) this.workflow(workflow);
    } else {
      const checks = parameters.required_status_checks;
      if (!Array.isArray(checks)) invalid("required status checks");
      for (const check of checks) this.check(check.context, check.integration_id);
    }
  }

  /** Keep earlier pages if the caller loses access partway through. */
  async readRules(client: HttpClient, url: string): Promise<void> {
    let page = 1;
    for (;;) {
      const { data, headers } = await rawFetch<Rule[]>(client, {
        url,
        query: { page: String(page), per_page: "100" },
      });
      if (!Array.isArray(data)) invalid("rules");
      for (const rule of data) this.rule(rule);
      const { hasNextPage, nextPage } = paginationFromLink(headers);
      if (!hasNextPage) return;
      if (!nextPage || nextPage <= page) invalid("rules pagination");
      page = nextPage;
    }
  }

  result(branch: string): BranchRequirements {
    return {
      branch,
      requiredChecks: [...this.checks.values()],
      requiredWorkflows: [...this.workflows.values()],
      requiredApprovals: this.approvals || (this.unavailable.size ? null : 0),
      unavailable: [...this.unavailable],
    };
  }
}

/** Read the sources separately so a denied ruleset request can't hide classic protection. */
export async function readBranchRequirements(
  client: HttpClient,
  {
    route,
    branch,
    authenticated,
  }: Readonly<{ route: string; branch: string; authenticated: boolean }>,
): Promise<BranchRequirements> {
  const url = `${route}/branches/${branch}`;
  const summary = await client<Branch>(url);
  if (encodeURIComponent(summary.name) !== branch) {
    throw new NotFoundError("GitHub returned a different branch", { platform: "github" });
  }

  const requirements = new Requirements();
  if (summary.protection?.enabled ?? summary.protected) {
    const protection = authenticated
      ? await readProtection(client, `${url}/protection`)
      : undefined;
    if (!protection) requirements.unavailable.add("branchProtection");
    const visible = protection ?? summary.protection;
    if (visible) requirements.protection(visible);
  }
  try {
    await requirements.readRules(client, `${route}/rules/branches/${branch}`);
  } catch (error) {
    if (!denied(error)) throw error;
    requirements.unavailable.add("rulesets");
  }
  return requirements.result(summary.name);
}
