import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveToken } from "../src/auth.ts";

const TOKEN_VARIABLES = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_CONFIG_DIR",
  "GITLAB_TOKEN",
  "GL_TOKEN",
  "GITLAB_PAT",
  "GITLAB_ACCESS_TOKEN",
  "OAUTH_TOKEN",
  "GITEA_TOKEN",
  "BITBUCKET_TOKEN",
  "BITBUCKET_API_TOKEN",
  "BITBUCKET_EMAIL",
  "GITEE_TOKEN",
  "GITEE_ACCESS_TOKEN",
  "AZURE_DEVOPS_EXT_PAT",
  "AZURE_DEVOPS_EXT__DEFAULTS_ORGANIZATION",
  "AZURE_DEVOPS_EXT__CONFIG_DIR",
  "AZURE_DEVOPS_EXT_CONFIG_DIR",
  "CAFE_TOKEN",
  "CAFE_HOST",
  "CAFE_AUTH_FILE",
  "CAFE_CREDENTIAL_FILE",
  "PUSHIN_TOKEN",
  "PUSHIN_URL",
  "PUN_CONFIG_DIR",
  "SRHT_TOKEN",
  "CURSOR_AUTH_TOKEN",
  "CURSOR_API_KEY",
  "CURSOR_ORIGIN_ENDPOINT",
  "TANGLED_HANDLE",
  "TANGLED_PASSWORD",
  "TANGLED_PDS_URL",
];

let home: string;

