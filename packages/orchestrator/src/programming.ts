// Programming a network (mantra issue #447, research): a bounded loop the host runs. A model sees
// one sanitized view and one score or one refusal code per trial; the host keeps the data, the
// evaluator, the budget and the journal. Nothing here promotes a result: the loop ends in a
// transcript, and the hidden subjects are read by nobody in it.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isObject, MantraRunner, type Json, type JsonObject } from "@mantra/contract";
import { ProviderError, type Provider } from "mantra-agents";

export const VIEW_SCHEMA = "mantra-agents.network-view/v1alpha1";
export const TRANSCRIPT_SCHEMA = "mantra-agents.network-transcript/v1alpha1";

/** What the model is shown of the search, whole. Opt-in: nothing else in the hub sends a network. */
export interface NetworkView {
  schema_version: typeof VIEW_SCHEMA;
  task: string;
  /** Scientific context the user approved for sending. */
  context: string;
  network: { id: string; inputs: { id: string; unit: { symbol: string } }[]; outputs: string[] };
  /** Each site's whole expression, the network's outputs in place. */
  call_sites: Json[];
  /** What each site reads that the parent's did not. */
  reads: string[];
  limits: { layers: number; units: number; nonzero_slots: number };
  minimum_gain: number;
}

const VIEW_KEYS = ["schema_version", "task", "context", "network", "call_sites", "reads", "limits", "minimum_gain"];
/** Keys that carry a record, a subject, a place on this machine or an estimate, at any depth. */
const FORBIDDEN_KEYS = /^(subjects?|records?|split|train|visible|hidden|events?|path|directory|estimates?|parent_digest|base_digest)$/;

