// The entry of every agent executable: read one request on stdin, write one response on stdout.
// Stdout carries the response and nothing else; the exit status is 0 whenever a response was
// written, because a failure the user should read is in the response's message.

import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { cannotAnswer, serializeResponse, type AgentResponse } from "@mantra/contract";
import type { Provider } from "./provider.ts";
import { AnthropicProvider } from "./providers/anthropic.ts";
import { ClaudeCliProvider } from "./providers/claude-cli.ts";
import { recordingFromFile } from "./providers/recording.ts";
import { DEFAULT_BUDGET_MS, runAgent } from "./run.ts";
import type { AgentSpec } from "./spec.ts";
import { openReadTools, type ReadTools } from "./tools.ts";

export interface AgentArguments {
  provider: "claude-cli" | "anthropic-api" | "stub";
  model?: string;
  /** The project the user lets this agent read. Without it nothing is read. */
  project?: string;
  /** The `mantra` executable the reads run. */
  mantra?: string;
  tools?: "mcp" | "cli";
  budgetMs: number;
  /** The orchestrator's list; a single agent has none. */
  agents?: string[];
}

export class UsageError extends Error {}

const USAGE =
  "options: --provider claude-cli|anthropic-api|stub  --model NAME  --project DIR  --mantra PATH  --tools mcp|cli  --budget-seconds N";

/** Reads the command line, then the environment (`MANTRA_AGENT_*`). Unknown options are errors. */
export function parseArguments(argv: readonly string[], env: Record<string, string | undefined> = process.env): AgentArguments {
  const out: AgentArguments = {
    provider: (env.MANTRA_AGENT_PROVIDER as AgentArguments["provider"] | undefined) ?? "claude-cli",
    model: env.MANTRA_AGENT_MODEL,
    project: env.MANTRA_AGENT_PROJECT,
    mantra: env.MANTRA_CLI,
    budgetMs: DEFAULT_BUDGET_MS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    const value = argv[i + 1];
    const take = () => {
      if (value === undefined) throw new UsageError(`${flag} needs a value; ${USAGE}`);
      i += 1;
      return value;
    };
    if (flag === "--provider") out.provider = take() as AgentArguments["provider"];
    else if (flag === "--model") out.model = take();
    else if (flag === "--project") out.project = take();
    else if (flag === "--mantra") out.mantra = take();
    else if (flag === "--tools") out.tools = take() as "mcp" | "cli";
    else if (flag === "--agents") out.agents = take().split(",").map((s) => s.trim()).filter(Boolean);
    else if (flag === "--budget-seconds") {
      const seconds = Number(take());
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 290) throw new UsageError("--budget-seconds is a number in (0, 290]: the workspace stops an agent at 300 s");
      out.budgetMs = seconds * 1000;
    } else throw new UsageError(`unknown option '${flag}'; ${USAGE}`);
  }
  if (!["claude-cli", "anthropic-api", "stub"].includes(out.provider)) throw new UsageError(`unknown provider '${out.provider}'; ${USAGE}`);
  if (out.tools !== undefined && !["mcp", "cli"].includes(out.tools)) throw new UsageError(`--tools is mcp or cli`);
  return out;
}

export function makeProvider(args: AgentArguments, agent: string, env: Record<string, string | undefined> = process.env): Provider {
  if (args.provider === "stub") {
    const script = env.MANTRA_AGENT_STUB;
    if (!script) throw new UsageError("the stub provider reads its script from MANTRA_AGENT_STUB");
    return recordingFromFile(script, agent, env.MANTRA_AGENT_RECORD);
  }
  if (args.provider === "anthropic-api") return new AnthropicProvider({ model: args.model });
  return new ClaudeCliProvider({ model: args.model });
}

/** The `mantra` executable an agent reads through: `--mantra`, else `MANTRA_CLI`, else `PATH`. */
export function findMantra(args: AgentArguments): string | undefined {
  const mantra = args.mantra ? resolve(args.mantra) : (Bun.which("mantra") ?? undefined);
  return mantra && existsSync(mantra) ? mantra : undefined;
}

export async function makeTools(args: AgentArguments): Promise<{ tools?: ReadTools; note?: string }> {
  if (!args.project) return {};
  const mantra = args.mantra ? resolve(args.mantra) : (Bun.which("mantra") ?? undefined);
  if (!mantra || !existsSync(mantra)) return { note: "no `mantra` executable was found (--mantra PATH or MANTRA_CLI), so the project was not read" };
  if (!existsSync(args.project)) return { note: "the named project directory does not exist, so nothing was read" };
  return { tools: await openReadTools({ mantra, project: args.project, prefer: args.tools }) };
}

export async function readStdin(): Promise<string> {
  return new Response(Bun.stdin.stream()).text();
}

export function write(response: AgentResponse): void {
  process.stdout.write(`${serializeResponse(response)}\n`);
}

/** Runs one specialist as an executable. */
export async function agentMain(spec: AgentSpec, argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  let tools: ReadTools | undefined;
  try {
    const args = parseArguments(argv);
    if (args.agents) throw new UsageError("--agents is the orchestrator's option (`mantra-agent --agents ...`)");
    const provider = makeProvider(args, spec.name);
    const opened = await makeTools(args);
    tools = opened.tools;
    const run = await runAgent(spec, await readStdin(), { provider, tools, mantra: findMantra(args), budgetMs: args.budgetMs });
    if (opened.note) run.response.message = `${run.response.message} (${opened.note})`;
    process.stderr.write(`mantra-agent-${spec.name}: ${run.outcome} via ${provider.name}\n`);
    write(run.response);
  } catch (error) {
    // Still one valid response: the workspace shows its message instead of "the agent failed".
    process.stderr.write(`mantra-agent-${spec.name}: ${(error as Error).message}\n`);
    write(cannotAnswer(`The ${spec.name} agent could not start: ${(error as Error).message}`));
  } finally {
    await tools?.close();
  }
}
