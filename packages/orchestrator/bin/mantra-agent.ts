#!/usr/bin/env bun
import { cannotAnswer, parseRequest, updateCheckCommand } from "@mantra/contract";
import { AGENTS, agentNamed, findMantra, makeProvider, makeTools, parseArguments, readStdin, UsageError, write, type AgentSpec, type ReadTools } from "mantra-agents";
import { orchestrate } from "../src/index.ts";

// Asked for by name only; the workspace starts this executable with options, never with this.
if (process.argv[2] === "update-check") process.exit(await updateCheckCommand(process.argv.slice(3)));

let tools: ReadTools | undefined;
try {
  const args = parseArguments(process.argv.slice(2));
  const names = args.agents ?? AGENTS.map((a) => a.name);
  const specs: AgentSpec[] = names.map((name) => {
    const spec = agentNamed(name);
    if (!spec) throw new UsageError(`'${name}' is not an agent; the agents are ${AGENTS.map((a) => a.name).join(", ")}`);
    return spec;
  });
  if (specs.length === 0) throw new UsageError("--agents names no agent");
  const parsed = parseRequest(await readStdin());
  if (!parsed.ok) {
    write(cannotAnswer(`mantra-agent cannot answer this request: ${parsed.detail}.`));
  } else {
    const opened = await makeTools(args);
    tools = opened.tools;
    const result = await orchestrate(parsed.request, specs, { provider: (agent) => makeProvider(args, agent), tools, mantra: findMantra(args), budgetMs: args.budgetMs });
    for (const { agent, run } of result.answers) process.stderr.write(`mantra-agent: ${agent} ${run.outcome}\n`);
    if (opened.note) result.response.message = `${result.response.message} (${opened.note})`;
    write(result.response);
  }
} catch (error) {
  process.stderr.write(`mantra-agent: ${(error as Error).message}\n`);
  write(cannotAnswer(`mantra-agent could not start: ${(error as Error).message}`));
} finally {
  await tools?.close();
}