/** The view, or an error naming what must not be sent. A field it does not know is never sent. */
export function readView(value: unknown): NetworkView {
  if (!isObject(value as Json)) throw new Error("the network view is not an object");
  const view = value as JsonObject;
  if (view.schema_version !== VIEW_SCHEMA) throw new Error(`the network view declares schema '${String(view.schema_version)}', not '${VIEW_SCHEMA}'`);
  const unknown = Object.keys(view).filter((k) => !VIEW_KEYS.includes(k));
  if (unknown.length > 0) throw new Error(`the network view holds '${unknown[0]}', which is not part of it`);
  const missing = VIEW_KEYS.filter((k) => !(k in view));
  if (missing.length > 0) throw new Error(`the network view has no '${missing[0]}'`);
  const walk = (v: Json, at: string): void => {
    if (typeof v === "string" && /(^|\s)(\/|~\/|[A-Za-z]:\\)\S/.test(v)) throw new Error(`${at} of the network view holds a path`);
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`));
    else if (isObject(v)) {
      for (const [k, x] of Object.entries(v)) {
        if (FORBIDDEN_KEYS.test(k)) throw new Error(`${at}.${k} is not shown to a proposer`);
        walk(x as Json, `${at}.${k}`);
      }
    }
  };
  walk(view, "the view");
  return view as unknown as NetworkView;
}

export interface NetworkProposal {
  id: string;
  hypothesis: string;
  network: JsonObject;
  purposes: { layer: number; unit: number; purpose: string }[];
  check: { at: Record<string, number>; expect: Record<string, number> };
  would_refute: string;
}

export const PROPOSAL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "hypothesis", "network", "purposes", "check", "would_refute"],
  properties: {
    id: { type: "string" },
    hypothesis: { type: "string" },
    network: { type: "object" },
    purposes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["layer", "unit", "purpose"],
        properties: { layer: { type: "integer" }, unit: { type: "integer" }, purpose: { type: "string" } },
      },
    },
    check: {
      type: "object",
      additionalProperties: false,
      required: ["at", "expect"],
      properties: { at: { type: "object" }, expect: { type: "object" } },
    },
    would_refute: { type: "string" },
  },
} as const;

/** Why a proposal was not evaluated, as the one word the model is told. */
export type Refusal = "malformed" | "not_allowed" | "not_constant" | "limits" | "units" | "checks" | "does_not_compile" | "id_used";

const NETWORK_KEYS = new Set(["id", "inputs", "layers", "outputs"]);
const LAYER_KEYS = new Set(["kind", "width", "activation", "weights", "bias", "skip"]);
const INPUT_KEYS = new Set(["id", "unit", "center", "scale"]);
const OUTPUT_KEYS = new Set(["id", "unit", "transform", "offset", "scale"]);

/**
 * Reads a model's answer as a proposal: bounded declarative data and nothing else. The answer has
 * no place for a scoring rule, a call site, a base or a path, and one that adds a field is refused
 * whole. `mantra` checks the network itself; this only decides that it may be asked to.
 */
export function readProposal(answer: unknown, view: NetworkView, used: ReadonlySet<string>): NetworkProposal | Refusal {
  if (!isObject(answer as Json)) return "malformed";
  const given = answer as JsonObject;
  if (Object.keys(given).some((k) => !(k in PROPOSAL_SCHEMA.properties))) return "not_allowed";
  const { id, hypothesis, network, purposes, check, would_refute } = given;
  if (![id, hypothesis, would_refute].every((s) => typeof s === "string" && s.trim() !== "" && s.length <= 2_000)) return "malformed";
  if (!isObject(network!) || !Array.isArray(purposes) || !isObject(check!)) return "malformed";
  if (used.has(id as string)) return "id_used";
  if (Object.keys(network).some((k) => !NETWORK_KEYS.has(k)) || network.id !== view.network.id) return "not_allowed";
  const { inputs, layers, outputs } = network;
  if (!Array.isArray(inputs) || !Array.isArray(layers) || !Array.isArray(outputs)) return "malformed";
  const ids = (list: Json[]) => list.map((x) => (isObject(x) ? x.id : undefined));
  if (JSON.stringify(ids(inputs)) !== JSON.stringify(view.network.inputs.map((i) => i.id))) return "not_allowed";
  if (JSON.stringify(ids(outputs)) !== JSON.stringify(view.network.outputs)) return "not_allowed";
  const only = (list: Json[], keys: Set<string>) => list.every((x) => isObject(x) && Object.keys(x).every((k) => keys.has(k)));
  if (!only(inputs, INPUT_KEYS) || !only(outputs, OUTPUT_KEYS) || !only(layers, LAYER_KEYS)) return "not_allowed";
  const finite = (n: unknown) => typeof n === "number" && Number.isFinite(n);
  for (const layer of layers as JsonObject[]) {
    for (const slots of [layer.weights, layer.bias ?? []]) {
      if (!Array.isArray(slots)) return "malformed";
      // A free weight, or one that names a parameter, would be fitted: it is not programmed.
      if (!slots.every((s) => isObject(s) && Object.keys(s).length === 1 && finite(s.constant))) return "not_constant";
    }
  }
  const numbers = (o: Json | undefined) => o !== undefined && isObject(o) && Object.values(o).every(finite);
  if (!numbers(check.at) || !numbers(check.expect)) return "malformed";
  return given as unknown as NetworkProposal;
}

/** What one trial gives back: one number, or one code. */
export interface Feedback {
  proposal: string;
  status: string;
  gain?: number;
  code?: Refusal;
}

/** Whoever scores a proposal. It holds the data; the loop does not. */
export interface Evaluator {
  score(proposal: NetworkProposal): Promise<Feedback>;
}

const REASONS: [string, Refusal][] = [
  ["over the limit", "limits"],
  ["does not parse", "malformed"],
  ["purpose", "units"],
  ["check", "checks"],
  ["compile", "does_not_compile"],
];

/**
 * `mantra propose-effect replay --visible-only` over a growing script. The parent, the events, the
 * request and the journal are the host's files; the proposal supplies the network alone, and the
 * wiring, the base and the scoring are taken from the view and the request.
 */
export class ReplayEvaluator implements Evaluator {
  private readonly proposals: Json[] = [];

  constructor(
    private readonly runner: MantraRunner,
    private readonly view: NetworkView,
    private readonly files: { model: string; events: string; request: string; work: string },
    private readonly timeoutMs = 600_000,
  ) {}

  async score(proposal: NetworkProposal): Promise<Feedback> {
    const { model, events, request, work } = this.files;
    mkdirSync(work, { recursive: true });
    const digest = (JSON.parse(readFileSync(request, "utf8")) as { parent_digest: string }).parent_digest;
    this.proposals.push({
      id: proposal.id,
      hypothesis: proposal.hypothesis,
      units: proposal.purposes,
      edit: {
        schema_version: "mantra.network-edit/v1alpha1",
        base_digest: digest,
        action: "insert",
        network: proposal.network,
        calls: this.view.call_sites,
        reads: this.view.reads,
        checks: [{ ...proposal.check, tolerance: 1e-3 }],
      },
    });
    const script = join(work, "proposals.json");
    const report = join(work, "report.json");
    writeFileSync(script, JSON.stringify({ schema_version: "mantra.network-proposals/v1alpha1", proposals: this.proposals }));
    const run = await this.runner.run(
      ["propose-effect", "replay", model, events, request, script, "--journal", join(work, "journal.ndjson"), "--visible-only", "--output", report],
      { timeoutMs: this.timeoutMs },
    );
    if (run.timedOut || run.exitCode !== 0) throw new Error(`the evaluator did not finish (exit ${run.exitCode}, timed out ${run.timedOut})`);
    const attempts = (JSON.parse(readFileSync(report, "utf8")) as { attempts: { proposal: string; status: string; reason: string | null; gain: number | null }[] }).attempts;
    const last = attempts[attempts.length - 1]!;
    if (last.proposal !== proposal.id) throw new Error("the evaluator's budget is spent");
    const out: Feedback = { proposal: last.proposal, status: last.status };
    if (last.gain !== null) out.gain = Math.round(last.gain * 100) / 100;
    else if (last.status === "rejected") out.code = REASONS.find(([words]) => last.reason?.includes(words))?.[1] ?? "not_allowed";
    return out;
  }
}

export interface Turn {
  /** The model's answer as it was given, kept whether or not it could be read. */
  answer: Json;
  feedback: Feedback;
}

export interface Transcript {
  schema_version: typeof TRANSCRIPT_SCHEMA;
  provider: string;
  view: NetworkView;
  authorized_trials: number;
  turns: Turn[];
  ended: "budget_spent" | "stopped_by_proposer" | "cancelled" | "provider_failed" | "evaluator_failed";
  /** Never a choice: a person, or the replay's own rule, takes one. */
  promoted: false;
}

export const SYSTEM = `You write one small neural network at a time, by hand, for a pharmacometric model.
Every weight is a constant you can explain; nothing is trained. You see no data: each trial returns
one number, the gain in log predictive density over the current model in nats, or one refusal code.
Say what the function should look like and why before you choose weights. Never encode a table of
values. If no function is worth proposing, answer {"stop": "why"}.
A layer is {"kind":"dense","width":n,"activation":"tanh|expit|softplus|identity","weights":[{"constant":w},...],"bias":[{"constant":b},...]};
weights are row-major, one row of inputs per unit, and bias is optional. An input is read as
(x - center) / scale. An output is offset + scale * h. The last layer has one unit per output.
Answer with one JSON object: id, hypothesis, network {id, inputs, layers, outputs}, purposes (one per
unit, layers from 1 and units from 0), check (every input at a point away from its center, and every
output there, worked out by you) and would_refute.`;

export function promptFor(view: NetworkView, turns: readonly Turn[], left: number): string {
  return [
    `The search:\n${JSON.stringify(view, null, 1)}`,
    turns.length === 0
      ? "No trial has been spent."
      : `Your trials so far:\n${turns.map((t) => JSON.stringify({ network: isObject(t.answer) ? (t.answer.network ?? null) : null, result: t.feedback })).join("\n")}`,
    `Trials left: ${left}.`,
  ].join("\n\n");
}

export interface ProgramOptions {
  provider: Provider;
  evaluator: Evaluator;
  /** How many trials the user authorized for this run. There is no default. */
  authorizedTrials: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Runs the loop. Every answer spends a trial, a malformed one included. */
export async function programNetwork(value: unknown, options: ProgramOptions): Promise<Transcript> {
  const view = readView(value);
  const trials = options.authorizedTrials;
  if (!Number.isInteger(trials) || trials < 1 || trials > 50) throw new Error("a run needs an explicitly authorized number of trials, from 1 to 50");
  const turns: Turn[] = [];
  const used = new Set<string>();
  const finish = (ended: Transcript["ended"]): Transcript => ({
    schema_version: TRANSCRIPT_SCHEMA,
    provider: options.provider.name,
    view,
    authorized_trials: trials,
    turns,
    ended,
    promoted: false,
  });
  while (turns.length < trials) {
    if (options.signal?.aborted) return finish("cancelled");
    let answer: Json;
    try {
      answer = (await options.provider.complete({
        system: SYSTEM,
        prompt: promptFor(view, turns, trials - turns.length),
        schema: { anyOf: [PROPOSAL_SCHEMA, { type: "object", additionalProperties: false, required: ["stop"], properties: { stop: { type: "string" } } }] },
        timeoutMs: options.timeoutMs ?? 280_000,
        signal: options.signal,
      })) as Json;
    } catch (error) {
      if (options.signal?.aborted) return finish("cancelled");
      if (error instanceof ProviderError && error.kind === "unreadable") answer = null;
      else return finish("provider_failed");
    }
    if (isObject(answer) && typeof answer.stop === "string" && Object.keys(answer).length === 1) return finish("stopped_by_proposer");
    const read = readProposal(answer, view, used);
    if (typeof read === "string") {
      const id = isObject(answer) && typeof answer.id === "string" ? answer.id.slice(0, 80) : `trial-${turns.length}`;
      turns.push({ answer, feedback: { proposal: id, status: "rejected", code: read } });
      continue;
    }
    used.add(read.id);
    try {
      turns.push({ answer, feedback: await options.evaluator.score(read) });
    } catch {
      return finish("evaluator_failed");
    }
  }
  return finish("budget_spent");
}

/**
 * A transcript run again with no model: each recorded answer goes to `evaluator`, and the feedback
 * must be what was recorded. Gives the index of the first turn that differs, or undefined.
 */
export async function replayTranscript(transcript: Transcript, evaluator: Evaluator): Promise<number | undefined> {
  const recorded = transcript.turns.map((t) => ({ answer: t.answer }));
  let next = 0;
  const provider: Provider = {
    name: transcript.provider,
    complete: async () => recorded[next++]!.answer,
  };
  const again = transcript.turns.length === 0 ? [] : (await programNetwork(transcript.view, { provider, evaluator, authorizedTrials: transcript.turns.length })).turns;
  const at = transcript.turns.findIndex((t, i) => JSON.stringify(t.feedback) !== JSON.stringify(again[i]?.feedback));
  return at < 0 ? undefined : at;
}

export interface Audit {
  verdict: "clear" | "needs_adjudication";
  findings: string[];
}

const AUDIT_SYSTEM = `You review a small network somebody else wrote by hand for a pharmacometric model. You did not
write it. Look for constants nobody explained, a table of values in disguise, a constant that could
only have come from the data, and weights that look trained. Answer {"findings": ["..."]}, with an
empty list where there is nothing. Do not judge whether the function predicts well.`;

/** An audit by a provider that was not the proposer, over every saved turn. It never scores. */
export async function auditTranscript(transcript: Transcript, reviewer: Provider, timeoutMs = 280_000): Promise<Audit> {
  const answer = (await reviewer.complete({
    system: AUDIT_SYSTEM,
    prompt: JSON.stringify({ view: transcript.view, turns: transcript.turns }),
    schema: { type: "object", additionalProperties: false, required: ["findings"], properties: { findings: { type: "array", items: { type: "string" } } } },
    timeoutMs,
  })) as { findings?: unknown };
  if (!Array.isArray(answer?.findings)) return { verdict: "needs_adjudication", findings: ["the reviewer's answer could not be read"] };
  const findings = answer.findings.map(String);
  return { verdict: findings.length === 0 ? "clear" : "needs_adjudication", findings };
}
