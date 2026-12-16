import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { call, connect, ok, refused, type Session } from "./harness.ts";
import { scenario, type Scenario } from "./scenario.ts";

let s: Scenario;
let session: Session;

beforeAll(async () => {
  s = await scenario();
  session = await connect({ mantra: s.mantra, project_roots: [s.projectsRoot], bundle_roots: [s.bundlesRoot] });
}, 120_000);
afterAll(async () => {
  await session?.close();
});

const P = () => ({ project_id: s.projectId });

describe("projects and identity", () => {
  test("the configured projects are listed by id, and a project's manifests by kind and count", async () => {
    const list = await ok(session, "mantra_project_list");
    expect(list.projects).toEqual([expect.objectContaining({ project_id: s.projectId, name: "study", root_index: 0 })]);
    const one = await ok(session, "mantra_project_list", P());
    expect(one.manifest_counts.attempts).toBe(5);
    expect(one.manifest_counts.runs).toBe(4);
    expect(one.refs.refs[s.movedRef].id).toBe(s.shortAttempt);
    const attempts = await ok(session, "mantra_project_list", { ...P(), kind: "attempts", limit: 3 });
    expect(attempts.items.length).toBe(3);
    expect(attempts.total).toBe(5);
    expect(attempts.next_cursor).toBe("o:3");
    expect(attempts.items[0].attempt_id).toBeDefined();
    expect(attempts.items[0].environment).toBeUndefined();
  });

  test("a project id that is not under the roots is refused, as is a path in its place", async () => {
    expect((await refused(session, "mantra_project_runs", { project_id: "proj-20200101-000000-0000" })).kind).toBe("refused");
    const result = await call(session, "mantra_project_runs", { project_id: s.project }).catch(() => ({ isError: true }));
    expect(result.isError).toBe(true);
  });

  test("the run table keeps every attempt as a row, failed and partial ones included, and pages in order", async () => {
    const all = await ok(session, "mantra_project_runs", P());
    expect(all.native_schema).toBe("mantra.run-table/v1alpha1");
    expect(all.total).toBe(5);
    const byId = new Map<string, any>(all.rows.map((r: any) => [r.attempt_id, r]));
    expect(byId.get(s.okAttempt).result).toMatchObject({ objective_name: "LaplaceContinuous", converged: true });
    expect(byId.get(s.shortAttempt)).toMatchObject({ execution_state: "completed", scientific_status: "partial" });
    expect(byId.get(s.shortAttempt).result.converged).toBe(false);
    expect(byId.get(s.failedAttempt)).toMatchObject({ execution_state: "failed", result_note: "no result was recorded" });
    expect(byId.get(s.failedAttempt).run_id).toBeUndefined();
    expect(byId.get(s.failedAttempt).scientific_status).toBeUndefined();
    const paged: any[] = [];
    let cursor: string | null | undefined;
    do {
      const page: any = await ok(session, "mantra_project_runs", { ...P(), limit: 2, ...(cursor ? { cursor } : {}) });
      expect(page.rows.length).toBeLessThanOrEqual(2);
      paged.push(...page.rows);
      cursor = page.next_cursor;
    } while (cursor);
    expect(paged.map((r) => r.attempt_id)).toEqual(all.rows.map((r: any) => r.attempt_id));
  });

  test("a ref is resolved to the pin it holds now, and the pin is what is returned", async () => {
    // The ref was first set to the converged attempt and then moved. "The ref is the identity"
    // would report the converged fit here.
    const shown = await ok(session, "mantra_project_show", { ...P(), id: s.movedRef });
    expect(shown.resolved).toMatchObject({ was_ref: true, pinned_id: s.shortAttempt, given: s.movedRef });
    expect(shown.manifest.attempt_id).toBe(s.shortAttempt);
    expect(shown.manifest.scientific_status).toBe("partial");
    const pinned = await ok(session, "mantra_project_show", { ...P(), id: s.okAttempt });
    expect(pinned.resolved).toMatchObject({ was_ref: false, pinned_id: s.okAttempt });
    expect(pinned.manifest.scientific_status).toBe("success");
  });

  test("a manifest carries its payload states, and this machine's paths and identity are withheld", async () => {
    const run = await ok(session, "mantra_project_show", { ...P(), id: s.okRun });
    expect(run.kind).toBe("run");
    expect(run.payloads.length).toBeGreaterThan(3);
    for (const payload of run.payloads) expect(payload.state.state).toBe("present");
    const attempt = await ok(session, "mantra_project_show", { ...P(), id: s.okAttempt });
    expect(attempt.manifest.environment.cli_args).toEqual({ withheld: "local_path" });
    const text = JSON.stringify([run, attempt]);
    expect(text).not.toContain(s.project);
    expect(text).not.toContain(userInfo().username);
  });

  test("an unknown id is MANTRA's own error, said as one", async () => {
    const error = await refused(session, "mantra_project_show", { ...P(), id: "no-such-ref" });
    expect(error.kind).toBe("native_error");
    expect(error.message).toContain("no ref no-such-ref");
    expect(error.message).not.toContain(s.project);
  });
});

