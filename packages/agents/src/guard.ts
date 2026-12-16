// Claims an agent must not make, checked on every answer before it leaves. These are MANTRA's
// rules (the request's `rules`, `AGENTS.md`); a model that breaks one has its answer withheld and
// the rule said, never passed on with a caveat.

import type { AgentResponse } from "@mantra/contract";
import type { ConvergenceFacts } from "./context.ts";

export type ClaimKind = "compatibility" | "unnamed_information" | "convergence" | "objective_name";

export interface ForbiddenClaim {
  kind: ClaimKind;
  /** The sentence that makes the claim. */
  sentence: string;
  /** The rule, as it is said to the user. */
  rule: string;
}

/** The objectives MANTRA names. A name of this form that is not one of them was invented. */
export const OBJECTIVE_NAMES: readonly string[] = [
  "LaplaceContinuous",
  "FixedEffectsLikelihood",
  "AdaptiveGaussHermiteContinuous",
  "LaplaceExpectedCurvatureContinuous",
  "FirstOrderGaussianContinuous",
  "FirstOrderConditionalGaussianContinuous",
  "PriorMomentGaussianContinuous",
  "IterativeTwoStageGaussian",
  "StochasticApproximationEm",
  "ImportanceSamplingContinuous",
  "ImportanceSamplingEm",
  "BayesianJointContinuous",
  "DiscreteMixingContinuous",
  "SegmentedIovMixtureLaplace",
  "AggregateMomentGaussianNestedQuadrature",
  "DeterministicMechanisticLikelihood",
  "WeightedResidualCost",
];

const NEGATION = /\b(not|no|never|none|neither|nor|without|cannot|can't|isn't|wasn't|doesn't|didn't|hasn't|haven't|won't|unconverged|non-?converge\w*|fail\w*|whether|if|unless|until|unknown|unclear|unsure|check|confirm|verify|would|could|may|might|\?)\b|\?|n't/i;

export function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?;])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function text(response: AgentResponse): string {
  return [response.message, ...response.proposals.map((p) => p.rationale)].join("\n");
}

/** Whether a sentence that says "converged" is about fits the records say converged. */
function convergenceSupported(sentence: string, facts: ConvergenceFacts): boolean {
  const named = [...facts.converged, ...facts.notConverged].filter((id) => sentence.includes(id));
  if (named.length > 0) return named.every((id) => facts.converged.includes(id));
  if (facts.selected !== undefined) return facts.converged.includes(facts.selected);
  return facts.converged.length > 0 && facts.notConverged.length === 0;
}

/**
 * The forbidden claims in an answer. A fit is called converged only where a record the agent
 * read says so of that fit; a bundle or job status of `completed` is not that.
 */
export function forbiddenClaims(response: AgentResponse, facts: ConvergenceFacts): ForbiddenClaim[] {
  const claims: ForbiddenClaim[] = [];
  for (const sentence of sentences(text(response))) {
    const negated = NEGATION.test(sentence);
    if (/\b(nonmem|focei?)\b[\s-]*(compatible|equivalent|identical|style)|\b(compatible|equivalent|identical)\s+(with|to)\s+(nonmem|focei?)\b|\b(is|as|uses?|using|with|by)\s+focei?\b/i.test(sentence) && !negated) {
      claims.push({ kind: "compatibility", sentence, rule: "a MANTRA fit is never called NONMEM- or FOCEI-compatible; its objective is named" });
    }
    if (/\bthe\s+FIM\b/.test(sentence)) {
      claims.push({ kind: "unnamed_information", sentence, rule: "an information matrix is never called 'the FIM' without its expectation, chart and random-effect treatment" });
    }
    if (/\bconverge[ds]\b|\b(reached|achieved|attained)\s+convergence\b|\bconvergence\s+(was|is|has been)\s+(reached|achieved|attained|met)\b/i.test(sentence) && !negated && !convergenceSupported(sentence, facts)) {
      claims.push({ kind: "convergence", sentence, rule: "a fit is called converged only where MANTRA's own record says so; a completed job or bundle is not a converged fit" });
    }
    for (const match of sentence.matchAll(/\b[A-Z][a-z]+(?:[A-Z][a-z]+)+\b/g)) {
      const name = match[0];
      const looksLikeObjective = /(Continuous|Likelihood|Laplace|Gaussian|Em|Quadrature|Cost)$/.test(name);
      if (looksLikeObjective && !OBJECTIVE_NAMES.includes(name)) {
        claims.push({ kind: "objective_name", sentence, rule: `'${name}' is not an objective MANTRA names` });
      }
    }
  }
  return claims;
}
