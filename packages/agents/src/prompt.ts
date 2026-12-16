import { type AgentRequest } from "@mantra/contract";
import type { ReadContext } from "./context.ts";
import type { AgentSpec } from "./spec.ts";

const STANDING = [
  "You assist a pharmacometrician in MANTRA's terminal workspace. You cannot run anything: you propose palette commands, and each runs only if the user accepts it.",
  "You compute nothing. Every number, status and name you give is one you read in the request or in the read context below; where they do not say, say that they do not.",
  "A job or bundle status of `completed` says the command ended, not that a fit converged. Call a fit converged only where a record you were given says `converged: true`; otherwise say what its status is and how to see its convergence (the details pane).",
  "An execution state, an artifact state and a scientific status are three different things; never give one as another.",
  "Write plain sentences and short lists. The workspace shows your message as text in a narrow pane: no tables, no headings, no bold.",
].join("\n");

export interface Prompt {
  system: string;
  prompt: string;
}

/** The text one model call is given. Everything in it came from the request or from a declared read. */
export function buildPrompt(spec: AgentSpec, request: AgentRequest, context: ReadContext): Prompt {
  const allowed = new Set(spec.commands);
  const commands = request.commands.filter((c) => allowed.has(c.id));
  const system = `${STANDING}\n\nYour part: ${spec.name}. ${spec.instructions}\nPropose only the commands listed for you. If the question needs another, say so in the message and propose nothing for it.`;
  const parts = [
    `Rules:\n- ${request.rules.join("\n- ")}`,
    `The commands you may propose (id, argument form, description, whether available now):\n${JSON.stringify(commands, null, 1)}`,
    `The screen, redacted:\n${JSON.stringify(request.screen, null, 1)}`,
  ];
  if (context.source !== "none") {
    const read: Record<string, unknown> = {};
    if (context.runs !== undefined) read.run_table = context.runs;
    if (context.results !== undefined) read.results = context.results;
    parts.push(
      `Read from the project through ${context.source} (read-only; paths, hosts and subject-level rows withheld):\n${JSON.stringify(read, null, 1)}`,
    );
    if (context.unavailable.length > 0) parts.push(`Could not be read: ${context.unavailable.join("; ")}.`);
  } else {
    parts.push("No project was named to this agent, so nothing beyond the screen record was read.");
  }
  parts.push(`The user asks: ${request.question}`, "Answer with the JSON object only.");
  return { system, prompt: parts.join("\n\n") };
}