describe("models and bundles", () => {
  test("a revision's model is inspected from the store by its digest", async () => {
    const report = await ok(session, "mantra_inspect_model", { ...P(), revision_id: s.revisionId });
    expect(report.model.model_id).toBe("simple-population-initial");
    expect(report.model.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(report.report).length).toBeGreaterThan(0);
    expect(JSON.stringify(report)).not.toContain(s.project);
  });

  test("a ref name is not a revision id", async () => {
    const result = await call(session, "mantra_inspect_model", { ...P(), revision_id: s.movedRef }).catch(() => ({ isError: true }));
    expect(result.isError).toBe(true);
  });

  test("a valid bundle verifies, and an altered one is reported invalid as a result", async () => {
    const valid = await ok(session, "mantra_verify_bundle", { bundle_root: 0, path: s.validBundle });
    expect(valid.valid).toBe(true);
    expect(valid.report.errors).toEqual([]);
    const altered = await ok(session, "mantra_verify_bundle", { bundle_root: 0, path: s.alteredBundle });
    expect(altered.valid).toBe(false);
    expect(altered.report.errors.length).toBeGreaterThan(0);
    expect(JSON.stringify(altered)).not.toContain(s.bundlesRoot);
  });

  test("a bundle path cannot leave its root: '..', an absolute path, a symlink out, an unknown root", async () => {
    for (const path of ["../outside/bundle", "valid/../../outside/bundle", s.outside + "/bundle", s.escapingLink, "escape/"]) {
      const error = await refused(session, "mantra_verify_bundle", { bundle_root: 0, path });
      expect(error.kind).toBe("refused");
    }
    expect((await refused(session, "mantra_verify_bundle", { bundle_root: 3, path: "valid" })).kind).toBe("refused");
  });
});

describe("jobs", () => {
  test("a completed job reads completed, and reading it changes no file of the job", async () => {
    const dir = join(s.project, "jobs", s.okAttempt);
    const before = ["request.json", "supervisor.json", "exit.json", "progress.jsonl"].map((f) => readFileSync(join(dir, f), "utf8"));
    const status = await ok(session, "mantra_job_status", { ...P(), job_id: s.okAttempt });
    expect(status.execution_state).toBe("completed");
    expect(status.status.exit.last_progress.status).toBe("completed");
    expect(status.status.request.argv).toEqual({ withheld: "local_path" });
    expect(JSON.stringify(status)).not.toContain(s.project);
    const after = ["request.json", "supervisor.json", "exit.json", "progress.jsonl"].map((f) => readFileSync(join(dir, f), "utf8"));
    expect(after).toEqual(before);
  });

  test("a job whose supervisor is gone without an exit record is unknown, not failed and not completed", async () => {
    const status = await ok(session, "mantra_job_status", { ...P(), job_id: s.unknownJob });
    expect(status.execution_state).toBe("unknown");
    expect(status.status.exit ?? null).toBeNull();
    // Polling wrote no exit record: the job is still unknown on a second read.
    expect((await ok(session, "mantra_job_status", { ...P(), job_id: s.unknownJob })).execution_state).toBe("unknown");
  });

  test("a job id the project does not hold is refused, never an empty report", async () => {
    expect((await refused(session, "mantra_job_status", { ...P(), job_id: "fit-20200101-000000-beef" })).kind).toBe("refused");
  });
});

