// The contract between `mantra ui --agent` and an agent (#189 Stage 6, #335): one
// `mantra.ui-agent-request/v1alpha2` on stdin, one `mantra.ui-agent-response/v1alpha1` on stdout.
// The contract is MANTRA's (its `docs/agents.md`); this module reads it and never extends it. The
// schemas under `../schemas/` are copies of MANTRA's generated `schemas/ui-*.schema.json`; a test
// holds them to the originals wherever `MANTRA_SCHEMAS` names that directory.

import Ajv2020 from "ajv/dist/2020";
import requestSchema from "../schemas/ui-agent-request.schema.json" with { type: "json" };
import responseSchema from "../schemas/ui-agent-response.schema.json" with { type: "json" };
import { isObject, type Json, type JsonObject } from "./json.ts";

export const AGENT_REQUEST_SCHEMA = "mantra.ui-agent-request/v1alpha2";
export const AGENT_RESPONSE_SCHEMA = "mantra.ui-agent-response/v1alpha1";
export const UI_DIAGNOSTIC_SCHEMA = "mantra.ui-diagnostic/v1alpha1";
/** Seconds after which the workspace stops an agent. An agent answers well inside it. */
export const WORKSPACE_TIME_LIMIT_S = 300;
/** Commands the workspace refuses from any agent. */
export const NOT_PROPOSABLE = ["ask", "accept", "reject", "quit"] as const;

export interface CommandOffer {
  id: string;
  argument?: string;
  description: string;
  available: boolean;
  unavailable_because?: string;
}

/** A proposal of an earlier answer and what became of it. */
export interface ProposalOutcome {
  command: string;
  argument: string;
  /** `pending`, `accepted`, `rejected` or `refused`. */
  status: string;
  /** For an accepted proposal, whether the command succeeded. */
  ok?: boolean | null;
}

/** An earlier question of this session and its answer, as the workspace kept it. */
export interface ExchangeSummary {
  agent: string;
  question: string;
  message: string;
  truncated: boolean;
  proposals: ProposalOutcome[];
}

/** A fit result's own statements. `converged` is the fit's flag. */
export interface ReportedFit {
  objective: string;
  converged: boolean;
  stopped_at_noise_floor?: boolean | null;
  optimizer?: string | null;
  total_subjects?: number | null;
  failed_subjects?: number | null;
  conditional_hessian_audit?: string | null;
  uncertainty_unavailable?: Json;
}

/** What one opened artifact's own records report: never derived by the workspace. */
export interface ReportedStatus {
  /** The artifact's 1-based position in `screen.artifacts`. */
  artifact: number;
  status: string;
  fit?: ReportedFit | null;
  uncertainty?: { status?: string | null; qualified?: boolean | null; metric_outcome?: string | null } | null;
}

export interface AgentRequest {
  schema_version: typeof AGENT_REQUEST_SCHEMA;
  /** The same for every question of one workspace run; it says nothing about the user. */
  session_id: string;
  question: string;
  rules: string[];
  commands: CommandOffer[];
  /** Earlier exchanges, oldest first. An accepted proposal there has already run. */
  history: ExchangeSummary[];
  history_dropped: number;
  reported: ReportedStatus[];
  /** The screen's diagnostic record, redacted (`mantra.ui-diagnostic/v1alpha1`). */
  screen: JsonObject;
}

export interface Proposal {
  command: string;
  argument: string;
  rationale: string;
}

export interface AgentResponse {
  schema_version: typeof AGENT_RESPONSE_SCHEMA;
  message: string;
  proposals: Proposal[];
}

const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
const validateRequest = ajv.compile(requestSchema);
const validateResponseDocument = ajv.compile(responseSchema);

/** MANTRA's response schema, as published. */
export const RESPONSE_JSON_SCHEMA = responseSchema;

/**
 * The form a model is asked to answer in: the published response with every field required and
 * no reference to resolve, which every structured-output backend takes. Anything that conforms
 * to it is a published response (held by a test).
 */
