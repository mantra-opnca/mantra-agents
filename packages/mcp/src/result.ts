// What `mantra_run_result` says about one attempt. Every value here is selected from a native
// MANTRA document; nothing is computed, ranked or renamed. Three standings are kept apart:
//
//   execution_state    how the job's process ended (the attempt's execution record)
//   artifact_state     whether the recorded payloads are here and are the recorded bytes
//   scientific_status  what the result says about itself
//
// A completed execution with a non-converged fit, or a converged fit whose artifact is no longer
// readable, is reported as exactly that.

import { bounded, withoutSubjects } from "@mantra/contract";
import type { Config } from "./config.ts";
import { ToolError } from "./errors.ts";
import { expectSchema, isObject, NATIVE_SCHEMAS, type Digest, type Json, type JsonObject, type Native } from "./native.ts";
import type { ProjectEntry } from "./paths.ts";

export const FIT_ESTIMATES_KIND = "fit_estimates";
export const FIT_STAGE_RESULT_KIND = "fit_stage_result";
export const FIT_PIPELINE_RESULT_KIND = "fit_pipeline_result";

function pick(source: JsonObject, keys: readonly string[]): JsonObject {
  const out: JsonObject = {};
  for (const key of keys) if (key in source) out[key] = source[key]!;
  return out;
}

function asDigest(value: Json | undefined): Digest | undefined {
  if (!isObject(value)) return undefined;
  if (typeof value.algorithm !== "string" || typeof value.hex !== "string" || typeof value.size_bytes !== "number") {
    return undefined;
  }
  return { algorithm: value.algorithm, hex: value.hex, size_bytes: value.size_bytes };
}

/** A stage header's standing, as the stage states it. */
function stageHeader(header: JsonObject, each: number): JsonObject {
  return {
    ...pick(header, ["stage_id", "objective_name", "optimizer", "converged", "terminal_reason", "finite_accepted_point"]),
    metric: bounded(header.metric ?? null, each),
    standing: bounded(withoutSubjects(header.standing ?? null), each),
    boundary_diagnostics: bounded(withoutSubjects(header.boundary_diagnostics ?? null), each),
  };
}

/** A single-level marginal fit result (`fit_estimates`). */
function fitEstimates(fit: JsonObject, each: number): JsonObject {
  const evaluation = isObject(fit.population_evaluation) ? fit.population_evaluation : {};
  const uncertainty = isObject(fit.uncertainty) ? fit.uncertainty : undefined;
  const iterations = Array.isArray(fit.iterations) ? fit.iterations : [];
  const last = iterations.length > 0 ? iterations[iterations.length - 1]! : null;
  const summarized = new Set([
    "latent_structure", "optimizer", "metric", "objective", "converged", "iterations", "uncertainty",
    "uncertainty_unavailable", "boundary_diagnostics", "population_evaluation", "laplace_gradient_backend",
    "conditional_hessian_audit", "block_evaluations", "fit_metric_provenance", "saddle_audit", "numerical_mode",
    "terminal_reason", "stopped_at_noise_floor",
  ]);
  return {
    artifact_kind: FIT_ESTIMATES_KIND,
    ...pick(fit, ["latent_structure", "optimizer", "laplace_gradient_backend", "numerical_mode"]),
    metric: bounded(fit.metric ?? null, each),
    // The objective is reported under the name the evaluation itself carries.
    objective_name: evaluation.objective_name ?? null,
    objective: fit.objective ?? null,
    converged: fit.converged ?? null,
    terminal_reason: fit.terminal_reason ?? null,
    stopped_at_noise_floor: fit.stopped_at_noise_floor ?? null,
    // The evaluation at the reported point, under its own keys. Its `status` is the status of that
    // evaluation (its conditional-mode searches), never of the fit: `converged` above is the fit's.
    population_evaluation: pick(evaluation, ["objective_name", "status", "objective", "total_subjects", "evaluated_subjects", "failed_subjects"]),
    iterations: { count: iterations.length, last: bounded(last, each) },
    boundary_diagnostics: bounded(withoutSubjects(fit.boundary_diagnostics ?? null), each),
    conditional_hessian_audit: bounded(withoutSubjects(fit.conditional_hessian_audit ?? null), each),
    block_evaluations: bounded(withoutSubjects(fit.block_evaluations ?? null), each),
    fit_metric_provenance: bounded(fit.fit_metric_provenance ?? null, each),
    saddle_audit: bounded(fit.saddle_audit ?? null, each),
    uncertainty_unavailable: bounded(fit.uncertainty_unavailable ?? null, each),
    uncertainty: uncertainty
      ? {
          status: uncertainty.status ?? null,
          qualification: bounded(withoutSubjects(uncertainty.qualification ?? null), each),
          counts: uncertainty.counts ?? null,
          metric_spectrum: isObject(uncertainty.metric_spectrum)
            ? bounded(
                pick(uncertainty.metric_spectrum, ["operator", "outcome", "inertia", "ridge", "null_cutoff", "rank"]),
                each,
              )
            : null,
          diagnostics: bounded(withoutSubjects(uncertainty.diagnostics ?? null), each),
        }
      : null,
    // Named so that nothing the summary leaves out reads as absent from the result.
    not_summarized: Object.keys(fit).filter((key) => !summarized.has(key)),
  };
}

