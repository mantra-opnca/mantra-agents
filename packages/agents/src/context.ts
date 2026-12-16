// What an agent reads before it asks a model: decided here, in code, from the request's own
// attempt ids. A model never asks for a read.

import { isObject, type AgentRequest, type Json, type JsonObject } from "@mantra/contract";
import { modelReference, type ModelReference } from "./reference.ts";
import type { AgentSpec } from "./spec.ts";
import type { ReadTools } from "./tools.ts";

/** Attempts read in full for one question; the run table covers the rest. */
export const MAX_RESULTS_READ = 4;

export interface ReadContext {
  /** `none` where the user named no project: the agent then has the screen record alone. */
  source: "mantra-mcp" | "mantra-cli" | "none";
  runs?: Json;
  results?: JsonObject;
  /** Reads that failed, by what was being read. They are said in the prompt, not hidden. */
  unavailable: string[];
  /** `mantra model`'s operations, from the executable's help, for an agent that proposes edits. */
  reference?: ModelReference;
}

/** The project attempts on the screen, the selected one first. */
export function attemptsOnScreen(request: AgentRequest): string[] {
  const artifacts = Array.isArray(request.screen.artifacts) ? request.screen.artifacts : [];
  const found: { id: string; selected: boolean }[] = [];
  for (const artifact of artifacts) {
    if (isObject(artifact) && typeof artifact.attempt === "string") {
      found.push({ id: artifact.attempt, selected: artifact.selected === true });
    }
  }
  found.sort((a, b) => Number(b.selected) - Number(a.selected));
  return [...new Set(found.map((f) => f.id))];
}

export interface GatherOptions {
  spec?: AgentSpec;
  /** The `mantra` executable a reference is read from. */
  mantra?: string;
  /** A reference already read (a recorded fixture's). */
  reference?: ModelReference;
}

export async function gatherContext(request: AgentRequest, tools: ReadTools | undefined, options: GatherOptions = {}): Promise<ReadContext> {
  const context: ReadContext = { source: tools?.source ?? "none", unavailable: [] };
  if (options.spec?.reference === "model-operations") {
    context.reference = options.reference ?? (options.mantra ? await modelReference(options.mantra) : undefined);
    if (!context.reference) context.unavailable.push("the `mantra model` operations and their syntax (no `mantra` executable answered)");
  }
  if (!tools) return context;
  try {
    context.runs = await tools.projectRuns();
  } catch (error) {
    context.unavailable.push(`the project's run table (${(error as Error).message})`);
  }
  const results: JsonObject = {};
  for (const attempt of attemptsOnScreen(request).slice(0, MAX_RESULTS_READ)) {
    try {
      results[attempt] = await tools.runResult(attempt);
    } catch (error) {
      context.unavailable.push(`the result of ${attempt} (${(error as Error).message})`);
    }
  }
  if (Object.keys(results).length > 0) context.results = results;
  return context;
}

/** Which fits MANTRA's own records say converged, and which they say did not. */
export interface ConvergenceFacts {
  converged: string[];
  notConverged: string[];
  /** The attempt selected on the screen, where it is a project attempt. */
  selected?: string;
  /** Other names the screen gives an attempt: a shown comparison's letters (`A`, `B`). */
  aliases?: Record<string, string>;
}

/** Whether a record says, natively, that its fit converged. */
function saysConverged(value: Json | undefined): boolean | undefined {
  if (value === undefined || value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    const each = value.map(saysConverged).filter((v) => v !== undefined);
    return each.length === 0 ? undefined : each.every(Boolean);
  }
  let found: boolean | undefined;
  for (const [key, inner] of Object.entries(value)) {
    // `population_evaluation.status` can read "converged" beside a fit that did not converge:
    // only the fit's own boolean counts.
    if (key === "population_evaluation") continue;
    const said = key === "converged" && typeof inner === "boolean" ? inner : saysConverged(inner);
    if (said === false) return false;
    if (said === true) found = true;
  }
  return found;
}

/** The name a fit on the screen goes by: its attempt id in a project, else the artifact's name. */
function artifactKey(artifact: unknown): string | undefined {
  if (!isObject(artifact)) return undefined;
  if (typeof artifact.attempt === "string") return artifact.attempt;
  return typeof artifact.name === "string" ? artifact.name : undefined;
}

/** The request's `reported` entries beside the artifact each is about. */
export function reportedByName(request: AgentRequest): { name: string; reported: AgentRequest["reported"][number] }[] {
  const artifacts = Array.isArray(request.screen.artifacts) ? request.screen.artifacts : [];
  const named = [];
  for (const reported of request.reported) {
    const artifact = artifacts.find((a) => isObject(a) && a.index === reported.artifact) ?? artifacts[reported.artifact - 1];
    const name = artifactKey(artifact);
    if (name !== undefined) named.push({ name, reported });
  }
  return named;
}

/**
 * Read from each artifact's own `reported` fit, the run table's rows and each result read; a
 * `completed` status is never one. Where two records disagree about a fit, it is not converged.
 */
export function convergenceFacts(request: AgentRequest, context: ReadContext | undefined): ConvergenceFacts {
  const said = new Map<string, boolean>();
  const say = (name: string, converged: boolean) => said.set(name, (said.get(name) ?? true) && converged);
  for (const { name, reported } of reportedByName(request)) {
    if (reported.fit && typeof reported.fit.converged === "boolean") say(name, reported.fit.converged);
  }
  const rows = Array.isArray(context?.runs) ? context.runs : [];
  for (const row of rows) {
    if (!isObject(row) || typeof row.attempt_id !== "string") continue;
    const converged = saysConverged(row.result);
    if (converged !== undefined) say(row.attempt_id, converged);
  }
  for (const [attempt, result] of Object.entries(context?.results ?? {})) {
    const converged = saysConverged(result);
    if (converged !== undefined) say(attempt, converged);
  }
  const artifacts = Array.isArray(request.screen.artifacts) ? request.screen.artifacts : [];
  const selected = artifactKey(artifacts.find((a) => isObject(a) && a.selected === true));
  const aliases: Record<string, string> = {};
  const comparison = request.screen.comparison;
  if (isObject(comparison) && Array.isArray(comparison.candidates)) {
    for (const candidate of comparison.candidates) {
      if (isObject(candidate) && typeof candidate.letter === "string" && typeof candidate.attempt === "string") {
        aliases[candidate.letter] = candidate.attempt;
      }
    }
  }
  return {
    aliases,
    converged: [...said].filter(([, c]) => c).map(([id]) => id),
    notConverged: [...said].filter(([, c]) => !c).map(([id]) => id),
    selected,
  };
}
