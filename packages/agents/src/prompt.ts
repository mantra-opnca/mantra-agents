import { type AgentRequest } from "@mantra/contract";
import { reportedByName, type ReadContext } from "./context.ts";
import type { AgentSpec } from "./spec.ts";

const STANDING = [
  "You assist a pharmacometrician in MANTRA's terminal workspace. You cannot run anything: you propose palette commands, and each runs only if the user accepts it.",
  "You compute nothing. Every number, status and name you give is one you read in the request or in the read context below; where they do not say, say that they do not.",
  "A job or bundle status of `completed` says the command ended, not that a fit converged. Call a fit converged only where its own record (`reported`, or a read below) gives `converged: true`; where a record gives `converged: false`, say it did not converge; where none says, say so and point at the details pane.",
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
  const reported = reportedByName(request);
  if (reported.length > 0) {
    parts.push(
      `What each opened artifact's own records report (\`reported\`; null means the record does not say, and an artifact with no \`fit\` holds no fit result):\n${JSON.stringify(
        reported.map(({ name, reported: r }) => ({ name, ...r })),
        null,
        1,
      )}`,
    );
  }
  if (request.history.length > 0) {
    const dropped = request.history_dropped > 0 ? ` ${request.history_dropped} older ones were left out.` : "";
    parts.push(
      `Earlier in this session, oldest first (an \`accepted\` proposal has already run; do not propose it again unless asked).${dropped}\n${JSON.stringify(request.history, null, 1)}`,
    );
  }
  if (context.reference) {
    parts.push(
      `The \`mantra model\` operations, from the executable's own help. In the workspace each is typed after \`model\` and edits the selected model's draft, so no MODEL path is given. Use only these, with these arguments; where the user has not given a value an operation requires, ask for it.\n${JSON.stringify(context.reference.leaves, null, 1)}\n\`model explain\` takes a topic: ${context.reference.explain_topics.join(", ")}.`,
    );
  }
  if (context.source !== "none") {
    const read: Record<string, unknown> = {};
    if (context.runs !== undefined) read.run_table = context.runs;
    if (context.results !== undefined) read.results = context.results;
    parts.push(
      `Read from the project through ${context.source} (read-only; paths, hosts and subject-level rows withheld):\n${JSON.stringify(read, null, 1)}`,
    );
  } else {
    parts.push("No project was named to this agent, so no project record beyond the request was read.");
  }
  if (context.unavailable.length > 0) parts.push(`Could not be read: ${context.unavailable.join("; ")}.`);
  parts.push(`The user asks: ${request.question}`, "Answer with the JSON object only.");
  return { system, prompt: parts.join("\n\n") };
}
