// The model-editing reference an agent that proposes `model` edits is given: the leaves of
// `mantra model` and what each takes, read from the executable's own help. It holds nothing of
// the user's: no model, no data, no path. A model is never left to recall a leaf's syntax.

import { MantraRunner, type AgentRequest } from "@mantra/contract";

export interface ModelReference {
  /** Each `mantra model` leaf: what it does, and its usage as the workspace takes it (no MODEL). */
  leaves: Record<string, { about: string; usage: string; options: string[] }>;
  /** The topics `model explain` takes. */
  explain_topics: string[];
}

const LEAF = /^ {2}([a-z][a-z-]*)\s{2,}(\S.*)$/;
const OPTION = /^ {6}(--[a-z][a-z-]*(?: <[^>]+>)?)\s*$/;
const HELP_TIMEOUT_MS = 10_000;
const ABOUT_CHARS = 200;

function cut(text: string): string {
  return text.length > ABOUT_CHARS ? `${text.slice(0, ABOUT_CHARS - 1)}…` : text;
}

/** The leaves a `Commands:` list of a help text names. */
export function leavesIn(help: string): [string, string][] {
  const lines = help.split("\n");
  const start = lines.findIndex((l) => l.trim() === "Commands:");
  if (start < 0) return [];
  const found: [string, string][] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") break;
    const match = LEAF.exec(line);
    if (match && match[1] !== "help") found.push([match[1]!, match[2]!]);
  }
  return found;
}

function usageIn(help: string, leaf: string): string {
  const line = help.split("\n").find((l) => l.startsWith("Usage:")) ?? "";
  // The workspace edits the selected model's draft: the CLI's MODEL argument is not typed there.
  return line.replace(/^Usage:\s*mantra\s+/, "").replace(/\s*<MODEL>/, "").trim() || `model ${leaf}`;
}

function optionsIn(help: string): { flag: string; about: string }[] {
  const lines = help.split("\n");
  const found: { flag: string; about: string }[] = [];
  lines.forEach((line, i) => {
    const match = OPTION.exec(line);
    if (match) found.push({ flag: match[1]!, about: cut((lines[i + 1] ?? "").trim()) });
  });
  return found;
}

/** Reads the reference from `mantra`'s help. Undefined where the executable cannot say. */
export async function modelReference(mantra: string): Promise<ModelReference | undefined> {
  const runner = new MantraRunner({ executable: mantra, timeoutMs: HELP_TIMEOUT_MS });
  try {
    const top = await runner.run(["model", "--help"]);
    if (top.exitCode !== 0) return undefined;
    const leaves = leavesIn(top.stdout);
    if (leaves.length === 0) return undefined;
    const helps = await Promise.all(
      leaves.map(async ([leaf]) => {
        const help = await runner.run(["model", leaf, "--help"]);
        return help.exitCode === 0 ? help.stdout : "";
      }),
    );
    // An option nearly every leaf takes is the authoring commands' own (--output, --dry-run, ...),
    // not the leaf's: it is left out.
    const counts = new Map<string, number>();
    const parsed = helps.map(optionsIn);
    for (const options of parsed) for (const { flag } of options) counts.set(flag, (counts.get(flag) ?? 0) + 1);
    const common = new Set([...counts].filter(([, n]) => n > leaves.length / 2).map(([flag]) => flag));
    const reference: ModelReference = { leaves: {}, explain_topics: [] };
    leaves.forEach(([leaf, about], i) => {
      reference.leaves[leaf] = {
        about: cut(about),
        usage: usageIn(helps[i]!, leaf),
        options: parsed[i]!.filter((o) => !common.has(o.flag)).map((o) => `${o.flag}: ${o.about}`),
      };
    });
    const topics = /\[possible values: ([^\]]+)\]/.exec(helps[leaves.findIndex(([leaf]) => leaf === "explain")] ?? "");
    if (topics) reference.explain_topics = topics[1]!.split(",").map((t) => t.trim());
    return reference;
  } catch {
    return undefined;
  }
}

/** The words the workspace's own `model` command takes first (`listing`, `draft`, `save`, ...). */
export function workspaceModelWords(request: AgentRequest): string[] {
  const form = request.commands.find((c) => c.id === "model")?.argument ?? "";
  return form
    .replace(/^\[|\]$/g, "")
    .split("|")
    .map((part) => part.trim().split(/\s+/)[0] ?? "")
    .filter((word) => /^[a-z][a-z-]*$/.test(word));
}

/** Why a `model` proposal's argument is not one the workspace would take, or undefined. */
export function refuseModelArgument(argument: string, request: AgentRequest, reference: ModelReference | undefined): string | undefined {
  if (!reference) return undefined;
  const [word, second] = argument.trim().split(/\s+/);
  if (!word) return undefined;
  const own = workspaceModelWords(request);
  if (!own.includes(word) && !(word in reference.leaves)) {
    return `\`model ${word}\` is not a \`mantra model\` operation`;
  }
  if (word === "explain" && reference.explain_topics.length > 0 && !reference.explain_topics.includes(second ?? "")) {
    return `\`model explain\` takes one of ${reference.explain_topics.join(", ")}`;
  }
  return undefined;
}
