import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubRoot } from "@mantra/contract";
import { call, connect, ok, refused, type Session } from "./harness.ts";
import { scenario, type Scenario } from "./scenario.ts";

// The tools beyond #311's first ten: model reads, analyses of a recorded run, steps written from a
// typed request, revisions derived by typed operations, and figures. They write, so they work in a
// copy of the scenario's project, with a work directory of their own.
let s: Scenario;
let root: string;
let work: string;
let project: string;
let session: Session;
const P = () => ({ project_id: s.projectId });
const input = (name: string) => JSON.parse(readFileSync(join(hubRoot(), "fixtures", "mantra", "inputs", name), "utf8"));
const ENDED = ["completed", "partial", "failed", "cancelled"];

async function until(read: () => Promise<any>, done: (value: any) => boolean, ms = 60_000): Promise<any> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting; last: ${JSON.stringify(value).slice(0, 300)}`);
    await Bun.sleep(150);
  }
}

/** Submits a step and waits for its attempt to be recorded. */
async function runStep(step: string): Promise<string> {
  const submitted = await ok(session, "mantra_submit_step", { ...P(), step });
  await until(() => ok(session, "mantra_job_status", { ...P(), job_id: submitted.job_id }), (v) => ENDED.includes(v.execution_state));
  await until(() => call(session, "mantra_run_result", { ...P(), attempt_id: submitted.job_id }), (r) => !r.isError);
  return submitted.job_id;
}

let simulation: string;

beforeAll(async () => {
  s = await scenario();
  root = realpathSync(mkdtempSync(join(tmpdir(), "mantra-mcp-extended-")));
  work = realpathSync(mkdtempSync(join(tmpdir(), "mantra-mcp-work-")));
  project = join(root, "study");
  await Bun.$`cp -R ${s.project} ${project}`.quiet();
  session = await connect({ mantra: s.mantra, project_roots: [root], tool_groups: ["read", "write"], work_dir: work });
}, 120_000);
afterAll(async () => {
  await session?.close();
});

const READS = ["mantra_model_read", "mantra_model_explain", "mantra_objective_decomposition", "mantra_identifiability", "mantra_predictive_check", "mantra_figures"];
const WRITES = ["mantra_new_step", "mantra_new_model", "mantra_transform_revision", "mantra_add_starter_plotset", "mantra_render_plotset"];

describe("the tool list", () => {
  test("a read-only configuration has the reads and none of the tools that write", async () => {
    const readOnly = await connect({ mantra: s.mantra, project_roots: [root], work_dir: work });
    try {
      const names = (await readOnly.client.listTools()).tools.map((t) => t.name);
      for (const name of READS) expect(names).toContain(name);
      for (const name of WRITES) expect(names).not.toContain(name);
    } finally {
      await readOnly.close();
    }
  });

  test("the reads are marked read-only and the writers are not; no tool takes a command line", async () => {
    const { tools } = await session.client.listTools();
    for (const name of READS) expect(tools.find((t) => t.name === name)!.annotations).toMatchObject({ readOnlyHint: true });
    for (const name of WRITES) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
      expect(tool.description).toContain("WRITES");
    }
    for (const tool of tools) {
      const properties = Object.keys(((tool.inputSchema as any).properties ?? {}) as object);
      for (const forbidden of ["argv", "args", "command", "executable", "flags"]) expect(properties).not.toContain(forbidden);
    }
  });

  test("a work directory inside a project root is refused at startup", async () => {
    await expect(connect({ mantra: s.mantra, project_roots: [root], work_dir: project })).rejects.toThrow();
  });
});

describe("model reads", () => {
  test("the listing, the check and the status are MANTRA's own reports of the stored package", async () => {
    const listing = await ok(session, "mantra_model_read", { ...P(), revision_id: s.revisionId, report: "listing" });
    expect(listing.report.compiles).toBe(true);
    expect(JSON.stringify(listing.report)).toContain("CL");
    const check = await ok(session, "mantra_model_read", { ...P(), revision_id: s.revisionId, report: "check" });
    expect(check.report.compiles).toBe(true);
    const status = await ok(session, "mantra_model_read", { ...P(), revision_id: s.revisionId, report: "status" });
    expect(status.report.ready ?? status.report.status?.ready).toBe(true);
    const map = await ok(session, "mantra_model_read", { ...P(), revision_id: s.revisionId, report: "map" });
    expect(map.report.schema_version).toStartWith("mantra.model-map/");
    for (const result of [listing, check, status, map]) expect(JSON.stringify(result)).not.toContain(root);
  });

  test("a ref name is not a revision", async () => {
    const result = await call(session, "mantra_model_read", { ...P(), revision_id: s.movedRef, report: "listing" }).catch(() => ({ isError: true }));
    expect(result.isError).toBe(true);
  });

  test("explain lists the operations a transform takes, and one operation's fields", async () => {
    const kinds = await ok(session, "mantra_model_explain", { topic: "operation" });
    expect(JSON.stringify(kinds.explanation)).toContain("set_initial");
    const one = await ok(session, "mantra_model_explain", { topic: "operation", kind: "set_initial" });
    expect(one.explanation.fields.map((f: any) => f.name)).toEqual(["parameter", "value"]);
  });
});

describe("review against a view, and a new model", () => {
  test("a review reads the view's events, and an evaluation is counted without a subject's rows", async () => {
    const plain = await ok(session, "mantra_model_read", { ...P(), revision_id: s.revisionId, report: "review" });
    expect(plain.report.data ?? null).toBeNull();
    const read = await ok(session, "mantra_model_read", { ...P(), revision_id: s.revisionId, report: "review", view_id: s.viewId, evaluate: true });
    expect(read.view_id).toBe(s.viewId);
    expect(read.report.data.covariate_check.state).toBe("passed");
    expect(read.report.data.evaluation.records).toBe(64);
    expect(read.report.data.evaluation.records_by_state.observed).toBe(64);
    expect(read.report.data.evaluation.first_records).toEqual({ withheld: "subject_level", count: 6 });
    expect(read.report.data.evaluation.first_subject).toEqual({ withheld: "subject_level" });
    expect(JSON.stringify(read)).not.toContain("simple-01");
    expect(JSON.stringify(read)).not.toContain(root);
    expect((await refused(session, "mantra_model_read", { ...P(), revision_id: s.revisionId, report: "review", evaluate: true })).message).toContain("view_id");
    expect((await refused(session, "mantra_model_read", { ...P(), revision_id: s.revisionId, report: "listing", view_id: s.viewId })).message).toContain("review");
  });

  test("a template becomes a root revision; an empty model is registered only with what completes it", async () => {
    const count = async () => (await ok(session, "mantra_project_list", P())).manifest_counts.revisions;
    const templates = await ok(session, "mantra_model_explain", { topic: "template" });
    expect(templates.explanation.templates.map((t: any) => t.name)).toContain("two_compartment_iv");
    const before = await count();

    const made = await ok(session, "mantra_new_model", { ...P(), model_id: "two-cpt", template: "two_compartment_iv", operations: [{ kind: "set_initial", parameter: "CL", value: 3 }], name: "two-cpt" });
    expect(made.revision_id).toMatch(/^rev:[0-9a-f]{64}$/);
    expect(made.model.model_id).toBe("two-cpt");
    expect(made.operations).toEqual([{ kind: "set_initial", parameter: "CL", value: 3 }]);
    const shown = await ok(session, "mantra_project_show", { ...P(), id: made.revision_id });
    expect(shown.manifest.derivation.kind).toBe("created");
    const listing = await ok(session, "mantra_model_read", { ...P(), revision_id: made.revision_id, report: "listing" });
    expect(listing.report.compiles).toBe(true);
    expect(JSON.stringify(made)).not.toContain(work);

    // From nothing: the operations of a component kind's own example build a model that compiles.
    const example = (await ok(session, "mantra_model_explain", { topic: "component", kind: "generic_ode" })).explanation.example;
    expect(example.base).toBe("empty");
    const built = await ok(session, "mantra_new_model", { ...P(), model_id: "from-nothing", operations: example.operations });
    const check = await ok(session, "mantra_model_read", { ...P(), revision_id: built.revision_id, report: "check" });
    expect(check.report.compiles).toBe(true);
    expect(await count()).toBe(before + 2);

    const empty = await refused(session, "mantra_new_model", { ...P(), model_id: "nothing" });
    expect(empty.kind).toBe("refused");
    const half = await refused(session, "mantra_new_model", { ...P(), model_id: "half", operations: [{ kind: "add_parameter", id: "CL", value: 4, unit: "L/h", domain: "positive", role: "structural" }] });
    expect(half.message).toContain("does not compile");
    const patch = await refused(session, "mantra_new_model", { ...P(), model_id: "patched", template: "two_compartment_iv", operations: [{ kind: "json_patch", patch: [] }] });
    expect(patch.kind).toBe("refused");
    const unknown = await refused(session, "mantra_new_model", { ...P(), model_id: "x", template: "no_such_template" });
    expect(unknown.kind).toBe("native_error");
    expect(await count()).toBe(before + 2);
    expect(readdirSync(join(work, "scratch"))).toEqual([]);
  }, 60_000);
});

describe("transform", () => {
  test("registers a new revision with its operations and diff; the source is unchanged", async () => {
    const before = await ok(session, "mantra_project_show", { ...P(), id: s.revisionId });
    const result = await ok(session, "mantra_transform_revision", {
      ...P(),
      revision_id: s.revisionId,
      operations: [{ kind: "set_initial", parameter: "CL", value: 4.5 }],
      note: "a higher start",
    });
    expect(result.revision_id).toMatch(/^rev:[0-9a-f]{64}$/);
    expect(result.revision_id).not.toBe(s.revisionId);
    expect(result.capture).toBe("recorded");
    expect(result.diff.changes).toEqual([{ path: "scientific_model.parameters[id=CL].value", change: "changed", before: 4.2, after: 4.5 }]);
    const after = await ok(session, "mantra_project_show", { ...P(), id: s.revisionId });
    expect(after.manifest).toEqual(before.manifest);
    const derived = await ok(session, "mantra_model_read", { ...P(), revision_id: result.revision_id, report: "check" });
    expect(derived.report.compiles).toBe(true);
    expect(JSON.stringify(result)).not.toContain(work);
    expect(JSON.stringify(result)).not.toContain(process.env.USER ?? "\u0000");
  });

  test("a raw patch, a no-op and an operation MANTRA does not know are refused, and nothing is registered", async () => {
    const count = async () => (await ok(session, "mantra_project_list", P())).manifest_counts.revisions;
    const before = await count();
    const patch = await refused(session, "mantra_transform_revision", { ...P(), revision_id: s.revisionId, operations: [{ kind: "json_patch", patch: [] }] });
    expect(patch.kind).toBe("refused");
    const noop = await refused(session, "mantra_transform_revision", { ...P(), revision_id: s.revisionId, operations: [{ kind: "set_initial", parameter: "CL", value: 4.2 }] });
    expect(noop.kind).toBe("native_error");
    const unknown = await refused(session, "mantra_transform_revision", { ...P(), revision_id: s.revisionId, operations: [{ kind: "make_it_fit" }] });
    expect(unknown.kind).toBe("native_error");
    expect(await count()).toBe(before);
  });
});

describe("a step from a typed request", () => {
  test("is written and not run; a simulation of a fit then runs through submit", async () => {
    const jobs = () => readdirSync(join(project, "jobs")).length;
    const before = jobs();
    const written = await ok(session, "mantra_new_step", {
      ...P(),
      name: "sim-of-fit",
      revision_id: s.revisionId,
      view_id: s.viewId,
      analysis: { command: "simulate", fit_run: s.okAttempt, replicates: 20, seed: 7, with_variability: true },
    });
    expect(written.written).toBe(true);
    expect(written.submitted).toBe(false);
    expect(written.analysis.command).toBe("simulate");
    expect(written.analysis.arguments).toContain("--replicates");
    expect(written.fit_run.attempt_id).toBe(s.okAttempt);
    expect(JSON.stringify(written)).not.toContain(work);
    expect(jobs()).toBe(before);
    expect(existsSync(join(project, "steps", "sim-of-fit", "source", "step.json"))).toBe(true);

    simulation = await runStep("sim-of-fit");
    const result = await ok(session, "mantra_run_result", { ...P(), attempt_id: simulation });
    expect(result.execution_state).toBe("completed");
    expect(result.identity.command).toBe("simulate");
    expect(result.artifact_state.payloads.map((p: any) => p.kind)).toContain("simulation_report");
  }, 90_000);

  test("a name in use, a flag outside the schema, a ref and a fit_run that is no fit are refused", async () => {
    const base = { ...P(), revision_id: s.revisionId, view_id: s.viewId };
    const again = await refused(session, "mantra_new_step", { ...base, name: "sim-of-fit", analysis: { command: "simulate" } });
    expect(again.message).toContain("already has a step");
    const extra = await call(session, "mantra_new_step", { ...base, name: "extra", analysis: { command: "fit", bundle: "/tmp/x" } }).catch(() => ({ isError: true }));
    expect(extra.isError).toBe(true);
    const other = await call(session, "mantra_new_step", { ...base, name: "other", analysis: { command: "verify-bundle" } }).catch(() => ({ isError: true }));
    expect(other.isError).toBe(true);
    const ref = await refused(session, "mantra_new_step", { ...base, name: "by-ref", analysis: { command: "simulate", fit_run: s.movedRef } });
    expect(ref.message).toContain("ref");
    const notFit = await refused(session, "mantra_new_step", { ...base, name: "not-fit", analysis: { command: "simulate", fit_run: simulation } });
    expect(notFit.message).toContain("fit_estimates");
    for (const name of ["extra", "other", "by-ref", "not-fit"]) expect(existsSync(join(project, "steps", name))).toBe(false);
  });

  test("a fit's flags are MANTRA's to accept: an optimizer it does not have is its refusal", async () => {
    const base = { ...P(), revision_id: s.revisionId, view_id: s.viewId };
    const written = await ok(session, "mantra_new_step", { ...base, name: "fit-one-iteration", analysis: { command: "fit", max_iterations: 1 } });
    expect(written.analysis.arguments).toEqual(["--max-iterations", "1"]);
    const attempt = await runStep("fit-one-iteration");
    const result = await ok(session, "mantra_run_result", { ...P(), attempt_id: attempt });
    // Completed and not converged: the step ran as declared, and its standing is its own.
    expect(result.execution_state).toBe("completed");
    expect(result.result.converged).toBe(false);
    const bad = await refused(session, "mantra_new_step", { ...base, name: "fit-bad", analysis: { command: "fit", optimizer: "no-such-optimizer" } });
    expect(bad.kind).toBe("native_error");
  }, 90_000);

  test("an exploration's request travels with the step and its run is recorded", async () => {
    const written = await ok(session, "mantra_new_step", {
      ...P(),
      name: "grid",
      revision_id: s.revisionId,
      view_id: s.viewId,
      analysis: { command: "explore", request: input("exploration.grid.request.json") },
    });
    expect(written.analysis.command).toBe("explore");
    const attempt = await runStep("grid");
    const result = await ok(session, "mantra_run_result", { ...P(), attempt_id: attempt });
    expect(result.execution_state).toBe("completed");
    expect(result.identity.command).toBe("explore");
    const wrong = await refused(session, "mantra_new_step", {
      ...P(),
      name: "grid-wrong",
      revision_id: s.revisionId,
      view_id: s.viewId,
      analysis: { command: "explore", request: input("vpc.request.json") },
    });
    expect(wrong.kind).toBe("refused");
  }, 90_000);
});

describe("analyses of a recorded run", () => {
  test("a VPC of the fit against its simulation keeps the replicates and names its sources by id", async () => {
    const check = await ok(session, "mantra_predictive_check", { ...P(), check: "vpc", fit_run: s.okAttempt, simulation_run: simulation, request: input("vpc.request.json") });
    expect(check.native_schema).toBe("mantra.vpc-summary/v1alpha1");
    expect(check.summary.replicates).toBe(20);
    expect(check.summary.sources.fit_bundle).toBe(s.okAttempt);
    expect(check.summary.sources.simulation_bundle).toBe(simulation);
    expect(check.summary.strata[0].bins.length).toBeGreaterThan(0);
    expect(JSON.stringify(check)).not.toContain(work);
    // Nothing of it is recorded in the project.
    expect(readdirSync(work).sort()).toEqual([s.projectId, "scratch"].sort());
    expect(readdirSync(join(work, "scratch"))).toEqual([]);
  }, 60_000);

  test("the two runs are not interchangeable, and a request of another kind is MANTRA's refusal", async () => {
    const swapped = await refused(session, "mantra_predictive_check", { ...P(), check: "vpc", fit_run: simulation, simulation_run: s.okAttempt, request: input("vpc.request.json") });
    expect(swapped.kind).toBe("refused");
    const noRun = await refused(session, "mantra_predictive_check", { ...P(), check: "vpc", fit_run: s.failedAttempt, simulation_run: simulation, request: input("vpc.request.json") });
    expect(noRun.message).toContain("recorded no run");
    const wrong = await refused(session, "mantra_predictive_check", { ...P(), check: "vpc", fit_run: s.okAttempt, simulation_run: simulation, request: input("identifiability.post_fit.request.json") });
    expect(wrong.kind).toBe("native_error");
    const none = await refused(session, "mantra_predictive_check", { ...P(), check: "vpc", fit_run: s.okAttempt, simulation_run: simulation, request: { quantiles: [0.5] } });
    expect(none.kind).toBe("refused");
  }, 60_000);

  test("an objective is decomposed under its own name, with no unit rows", async () => {
    const one = await ok(session, "mantra_objective_decomposition", { ...P(), run: s.okAttempt });
    expect(one.native_schema).toBe("mantra.objective-decomposition-report/v1alpha1");
    expect(one.report.population.objective_name).toBe("LaplaceContinuous");
    expect(one.report.population.total_subjects).toBe(8);
    expect(one.report.units).toBeUndefined();
    const both = await ok(session, "mantra_objective_decomposition", { ...P(), run: s.okRun, against: s.shortAttempt });
    expect(both.run.attempt_id).toBe(s.okAttempt);
    expect(both.against.attempt_id).toBe(s.shortAttempt);
    expect(JSON.stringify(both.report)).toContain("delta");
    const ref = await refused(session, "mantra_objective_decomposition", { ...P(), run: s.movedRef });
    expect(ref.message).toContain("ref");
  }, 60_000);

  test("identifiability is reported in the report's own qualified words", async () => {
    const request = input("identifiability.post_fit.request.json");
    const assessed = await ok(session, "mantra_identifiability", { ...P(), run: s.okAttempt, request });
    expect(assessed.native_schema).toBe("mantra.identifiability-report/v1alpha1");
    expect(assessed.state).toBe(assessed.report.state);
    expect(assessed.state).not.toBe("identifiable");
    expect(assessed.report.operator.kind).toBe("population_laplace_nll_observed_hessian");
    const notFit = await refused(session, "mantra_identifiability", { ...P(), run: simulation, request });
    expect(notFit.message).toContain("post_fit");
    const wrong = await refused(session, "mantra_identifiability", { ...P(), run: s.okAttempt, request: input("vpc.request.json") });
    expect(wrong.kind).toBe("refused");
  }, 60_000);
});

describe("figures", () => {
  let plotset: string;
  let figures: any[];

  test("a starter plotset is recorded and drawn only when asked", async () => {
    const none = await ok(session, "mantra_figures", P());
    expect(none.total).toBe(0);
    const half = await refused(session, "mantra_add_starter_plotset", { ...P(), fit: s.okAttempt, simulation });
    expect(half.kind).toBe("refused");
    const added = await ok(session, "mantra_add_starter_plotset", { ...P(), fit: s.okAttempt, simulation, vpc_request: input("vpc.request.json"), name: "diag" });
    plotset = added.plotset_id;
    expect(plotset).toMatch(/^pls:[0-9a-f]{64}$/);
    expect(added.plots.map((p: any) => p.name)).toContain("vpc");
    expect((await ok(session, "mantra_figures", P())).total).toBe(0);

    const drawn = await ok(session, "mantra_render_plotset", { ...P(), plotset_id: plotset, plots: ["trace", "vpc", "observations"] });
    expect(drawn.planned).toBe(3);
    expect(drawn.failed).toBe(0);
    figures = (await ok(session, "mantra_figures", P())).figures;
    expect(figures.map((f) => f.plot).sort()).toEqual(["observations", "trace", "vpc"]);
    const again = await ok(session, "mantra_render_plotset", { ...P(), plotset_id: plotset, plots: ["trace"] });
    expect(again.plots[0].outcome).toBe("unchanged");
    expect((await ok(session, "mantra_figures", P())).total).toBe(3);
  }, 120_000);

  test("a figure of statistics is served as its recorded bytes; one of subjects' records is not", async () => {
    const trace = figures.find((f) => f.plot === "trace");
    const observations = figures.find((f) => f.plot === "observations");
    expect(trace.subject_level).toBe(false);
    expect(observations.subject_level).toBe(true);
    expect(observations.resources).toBeNull();
    const svg = await session.client.readResource({ uri: trace.resources.svg });
    expect((svg.contents[0] as any).mimeType).toBe("image/svg+xml");
    expect((svg.contents[0] as any).text).toContain("<svg");
    const png = await session.client.readResource({ uri: trace.resources.png });
    expect(Buffer.from((png.contents[0] as any).blob, "base64").subarray(1, 4).toString("latin1")).toBe("PNG");
    const hidden = `mantra://project/${s.projectId}/figure/${observations.figure_id.slice(4)}/svg`;
    await expect(session.client.readResource({ uri: hidden })).rejects.toThrow(/subjects' records/);
    await expect(session.client.readResource({ uri: `mantra://project/${s.projectId}/figure/${"0".repeat(64)}/svg` })).rejects.toThrow(/no figure/);
    await expect(session.client.readResource({ uri: trace.resources.svg.replace(/svg$/, "html") })).rejects.toThrow(/svg or png/);

    const allowed = await connect({ mantra: s.mantra, project_roots: [root], work_dir: work, allow_subject_level_resources: true });
    try {
      const served = await allowed.client.readResource({ uri: hidden });
      expect((served.contents[0] as any).text).toContain("<svg");
    } finally {
      await allowed.close();
    }
  }, 60_000);
});
