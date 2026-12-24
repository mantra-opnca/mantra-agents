// `mantra-agent --agents a,b`: one executable behind `mantra ui --agent` that sends a question to
// the specialists it suits and gives back one response. It adds nothing of its own to an answer:
// every sentence and proposal is a specialist's, tagged with that specialist's name.

import { AGENT_RESPONSE_SCHEMA, cannotAnswer, type AgentRequest, type AgentResponse, type Proposal } from "@mantra/contract";
import { answerRequest, type AgentRun, type AgentSpec, type ModelReference, type Provider, type ReadTools } from "mantra-agents";

export * from "./programming.ts";

/** Specialists asked about one question at most. */
export const MAX_ROUTED = 2;
/** Milliseconds kept back from the budget to merge and write the answer. */
export const MERGE_MARGIN_MS = 5_000;

export interface Routed {
  spec: AgentSpec;
  score: number;
  why: string[];
}

/**
 * Rule-based routing: a specialist scores for its words in the question and for a screen that is
 * its own. The highest scorers are asked; with no score at all, the first listed specialist is.
 */
export function route(request: AgentRequest, specs: readonly AgentSpec[], limit = MAX_ROUTED): Routed[] {
  const scored = specs.map((spec, order) => {
    const why: string[] = [];
    let score = 0;
    const pattern = new RegExp(spec.route.question.source, spec.route.question.flags.includes("g") ? spec.route.question.flags : `${spec.route.question.flags}g`);
    const words = new Set([...request.question.matchAll(pattern)].map((m) => m[0].toLowerCase()));
    if (words.size > 0) {
      score += 2 * words.size;
      why.push(`question: ${[...words].join(", ")}`);
    }
    if (spec.route.screen?.(request)) {
      score += 1;
      why.push("screen");
    }
    return { spec, score, why, order };
  });
  const chosen = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score || a.order - b.order).slice(0, limit);
  if (chosen.length > 0) return chosen.map(({ spec, score, why }) => ({ spec, score, why }));
  const fallback = specs[0];
  return fallback ? [{ spec: fallback, score: 0, why: ["no rule matched; the first listed agent"] }] : [];
}

export interface Answered {
  agent: string;
  run: AgentRun;
}

/** Commands of which a sequence holds one: two specialists proposing different ones disagree. */
const SINGLE = new Set(["fit", "simulate", "diagnostics", "evaluate-population", "decide", "submit", "bind"]);

/** One response from the specialists' answers, in routing order. */
export function merge(answers: readonly Answered[]): AgentResponse {
  if (answers.length === 0) return cannotAnswer("No agent was asked.");
  const single = answers.length === 1;
  const messages: string[] = [];
  const proposals: Proposal[] = [];
  const seen = new Map<string, string>();
  const firstBy = new Map<string, { agent: string; argument: string }>();
  const conflicts: string[] = [];
  for (const { agent, run } of answers) {
    messages.push(single ? run.response.message : `[${agent}] ${run.response.message}`);
    for (const proposal of run.response.proposals) {
      const key = `${proposal.command}\u0000${proposal.argument.trim()}`;
      const earlier = seen.get(key);
      if (earlier !== undefined) continue; // the same command twice runs once
      seen.set(key, agent);
      if (SINGLE.has(proposal.command)) {
        const before = firstBy.get(proposal.command);
        if (before && before.agent !== agent && before.argument !== proposal.argument.trim()) {
          conflicts.push(`${before.agent} and ${agent} propose different \`${proposal.command}\` commands; accept one`);
        } else if (!before) {
          firstBy.set(proposal.command, { agent, argument: proposal.argument.trim() });
        }
      }
      proposals.push({ ...proposal, rationale: `[${agent}] ${proposal.rationale}` });
    }
  }
  if (conflicts.length > 0) messages.push(`Note: ${[...new Set(conflicts)].join("; ")}.`);
  return { schema_version: AGENT_RESPONSE_SCHEMA, message: messages.join("\n\n"), proposals };
}

export interface OrchestrateOptions {
  provider: (agent: string) => Provider;
  tools?: ReadTools;
  /** The `mantra` executable a specialist reads its syntax reference from. */
  mantra?: string;
  reference?: ModelReference;
  /** The whole budget, inside the workspace's limit. */
  budgetMs: number;
  limit?: number;
}

export interface Orchestrated {
  response: AgentResponse;
  routed: Routed[];
  answers: Answered[];
}

/**
 * Asks the routed specialists at once, each under the same deadline. One that fails or never
 * answers gives its own failure answer, so the merged response always names it and is on time.
 */
export async function orchestrate(request: AgentRequest, specs: readonly AgentSpec[], options: OrchestrateOptions): Promise<Orchestrated> {
  const routed = route(request, specs, options.limit);
  const each = Math.max(1, options.budgetMs - MERGE_MARGIN_MS);
  const answers = await Promise.all(
    routed.map(async ({ spec }): Promise<Answered> => {
      try {
        const run = await answerRequest(spec, request, { provider: options.provider(spec.name), tools: options.tools, mantra: options.mantra, reference: options.reference, budgetMs: each });
        return { agent: spec.name, run };
      } catch (error) {
        return {
          agent: spec.name,
          run: {
            response: cannotAnswer(`The ${spec.name} agent has no answer: ${(error as Error).message}. Nothing was proposed.`),
            outcome: "provider_failed",
            dropped: [],
          },
        };
      }
    }),
  );
  return { response: merge(answers), routed, answers };
}