function stageResult(doc: JsonObject, each: number): JsonObject {
  expectSchema(doc, NATIVE_SCHEMAS.stage_result, "the stage result");
  const header = isObject(doc.header) ? doc.header : {};
  return { artifact_kind: FIT_STAGE_RESULT_KIND, ...stageHeader(header, each) };
}

function pipelineResult(doc: JsonObject, each: number): JsonObject {
  expectSchema(doc, NATIVE_SCHEMAS.fit_pipeline_result, "the pipeline result");
  const stages = Array.isArray(doc.stages) ? doc.stages : [];
  return {
    artifact_kind: FIT_PIPELINE_RESULT_KIND,
    // Present only for a final marginal-integral stage that met its own convergence rule. Its
    // absence is reported as null and is never filled in from another stage.
    authoritative_stage: doc.authoritative_stage ?? null,
    denominators: pick(doc, ["planned", "ran", "failed", "not_run"]),
    stages: stages.map((stage) => {
      if (!isObject(stage)) return { malformed: true } as JsonObject;
      const outcome = isObject(stage.outcome) ? stage.outcome : {};
      const entry: JsonObject = { stage_id: stage.stage_id ?? null, outcome: outcome.kind ?? null };
      if (outcome.kind === "ran" && isObject(outcome.result) && isObject(outcome.result.header)) {
        Object.assign(entry, stageHeader(outcome.result.header, each));
      } else {
        // A stage not run states its `reason`; a failed one its `message` and what it cost.
        if ("reason" in outcome) entry.reason = bounded(outcome.reason ?? null, each);
        if ("message" in outcome) entry.message = bounded(outcome.message ?? null, each);
        if (isObject(outcome.cost)) entry.cost = pick(outcome.cost, ["iterations", "objective_evaluations", "gradient_evaluations", "wall_seconds"]);
      }
      return entry;
    }),
  };
}

export interface RunResultRequest {
  attempt_id?: string;
  run_id?: string;
}