export const MODEL_ANSWER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["message", "proposals"],
  properties: {
    message: { type: "string", description: "What you say to the user." },
    proposals: {
      type: "array",
      description: "Workspace commands you propose, in order. Nothing runs until the user accepts one.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["command", "argument", "rationale"],
        properties: {
          command: { type: "string", description: "A command id from the commands you were given." },
          argument: { type: "string", description: "Its argument, as typed after the id; empty if none." },
          rationale: { type: "string" },
        },
      },
    },
  },
} as const;

export type ParsedRequest =
  | { ok: true; request: AgentRequest }
  | { ok: false; reason: "not_json" | "unknown_version" | "invalid"; detail: string };

/** Reads a request. A version this module was not taught is refused by name, never read as the one it knows. */
export function parseRequest(text: string): ParsedRequest {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    return { ok: false, reason: "not_json", detail: `the request is not JSON: ${(error as Error).message}` };
  }
  if (!isObject(document)) return { ok: false, reason: "invalid", detail: "the request is not a JSON object" };
  if (document.schema_version !== AGENT_REQUEST_SCHEMA) {
    return {
      ok: false,
      reason: "unknown_version",
      detail: `the request is '${String(document.schema_version)}'; this agent reads '${AGENT_REQUEST_SCHEMA}'`,
    };
  }
  if (!validateRequest(document)) {
    const first = validateRequest.errors?.[0];
    return {
      ok: false,
      reason: "invalid",
      detail: `the request is not a ${AGENT_REQUEST_SCHEMA}: ${first?.instancePath ?? ""} ${first?.message ?? "invalid"}`.trim(),
    };
  }
  return { ok: true, request: document as unknown as AgentRequest };
}

/** A response with no proposals whose message says why there is no answer. Always valid. */
export function cannotAnswer(message: string): AgentResponse {
  return { schema_version: AGENT_RESPONSE_SCHEMA, message, proposals: [] };
}

/** Whether a document is a response the workspace would read. */
export function isValidResponse(document: unknown): boolean {
  return validateResponseDocument(document) === true;
}

export function responseErrors(document: unknown): string[] {
  validateResponseDocument(document);
  return (validateResponseDocument.errors ?? []).map((e) => `${e.instancePath} ${e.message ?? ""}`.trim());
}

/** A response in the exact form written to stdout: one line, the schema version first. */
export function serializeResponse(response: AgentResponse): string {
  return JSON.stringify({
    schema_version: AGENT_RESPONSE_SCHEMA,
    message: response.message,
    proposals: response.proposals.map((p) => ({ command: p.command, argument: p.argument, rationale: p.rationale })),
  });
}

/**
 * What a model returned, as a response: its fields coerced to the contract's types and nothing
 * else kept. Returns undefined where there is no message to give.
 */
export function coerceResponse(value: unknown): AgentResponse | undefined {
  if (!isObject(value) || typeof value.message !== "string") return undefined;
  const proposals: Proposal[] = [];
  if (Array.isArray(value.proposals)) {
    for (const item of value.proposals) {
      if (!isObject(item) || typeof item.command !== "string") continue;
      proposals.push({
        command: item.command,
        argument: typeof item.argument === "string" ? item.argument : "",
        rationale: typeof item.rationale === "string" ? item.rationale : "",
      });
    }
  }
  return { schema_version: AGENT_RESPONSE_SCHEMA, message: value.message, proposals };
}

export type ProposalVerdict =
  | { ok: true }
  | { ok: false; reason: "not_proposable" | "not_a_command" | "outside_declared_set"; detail: string };

/**
 * Whether the workspace would take a proposal, and whether the agent that made it may make it.
 * `allowed` is the agent's declared set; a command outside it is refused here, in code.
 */
export function checkProposal(proposal: Proposal, request: AgentRequest, allowed?: ReadonlySet<string>): ProposalVerdict {
  if ((NOT_PROPOSABLE as readonly string[]).includes(proposal.command)) {
    return { ok: false, reason: "not_proposable", detail: `\`${proposal.command}\` is not a command an agent may propose` };
  }
  if (!request.commands.some((c) => c.id === proposal.command)) {
    return { ok: false, reason: "not_a_command", detail: `\`${proposal.command}\` is not a workspace command` };
  }
  if (allowed && !allowed.has(proposal.command)) {
    return { ok: false, reason: "outside_declared_set", detail: `\`${proposal.command}\` is outside this agent's declared commands` };
  }
  return { ok: true };
}
