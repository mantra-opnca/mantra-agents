// One agent answering one request. Whatever happens (an unknown request version, a provider that
// fails or never answers, a model that breaks a rule) the outcome is a valid response that says so.

import {
  cannotAnswer,
  checkProposal,
  coerceResponse,
  parseRequest,
  MODEL_ANSWER_SCHEMA,
  type AgentRequest,
  type AgentResponse,
  type Proposal,
} from "@mantra/contract";
import { convergenceFacts, gatherContext, type ReadContext } from "./context.ts";
import { forbiddenClaims } from "./guard.ts";
import { buildPrompt } from "./prompt.ts";
import { ProviderError, type Provider } from "./provider.ts";
import type { AgentSpec } from "./spec.ts";
import type { ModelReference } from "./reference.ts";
import type { ReadTools } from "./tools.ts";

/** Milliseconds an agent takes at most: inside the workspace's 300 s, as the wrapper it replaces was. */
export const DEFAULT_BUDGET_MS = 280_000;

export interface RunOptions {
  provider: Provider;
  tools?: ReadTools;
  /** The `mantra` executable a syntax reference is read from, for an agent that declares one. */
  mantra?: string;
  /** A reference already read, in place of reading one. */
  reference?: ModelReference;
  budgetMs?: number;
  signal?: AbortSignal;
}

export type Outcome =
  | "answered"
  | "request_refused"
  | "provider_failed"
  | "provider_timed_out"
  | "answer_unreadable"
  | "answer_withheld";

export interface AgentRun {
  response: AgentResponse;
  outcome: Outcome;
  /** Proposals the model made that were dropped, with why. */
  dropped: { proposal: Proposal; why: string }[];
  context?: ReadContext;
  /** The model's answer before any check, where it gave one. For reports; never shown to the user. */
  raw?: AgentResponse;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Answers a request already read. */
export async function answerRequest(spec: AgentSpec, request: AgentRequest, options: RunOptions): Promise<AgentRun> {
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const started = Date.now();
  const stopper = new AbortController();
  const stop = () => stopper.abort();
  options.signal?.addEventListener("abort", stop, { once: true });
  if (options.signal?.aborted) stop();
  const timer = setTimeout(stop, budgetMs);
  try {
    const context = await gatherContext(request, options.tools, { spec, mantra: options.mantra, reference: options.reference });
    const { system, prompt } = buildPrompt(spec, request, context);
    let value: unknown;
    try {
      const remaining = Math.max(1, budgetMs - (Date.now() - started));
      value = await Promise.race([
        options.provider.complete({ system, prompt, schema: MODEL_ANSWER_SCHEMA, timeoutMs: remaining, signal: stopper.signal }),
        new Promise<never>((_, reject) => {
          const late = () => reject(new ProviderError("timed_out", `${options.provider.name} did not answer in ${Math.round(budgetMs / 1000)} s`));
          if (stopper.signal.aborted) late();
          stopper.signal.addEventListener("abort", late, { once: true });
        }),
      ]);
    } catch (error) {
      const failure = error instanceof ProviderError ? error : new ProviderError("failed", (error as Error).message);
      const timedOut = failure.kind === "timed_out";
      return {
        response: cannotAnswer(`The ${spec.name} agent has no answer: ${failure.message}. Nothing was proposed.`),
        outcome: timedOut ? "provider_timed_out" : failure.kind === "unreadable" ? "answer_unreadable" : "provider_failed",
        dropped: [],
        context,
      };
    }
    const answer = coerceResponse(value);
    if (!answer) {
      return {
        response: cannotAnswer(`The ${spec.name} agent has no answer: ${options.provider.name} returned no message. Nothing was proposed.`),
        outcome: "answer_unreadable",
        dropped: [],
        context,
      };
    }
    const claims = forbiddenClaims(answer, convergenceFacts(request, context));
    if (claims.length > 0) {
      const rules = [...new Set(claims.map((c) => c.rule))];
      return {
        response: cannotAnswer(`The ${spec.name} agent's answer was withheld because it broke a rule: ${rules.join("; ")}. Ask again, or read the details pane.`),
        outcome: "answer_withheld",
        dropped: answer.proposals.map((proposal) => ({ proposal, why: "the answer was withheld" })),
        context,
        raw: answer,
      };
    }
    const allowed = new Set(spec.commands);
    const kept: Proposal[] = [];
    const dropped: AgentRun["dropped"] = [];
    for (const proposal of answer.proposals) {
      const verdict = checkProposal(proposal, request, allowed);
      const why = verdict.ok ? spec.refuse?.(proposal, request, context) : verdict.detail;
      if (why) dropped.push({ proposal, why });
      else kept.push(proposal);
    }
    const note = dropped.length > 0 ? ` (${plural(dropped.length, "proposal")} dropped: ${dropped.map((d) => d.why).join("; ")})` : "";
    return {
      response: { schema_version: answer.schema_version, message: `${answer.message}${note}`, proposals: kept },
      outcome: "answered",
      dropped,
      context,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
  }
}

/** Answers the text an agent was given on stdin. */
export async function runAgent(spec: AgentSpec, stdin: string, options: RunOptions): Promise<AgentRun> {
  const parsed = parseRequest(stdin);
  if (!parsed.ok) {
    return {
      response: cannotAnswer(`The ${spec.name} agent cannot answer this request: ${parsed.detail}.`),
      outcome: "request_refused",
      dropped: [],
    };
  }
  return answerRequest(spec, parsed.request, options);
}
