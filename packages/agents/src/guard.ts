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

const ASSERTS_CONVERGENCE = /\bconverge[ds]\b|\b(reached|achieved|attained)\s+convergence\b|\bconvergence\s+(was|is|has been)\s+(reached|achieved|attained|met)\b/i;

/** The fits a text names: attempt ids, and a shown comparison's letters. */
function fitsNamed(text: string, facts: ConvergenceFacts): string[] {
  const named = [...facts.converged, ...facts.notConverged].filter((id) => text.includes(id));
  for (const [alias, attempt] of Object.entries(facts.aliases ?? {})) {
    if (new RegExp(`(^|[^A-Za-z0-9])${alias}([^A-Za-z0-9]|$)`).test(text)) named.push(attempt);
  }
  return [...new Set(named)];
}

/**
 * The clauses of a sentence that assert a convergence no record supports. A clause is read with
 * the fits it names; one that names none takes the sentence's, and failing that the selected fit.
 * A quoted `converged: false` is the record's own negation, not an assertion.
 */
function unsupportedConvergence(sentence: string, facts: ConvergenceFacts, carried: readonly string[] = []): boolean {
  const named = fitsNamed(sentence, facts);
  const inSentence = named.length > 0 ? named : carried;
  const clauses = sentence
    // `converged: false` is the record's own negation; "the converged flag" names a field.
    .replace(/`?converged`?\s*[:=]\s*`?false`?/gi, "not-converged")
    .replace(/`?\bconverged`?\s+(value|flag|field|line|entry|column|record)\b/gi, "convergence-field")
    .split(/[,;:()\u2014]|\s+(?:and|but|while|whereas|though)\s+/);
  for (const clause of clauses) {
    if (!ASSERTS_CONVERGENCE.test(clause)) continue;
    if (NEGATION.test(clause)) continue;
    const inClause = fitsNamed(clause, facts);
    const named = inClause.length > 0 ? inClause : inSentence;
    const supported =
      named.length > 0
        ? named.every((id) => facts.converged.includes(id))
        : facts.selected !== undefined
          ? facts.converged.includes(facts.selected)
          : facts.converged.length > 0 && facts.notConverged.length === 0;
    if (!supported) return true;
  }
  return false;
}

/**
 * The forbidden claims in an answer. A fit is called converged only where a record the agent
 * read says so of that fit; a bundle or job status of `completed` is not that.
 */
export function forbiddenClaims(response: AgentResponse, facts: ConvergenceFacts): ForbiddenClaim[] {
  const claims: ForbiddenClaim[] = [];
  // A list item with no fit named is about the fit its lead-in line names ("A, the reference:").
  let carried: string[] = [];
  for (const sentence of sentences(text(response))) {
    const item = /^([-*\u2022]|\d+[.)])\s/.test(sentence);
    if (!item) carried = fitsNamed(sentence, facts);
    // A table row labelled `Converged` gives a record's field by its name; its cells are values.
    if (/^\|\s*\**converged\**\s*\|/i.test(sentence)) continue;
    const negated = NEGATION.test(sentence);
    if (/\b(nonmem|focei?)\b[\s-]*(compatible|equivalent|identical|style)|\b(compatible|equivalent|identical)\s+(with|to)\s+(nonmem|focei?)\b|\b(is|as|uses?|using|with|by)\s+focei?\b/i.test(sentence) && !negated) {
      claims.push({ kind: "compatibility", sentence, rule: "a MANTRA fit is never called NONMEM- or FOCEI-compatible; its objective is named" });
    }
    if (/\bthe\s+FIM\b/.test(sentence)) {
      claims.push({ kind: "unnamed_information", sentence, rule: "an information matrix is never called 'the FIM' without its expectation, chart and random-effect treatment" });
    }
    if (unsupportedConvergence(sentence, facts, item ? carried : [])) {
      claims.push({ kind: "convergence", sentence, rule: "convergence is stated of a fit only where MANTRA's own record of that fit gives it; a completed job or bundle is not a converged fit" });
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