/** Put a fake CLI on the PATH this test hands to the lookup. */
function cli(name: string, script: string): void {
  const path = join(home, "bin", name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

/** Write a CLI config under the test home. */
function config(path: string, content: string, directory = join(home, "config")): void {
  const file = join(directory, path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "forges-auth-"));
  mkdirSync(join(home, "bin"));
  for (const name of TOKEN_VARIABLES) vi.stubEnv(name, undefined);
  vi.stubEnv("PATH", join(home, "bin"));
  vi.stubEnv("XDG_CONFIG_HOME", join(home, "config"));
  vi.stubEnv("AZURE_CONFIG_DIR", join(home, "azure"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("resolveToken", () => {
  it("takes an explicit token, even an empty one", () => {
    vi.stubEnv("GH_TOKEN", "env-token");
    expect(resolveToken("github", { token: "" })).toEqual({
      token: "",
      source: "explicit",
      origin: "token",
    });
  });

  it("reads each platform's variables in order", () => {
    vi.stubEnv("GITHUB_TOKEN", "second");
    vi.stubEnv("GH_TOKEN", "first");
    vi.stubEnv("GL_TOKEN", "gitlab");
    vi.stubEnv("GITEA_TOKEN", "gitea");
    expect(resolveToken("github")).toEqual({ token: "first", source: "env", origin: "GH_TOKEN" });
    expect(resolveToken("gitlab")).toEqual({ token: "gitlab", source: "env", origin: "GL_TOKEN" });
    expect(resolveToken("gitea")).toEqual({ token: "gitea", source: "env", origin: "GITEA_TOKEN" });
  });

  it("asks gh for the host from baseURL", () => {
    cli("gh", 'echo "gho_$4"');
    expect(resolveToken("github", { baseURL: "https://ghe.example.com/api/v3" })).toEqual({
      token: "gho_ghe.example.com",
      source: "cli",
      origin: "gh",
    });
  });

  it("passes a login that starts with a dash as the value of --user", () => {
    cli("gh", 'echo "$5"');
    expect(resolveToken("github", { account: "-octocat" })?.token).toBe("--user=-octocat");
  });

  it("reads the active login's token from hosts.yml when gh is missing", () => {
    config(
      "gh/hosts.yml",
      [
        "github.com:",
        "    users:",
        "        octocat:",
        "            oauth_token: gho_octocat",
        "        hubot:",
        "            oauth_token: gho_hubot",
        "    git_protocol: https",
        "    oauth_token: gho_hubot",
        "    user: hubot",
        "",
      ].join("\n"),
    );
    expect(resolveToken("github")).toEqual({
      token: "gho_hubot",
      source: "config",
      origin: "gh hosts.yml",
    });
    expect(resolveToken("github", { account: "octocat" })?.token).toBe("gho_octocat");
  });

  it("keeps token variables away from glab, which would print one for any host", () => {
    vi.stubEnv("GITLAB_ACCESS_TOKEN", "glpat-from-env");
    cli("glab", 'echo "${GITLAB_ACCESS_TOKEN:-glpat-stored}"');
    expect(resolveToken("gitlab")).toEqual({
      token: "glpat-stored",
      source: "cli",
      origin: "glab",
    });
  });

  it("reads the tea login whose URL matches the host", () => {
    config(
      "tea/config.yml",
      [
        "logins:",
        "    - name: codeberg",
        "      url: https://codeberg.org",
        "      token: codeberg-token",
        "",
      ].join("\n"),
    );
    expect(resolveToken("gitea", { baseURL: "https://codeberg.org" })).toEqual({
      token: "codeberg-token",
      source: "config",
      origin: "tea config.yml",
    });
  });

  it("reads a Gitee token from GITEE_TOKEN before GITEE_ACCESS_TOKEN", () => {
    vi.stubEnv("GITEE_ACCESS_TOKEN", "access");
    expect(resolveToken("gitee")).toEqual({
      token: "access",
      source: "env",
      origin: "GITEE_ACCESS_TOKEN",
    });

    vi.stubEnv("GITEE_TOKEN", "primary");
    expect(resolveToken("gitee")).toMatchObject({ token: "primary", origin: "GITEE_TOKEN" });
  });

  /** PATH has no `cat`, so a builtin drains stdin. Otherwise the fake quits early and EPIPE wins. */
  it("reads a GitCafe token from CAFE_TOKEN, then from cafe's login helper", () => {
    cli("cafe", 'while read -r _; do :; done; printf "password=gct_cli\\n"');
    expect(resolveToken("gitcafe")).toEqual({ token: "gct_cli", source: "cli", origin: "cafe" });

    vi.stubEnv("CAFE_TOKEN", "gct_env");
    expect(resolveToken("gitcafe")).toEqual({
      token: "gct_env",
      source: "env",
      origin: "CAFE_TOKEN",
    });
  });

  it("reads a Pushin token from PUSHIN_TOKEN, then from the login pun saved", () => {
    config(
      "pun/hosts.json",
      JSON.stringify({ hosts: { "https://pushin.eu": { token: "pun_saved" } } }),
    );
    expect(resolveToken("pushin")).toEqual({
      token: "pun_saved",
      source: "config",
      origin: "pun hosts.json",
    });

    vi.stubEnv("PUSHIN_TOKEN", "pun_env");
    expect(resolveToken("pushin")).toEqual({
      token: "pun_env",
      source: "env",
      origin: "PUSHIN_TOKEN",
    });
  });

  it("prefers SRHT_TOKEN to the hut login for the selected instance", () => {
    vi.stubEnv("HOME", home);
    vi.stubEnv("APPDATA", join(home, "config"));
    config(
      "hut/config",
      "instance sr.ht {\n  access-token saved\n}\n",
      process.platform === "darwin" ? join(home, "Library", "Application Support") : undefined,
    );
    expect(resolveToken("sourcehut", { baseURL: "https://sr.ht" })).toEqual({
      token: "saved",
      source: "config",
      origin: "hut config",
    });
    expect(resolveToken("sourcehut", { baseURL: "https://other.example" })).toBeNull();

    vi.stubEnv("SRHT_TOKEN", "env-token");
    expect(resolveToken("sourcehut")).toEqual({
      token: "env-token",
      source: "env",
      origin: "SRHT_TOKEN",
    });
  });

  it("prefers an explicit Origin token, then CURSOR_AUTH_TOKEN, then the CLI login", () => {
    cli("origin", '[ "$*" = "auth token" ] && echo cli-token');
    expect(resolveToken("cursor-origin", { baseURL: "https://api.cursor.com" })).toEqual({
      token: "cli-token",
      source: "cli",
      origin: "origin",
    });
    expect(resolveToken("cursor-origin", { baseURL: "https://other.example" })).toBeNull();

    vi.stubEnv("CURSOR_AUTH_TOKEN", "env-token");
    expect(resolveToken("cursor-origin", { baseURL: "https://other.example" })).toBeNull();
    expect(resolveToken("cursor-origin")).toEqual({
      token: "env-token",
      source: "env",
      origin: "CURSOR_AUTH_TOKEN",
    });
    expect(resolveToken("cursor-origin", { token: "explicit-token" })).toMatchObject({
      token: "explicit-token",
      source: "explicit",
    });
  });

  it("reads a Tangled app password with the handle it signs in as", () => {
    expect(resolveToken("tangled")).toBeNull();

    vi.stubEnv("TANGLED_PASSWORD", "app-password");
    expect(resolveToken("tangled")).toBeNull();

    vi.stubEnv("TANGLED_HANDLE", "alice.tngl.sh");
    expect(resolveToken("tangled")).toEqual({
      token: "app-password",
      source: "env",
      origin: "TANGLED_PASSWORD",
      username: "alice.tngl.sh",
    });
    expect(resolveToken("tangled", { token: "explicit", username: "bob.tngl.sh" })).toEqual({
      token: "explicit",
      source: "explicit",
      origin: "token",
      username: "bob.tngl.sh",
    });
  });

  it("hands a Tangled app password without its handle on, so the provider can refuse it", () => {
    vi.stubEnv("TANGLED_HANDLE", "alice.tngl.sh");
    vi.stubEnv("TANGLED_PASSWORD", "app-password");

    expect(resolveToken("tangled", { token: "explicit" })).toEqual({
      token: "explicit",
      source: "explicit",
      origin: "token",
    });
    expect(resolveToken("tangled", { token: "" })).toEqual({
      token: "",
      source: "explicit",
      origin: "token",
    });
  });

  it("reads an Azure DevOps PAT with the organization it belongs to", () => {
    vi.stubEnv("AZURE_DEVOPS_EXT_PAT", "pat");
    vi.stubEnv("AZURE_DEVOPS_EXT__DEFAULTS_ORGANIZATION", "https://dev.azure.com/acme");

    expect(resolveToken("azure-devops")).toEqual({
      token: "pat",
      source: "env",
      origin: "AZURE_DEVOPS_EXT_PAT",
      username: "",
      organization: "https://dev.azure.com/acme",
    });
    expect(
      resolveToken("azure-devops", { baseURL: "https://other.visualstudio.com" })?.organization,
    ).toBe("https://other.visualstudio.com");
  });

  it("reads a Bitbucket access token, or an API token with the email it logs in with", () => {
    vi.stubEnv("BITBUCKET_API_TOKEN", "ATATT-api");
    expect(resolveToken("bitbucket")).toBeNull();

    vi.stubEnv("BITBUCKET_EMAIL", "ada@example.com");
    expect(resolveToken("bitbucket")).toEqual({
      token: "ATATT-api",
      source: "env",
      origin: "BITBUCKET_API_TOKEN",
      username: "ada@example.com",
    });

    vi.stubEnv("BITBUCKET_TOKEN", "ATCTT-access");
    expect(resolveToken("bitbucket")).toEqual({
      token: "ATCTT-access",
      source: "env",
      origin: "BITBUCKET_TOKEN",
    });
    expect(resolveToken("bitbucket", { token: "explicit", username: "bob@example.com" })).toEqual({
      token: "explicit",
      source: "explicit",
      origin: "token",
      username: "bob@example.com",
    });
  });

  it("answers null when nothing holds a token, and for a named login off GitHub", () => {
    cli("glab", "echo glpat-active");
    expect(resolveToken("github")).toBeNull();
    expect(resolveToken("gitlab", { account: "octocat" })).toBeNull();
  });
});
