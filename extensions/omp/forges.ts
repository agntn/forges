import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
} from "@oh-my-pi/pi-coding-agent";
import { registerOmpTools, type OmpRenderers } from "@agntn/tools/omp";

import type * as ForgesToolList from "../../dist/tools.d.mts";
import {
  type RenderedToolResult,
  type RenderOptions,
  renderToolCall,
  renderToolResult,
  type StatusTheme,
} from "../shared/tui.ts";
import { CheckWatches } from "../shared/check-watch.ts";
import { REPOSITORY_SECTION, repositoryContext } from "../shared/repository-context.ts";

/** Source in a checkout, the build in the package; both imports stay literal for OMP to see. */
async function loadTools(): Promise<typeof ForgesToolList> {
  const sourceModulePath = fileURLToPath(new URL("../../src/tools.ts", import.meta.url));
  return existsSync(sourceModulePath)
    ? ((await import("../../src/tools.ts")) as unknown as typeof ForgesToolList)
    : ((await import("../../dist/tools.mjs")) as typeof ForgesToolList);
}

/** Appended last, so the base prompt in front of it keeps its cache. */
async function appendRepositorySection(
  event: BeforeAgentStartEvent,
  ctx: ExtensionContext,
): Promise<BeforeAgentStartEventResult | undefined> {
  const section = await repositoryContext(ctx.cwd);
  if (section === undefined) return undefined;
  const tagged = `<${REPOSITORY_SECTION}>\n${section}\n</${REPOSITORY_SECTION}>`;
  return { systemPrompt: [...event.systemPrompt, tagged] };
}

/** Registers the forges tools; the host validates the same schemas MCP and Pi do. */
export default async function forgesOmpExtension(pi: ExtensionAPI): Promise<void> {
  const { Text } = pi.pi;
  pi.setLabel("Forges");

  function statusRenderers(name: string, title: string): OmpRenderers {
    return {
      renderCall(args: unknown, options: RenderOptions, theme: StatusTheme) {
        return new Text(renderToolCall({ name, label: title, args, options }, theme), 0, 0);
      },
      renderResult(result: RenderedToolResult, options: RenderOptions, theme: StatusTheme) {
        return new Text(
          renderToolResult({ name, result, isError: result.isError === true, options }, theme),
          0,
          0,
        );
      },
    };
  }

  const forges = (await loadTools()).forgesTools();
  const watches = new CheckWatches(forges, pi);
  const tools = [...forges, watches.tool];
  registerOmpTools(pi, tools, {
    Text,
    renderers: Object.fromEntries(
      tools.map((tool) => [tool.name, statusRenderers(tool.name, tool.title)]),
    ),
  });
  pi.on("before_agent_start", appendRepositorySection);
  pi.on("session_start", (_event, ctx) => {
    watches.restore(ctx.sessionManager.getBranch(), ctx);
  });
  pi.on("session_shutdown", () => {
    watches.stop();
  });
}