export async function runResult(
  native: Native,
  config: Config,
  project: ProjectEntry,
  request: RunResultRequest,
): Promise<JsonObject> {
  if ((request.attempt_id === undefined) === (request.run_id === undefined)) {
    throw new ToolError("refused", "name the result by exactly one of attempt_id and run_id");
  }
  const table = await native.projectRuns(project);
  const rows = Array.isArray(table.rows) ? table.rows.filter(isObject) : [];
  const row = rows.find((r) =>
    request.attempt_id !== undefined ? r.attempt_id === request.attempt_id : r.run_id === request.run_id,
  );
  if (!row) {
    throw new ToolError(
      "refused",
      `the project's run table has no attempt for ${request.attempt_id ?? request.run_id}; a job that has not ended has no attempt yet (see mantra_job_status), and a ref name is not an attempt id`,
    );
  }
  const attemptId = String(row.attempt_id);
  const shownAttempt = await native.projectShow(project, attemptId, true);
  const attempt = expectSchema(isObject(shownAttempt) ? shownAttempt.manifest : null, NATIVE_SCHEMAS.attempt, "the attempt");
  const execution = isObject(attempt.execution) ? attempt.execution : {};
  const each = Math.max(1024, Math.floor(config.limits.maxResultBytes / 8));

  const out: JsonObject = {
    native_schemas: [NATIVE_SCHEMAS.run_table, NATIVE_SCHEMAS.attempt],
    identity: {
      project_id: project.project_id,
      ...pick(row, ["attempt_id", "run_id", "analysis_id", "revision_id", "view_id", "fingerprint", "command"]),
    },
    execution_state: execution.state ?? null,
    execution: pick(execution, ["state", "started_at", "ended_at", "exit"]),
    scientific_status: attempt.scientific_status ?? null,
    warnings_count: attempt.warnings_count ?? null,
    failures_count: attempt.failures_count ?? null,
    failure: bounded(withoutSubjects(attempt.failure ?? null), each),
    runtime: attempt.runtime ?? null,
    // The run table's own reading of a fit: MANTRA's words, not the adapter's.
    run_table_result: row.result ?? null,
  };

  if (typeof row.run_id !== "string") {
    out.artifact_state = { run_record: "none_recorded", payloads: [] };
    out.result = null;
    out.note =
      "This attempt recorded no run. Its execution state and failure are above; there is no result to report, and none is inferred.";
    return out;
  }

  const shownRun = await native.projectShow(project, row.run_id, true);
  const run = expectSchema(isObject(shownRun) ? shownRun.manifest : null, NATIVE_SCHEMAS.run_record, "the run record");
  (out.native_schemas as Json[]).push(NATIVE_SCHEMAS.run_record);
  const payloadStates = new Map<string, Json>();
  if (isObject(shownRun) && Array.isArray(shownRun.payloads)) {
    for (const payload of shownRun.payloads) {
      if (isObject(payload) && isObject(payload.digest) && typeof payload.digest.hex === "string") {
        payloadStates.set(payload.digest.hex, isObject(payload.state) ? (payload.state.state ?? payload.state) : payload.state ?? null);
      }
    }
  }
  const artifacts = (Array.isArray(run.artifacts) ? run.artifacts : []).filter(isObject).map((artifact) => {
    const digest = asDigest(artifact.sha256) ?? asDigest(artifact.digest);
    return {
      kind: typeof artifact.kind === "string" ? artifact.kind : "",
      path: typeof artifact.path === "string" ? artifact.path : "",
      digest,
      state: digest ? (payloadStates.get(digest.hex) ?? "not_reported") : "no_digest",
    };
  });
  out.run_record = pick(run, ["run_id", "bundle_id", "command", "created_at", "engine_version", "status", "warnings_count", "failures_count"]);
  out.artifact_state = {
    run_record: "present",
    payloads: artifacts.map((a) => ({
      kind: a.kind,
      path: a.path,
      sha256: a.digest?.hex ?? null,
      size_bytes: a.digest?.size_bytes ?? null,
      state: a.state,
      resource: a.digest ? `mantra://project/${project.project_id}/object/sha256/${a.digest.hex}` : null,
    })),
  };

  // The fit is found by artifact kind, never by file name. A pipeline's result stands for its
  // stages; otherwise there is exactly one fit artifact or none.
  const pipeline = artifacts.filter((a) => a.kind === FIT_PIPELINE_RESULT_KIND);
  const single = artifacts.filter((a) => a.kind === FIT_ESTIMATES_KIND || a.kind === FIT_STAGE_RESULT_KIND);
  const chosen = pipeline.length === 1 ? pipeline[0]! : pipeline.length === 0 && single.length === 1 ? single[0]! : undefined;
  if (!chosen) {
    out.result = null;
    out.note =
      pipeline.length > 1 || single.length > 1
        ? "The run holds more than one fit artifact and the adapter does not choose between them; read the artifacts by their resources."
        : "The run holds no fit artifact; its artifacts are listed with their kinds.";
    return out;
  }
  if (!chosen.digest) {
    out.result = null;
    out.note = `The ${chosen.kind} artifact names no digest, so it was not read.`;
    return out;
  }
  const read = await native.readObject(project, chosen.digest);
  (out.artifact_state as JsonObject).result_artifact = { kind: chosen.kind, sha256: chosen.digest.hex, read: read.state };
  if (read.state !== "verified") {
    out.result = null;
    out.note = `The ${chosen.kind} artifact is ${read.state} (${read.detail}). That is a statement about the artifact, not about the fit: no result is reported from it.`;
    return out;
  }
  let doc: Json;
  try {
    doc = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as Json;
  } catch {
    throw new ToolError("malformed_native_output", `the ${chosen.kind} artifact is not JSON`);
  }
  if (!isObject(doc)) throw new ToolError("malformed_native_output", `the ${chosen.kind} artifact is not a JSON object`);
  out.result =
    chosen.kind === FIT_PIPELINE_RESULT_KIND
      ? pipelineResult(doc, each)
      : chosen.kind === FIT_STAGE_RESULT_KIND
        ? stageResult(doc, each)
        : fitEstimates(doc, each);
  return out;
}