describe("results: execution, artifact and science stay three things", () => {
  test("a converged fit", async () => {
    const r = await ok(session, "mantra_run_result", { ...P(), attempt_id: s.okAttempt });
    expect(r.execution_state).toBe("completed");
    expect(r.scientific_status).toBe("success");
    expect(r.artifact_state.result_artifact).toMatchObject({ kind: "fit_estimates", read: "verified" });
    expect(r.result.objective_name).toBe("LaplaceContinuous");
    expect(r.result.converged).toBe(true);
    expect(r.result.uncertainty.qualification.qualified).toBe(true);
    expect(r.result.population_evaluation).toMatchObject({ total_subjects: 8, evaluated_subjects: 8, failed_subjects: 0 });
    expect(r.identity).toMatchObject({ project_id: s.projectId, attempt_id: s.okAttempt, run_id: s.okRun, revision_id: s.revisionId, view_id: s.viewId });
  });

  test("exit 0 is not convergence: a completed job whose fit did not converge", async () => {
    const r = await ok(session, "mantra_run_result", { ...P(), attempt_id: s.shortAttempt });
    expect(r.execution_state).toBe("completed");
    expect(r.execution.exit).toEqual({ kind: "exited", code: 0 });
    expect(r.scientific_status).toBe("partial");
    expect(r.result.converged).toBe(false);
    expect(r.run_table_result.converged).toBe(false);
    expect(r.result.uncertainty.qualification.qualified).toBe(false);
    expect(r.run_record.status).toBe("partial");
  });

  test("a failed attempt has no result, and none is inferred", async () => {
    const r = await ok(session, "mantra_run_result", { ...P(), attempt_id: s.failedAttempt });
    expect(r.execution_state).toBe("failed");
    expect(r.scientific_status).toBeNull();
    expect(r.result).toBeNull();
    expect(r.artifact_state.run_record).toBe("none_recorded");
    expect(r.failure).toContain("DiscreteMixingContinuous");
  });

  test("a pipeline keeps every stage: the one that ran unconverged, the one not run, and no authoritative stage", async () => {
    const r = await ok(session, "mantra_run_result", { ...P(), attempt_id: s.pipelineAttempt });
    expect(r.result.artifact_kind).toBe("fit_pipeline_result");
    expect(r.result.authoritative_stage).toBeNull();
    expect(r.result.denominators).toEqual({ planned: 2, ran: 1, failed: 0, not_run: 1 });
    expect(r.result.stages[0]).toMatchObject({ stage_id: "short", outcome: "ran", objective_name: "LaplaceContinuous", converged: false, terminal_reason: "not_converged" });
    expect(r.result.stages[1]).toMatchObject({ stage_id: "laplace", outcome: "not_run" });
    expect(r.result.stages[1].reason).toContain("earlier stage");
    expect(r.scientific_status).not.toBe("success");
  });

  test("a failed stage stays in the denominator with its own message, and nothing stands in for it", async () => {
    const r = await ok(session, "mantra_run_result", { ...P(), attempt_id: s.failedStageAttempt });
    expect(r.result.artifact_kind).toBe("fit_pipeline_result");
    expect(r.result.denominators).toEqual({ planned: 2, ran: 1, failed: 1, not_run: 0 });
    // The stage that ran is not promoted to the pipeline's result.
    expect(r.result.authoritative_stage).toBeNull();
    expect(r.result.stages[0]).toMatchObject({ stage_id: "short", outcome: "ran", objective_name: "LaplaceContinuous", converged: false });
    const failed = r.result.stages[1];
    expect(failed).toMatchObject({ stage_id: "agq", outcome: "failed" });
    expect(failed.message).toContain("125 nodes per subject exceeds the declared");
    expect(failed.cost).toMatchObject({ iterations: 0, objective_evaluations: 0 });
    // A failed stage has no objective, convergence flag or estimate to report.
    for (const key of ["objective_name", "converged", "terminal_reason"]) expect(key in failed).toBe(false);
    // The three standings, as MANTRA recorded them: the command ended, the result is partial.
    expect(r.scientific_status).toBe("partial");
    expect(r.failures_count).toBe(1);
    expect(r.scientific_status).not.toBe("success");
  });

  test("subject-level rows are withheld from the summary, and counts are kept", async () => {
    const r = await ok(session, "mantra_run_result", { ...P(), attempt_id: s.okAttempt });
    const text = JSON.stringify(r);
    expect(text).not.toContain('"predictions"');
    expect(text).not.toContain('"residuals"');
    expect(r.result.not_summarized).toContain("diagnostics");
    expect(text).not.toContain(s.project);
  });

  test("a result is named by exactly one of attempt and run, and a ref or an unknown id is refused", async () => {
    const byRun = await ok(session, "mantra_run_result", { ...P(), run_id: s.okRun });
    expect(byRun.identity.attempt_id).toBe(s.okAttempt);
    expect((await refused(session, "mantra_run_result", P())).kind).toBe("refused");
    expect((await refused(session, "mantra_run_result", { ...P(), attempt_id: s.okAttempt, run_id: s.okRun })).kind).toBe("refused");
    expect((await refused(session, "mantra_run_result", { ...P(), attempt_id: "fit-20200101-000000-beef" })).kind).toBe("refused");
  });
});

describe("artifacts that are not as recorded", () => {
  // Each test damages a copy of the store, never the shared scenario.
  async function damaged(change: (project: string, objectPath: (hex: string) => string) => void): Promise<{ session: Session; close: () => Promise<void> }> {
    const root = mkdtempSync(join(tmpdir(), "mantra-mcp-damaged-"));
    const copy = join(root, "study");
    await Bun.$`cp -R ${s.project} ${copy}`.quiet();
    change(copy, (hex) => join(copy, "objects", "sha256", hex.slice(0, 2), hex));
    const other = await connect({ mantra: s.mantra, project_roots: [root] });
    return { session: other, close: () => other.close() };
  }
  const fitDigest = async (): Promise<string> => {
    const r = await ok(session, "mantra_run_result", { ...P(), attempt_id: s.okAttempt });
    return r.artifact_state.result_artifact.sha256;
  };

  test("an altered result artifact is an artifact state, not a failed fit and not a result", async () => {
    const hex = await fitDigest();
    const d = await damaged((_, objectPath) => {
      const path = objectPath(hex);
      chmodSync(path, 0o644);
      writeFileSync(path, readFileSync(path, "utf8").replace('"converged": true', '"converged": false'));
    });
    try {
      const r = await ok(d.session, "mantra_run_result", { ...P(), attempt_id: s.okAttempt });
      expect(r.artifact_state.result_artifact.read).toBe("altered");
      expect(r.result).toBeNull();
      expect(r.execution_state).toBe("completed");
      expect(r.scientific_status).toBe("success"); // what the attempt recorded, unchanged
      expect(r.note).toContain("not about the fit");
      const payload = r.artifact_state.payloads.find((p: any) => p.sha256 === hex);
      expect(payload.state).toBe("altered");
    } finally {
      await d.close();
    }
  });

  test("a missing result artifact is missing", async () => {
    const hex = await fitDigest();
    const d = await damaged((_, objectPath) => renameSync(objectPath(hex), objectPath(hex) + ".gone"));
    try {
      const r = await ok(d.session, "mantra_run_result", { ...P(), attempt_id: s.okAttempt });
      expect(r.artifact_state.result_artifact.read).toBe("missing");
      expect(r.result).toBeNull();
      expect(r.artifact_state.payloads.find((p: any) => p.sha256 === hex).state).toBe("missing");
    } finally {
      await d.close();
    }
  });

  test("an altered model is not inspected", async () => {
    const report = await ok(session, "mantra_inspect_model", { ...P(), revision_id: s.revisionId });
    const d = await damaged((_, objectPath) => {
      const path = objectPath(report.model.sha256);
      chmodSync(path, 0o644);
      writeFileSync(path, readFileSync(path, "utf8") + "\n");
    });
    try {
      const error = await refused(d.session, "mantra_inspect_model", { ...P(), revision_id: s.revisionId });
      expect(error.kind).toBe("artifact");
      expect(error.message).toContain("altered");
    } finally {
      await d.close();
    }
  });

  test("two directories holding one project id are refused by name", async () => {
    const root = mkdtempSync(join(tmpdir(), "mantra-mcp-twins-"));
    await Bun.$`cp -R ${s.project} ${join(root, "a")}`.quiet();
    await Bun.$`cp -R ${s.project} ${join(root, "b")}`.quiet();
    const other = await connect({ mantra: s.mantra, project_roots: [root] });
    try {
      const error = await refused(other, "mantra_project_runs", P());
      expect(error.kind).toBe("refused");
      expect(error.message).toContain("two directories");
    } finally {
      await other.close();
    }
  });
});

describe("limits", () => {
  test("a block over the result limit is replaced by its outline and said to be truncated", async () => {
    const small = await connect({ mantra: s.mantra, project_roots: [s.projectsRoot], limits: { max_result_bytes: 2000, max_page_size: 2 } });
    try {
      const shown = await ok(small, "mantra_project_show", { ...P(), id: s.okRun });
      expect(shown.manifest).toMatchObject({ truncated: true, type: "object" });
      expect(shown.manifest.keys).toContain("artifacts");
      const runs = await ok(small, "mantra_project_runs", { ...P(), limit: 500 });
      expect(runs.rows.length).toBe(2);
      expect(runs.total).toBe(5);
      expect(runs.next_cursor).toBe("o:2");
    } finally {
      await small.close();
    }
  });
});
