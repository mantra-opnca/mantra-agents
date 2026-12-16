import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MantraRunner } from "@mantra/contract";
import { call, connect, ok, refused, type Session } from "./harness.ts";
import { scenario, type Scenario } from "./scenario.ts";

// These tests write, so they work in a copy of the scenario's project.
let s: Scenario;
let root: string;
let project: string;
let session: Session;
let runner: MantraRunner;
const config = () => ({ mantra: s.mantra, project_roots: [root], tool_groups: ["read", "write"] });
const P = () => ({ project_id: s.projectId });

async function mantra(...args: string[]): Promise<any> {
  const result = await runner.run(args);
  if (result.exitCode !== 0) throw new Error(`mantra ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim() === "" ? null : JSON.parse(result.stdout);
}

async function newStep(name: string, command: string, ...flags: string[]): Promise<void> {
  await mantra("project", "new-step", "--project", project, "--revision", s.revisionId, "--view", s.viewId, "--command", command, name, ...flags);
}

async function until(read: () => Promise<any>, done: (value: any) => boolean, ms = 30_000): Promise<any> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting; last: ${JSON.stringify(value).slice(0, 300)}`);
    await Bun.sleep(150);
  }
}

const ENDED = ["completed", "partial", "failed", "cancelled"];
const status = (sess: Session, job: string) => ok(sess, "mantra_job_status", { ...P(), job_id: job });

beforeAll(async () => {
  s = await scenario();
  root = realpathSync(mkdtempSync(join(tmpdir(), "mantra-mcp-write-")));
  project = join(root, "study");
  await Bun.$`cp -R ${s.project} ${project}`.quiet();
  runner = new MantraRunner({ executable: s.mantra, timeoutMs: 120_000 });
  await newStep("fit-again", "fit");
  await newStep("sim-long", "simulate", "--", "--replicates", "400000", "--seed", "1");
  session = await connect(config());
}, 120_000);
afterAll(async () => {
  await session?.close();
});

describe("the write group", () => {
  test("is absent unless the configuration enables it", async () => {
    const readOnly = await connect({ mantra: s.mantra, project_roots: [root] });
    try {
      const names = (await readOnly.client.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain("mantra_submit_step");
      expect(names).not.toContain("mantra_cancel_job");
      const result = await call(readOnly, "mantra_submit_step", { ...P(), step: "fit-again" }).catch(() => ({ isError: true }));
      expect(result.isError).toBe(true);
      expect(readdirSync(join(project, "jobs")).filter((j) => j.startsWith("fit-")).length).toBe(readdirSync(join(s.project, "jobs")).filter((j) => j.startsWith("fit-")).length);
    } finally {
      await readOnly.close();
    }
  });

  test("is marked as writing, and there is no tool that takes a command", async () => {
    const { tools } = await session.client.listTools();
    const submit = tools.find((t) => t.name === "mantra_submit_step")!;
    const cancel = tools.find((t) => t.name === "mantra_cancel_job")!;
    expect(submit.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
    expect(cancel.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(submit.description).toContain("CONSEQUENTIAL");
    expect(Object.keys((submit.inputSchema as any).properties).sort()).toEqual(["project_id", "step"]);
    for (const tool of tools) {
      const properties = Object.keys(((tool.inputSchema as any).properties ?? {}) as object);
      for (const forbidden of ["argv", "args", "command", "executable", "flags"]) expect(properties).not.toContain(forbidden);
    }
  });
});

describe("submit", () => {
  test("returns the receipt at once; the result read afterwards is the same science as the CLI's own submission", async () => {
    const started = Date.now();
    const submitted = await ok(session, "mantra_submit_step", { ...P(), step: "fit-again" });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(submitted.native_schema).toBe("mantra.step-receipt/v1alpha1");
    expect(submitted.receipt.project_id).toBe(s.projectId);
    expect(submitted.receipt.job_dir).toEqual({ withheld: "local_path" });
    const job = submitted.job_id;
    await until(() => status(session, job), (v) => ENDED.includes(v.execution_state));
    const result = await until(
      () => call(session, "mantra_run_result", { ...P(), attempt_id: job }),
      (r) => !r.isError,
    );
    const viaMcp = result.structuredContent;
    expect(viaMcp.execution_state).toBe("completed");
    expect(viaMcp.result.converged).toBe(true);

    // The same step submitted by the CLI itself, from the same frozen inputs.
    const viaCli = await mantra("project", "submit", "--step", join(project, "steps", "fit-again", "source"), "--wait");
    const cliResult = await ok(session, "mantra_run_result", { ...P(), attempt_id: viaCli.attempt_id });
    const digests = (r: any) => Object.fromEntries(r.artifact_state.payloads.map((p: any) => [p.kind, p.sha256]));
    const a = digests(viaMcp);
    const b = digests(cliResult);
    // Byte for byte: the scientific artifacts have the same digests whichever way the step was submitted.
    for (const kind of ["fit_estimates", "fit_configuration", "population_evaluation", "population_diagnostics", "parameter_uncertainty_request", "parameter_uncertainty_report"]) {
      expect(a[kind]).toBeDefined();
      expect(a[kind]).toBe(b[kind]);
    }
    // What differs is occurrence, and only occurrence.
    expect(viaMcp.identity.attempt_id).not.toBe(cliResult.identity.attempt_id);
    expect(viaMcp.identity.analysis_id).toBe(cliResult.identity.analysis_id);
    expect(viaMcp.identity.fingerprint).toBe(cliResult.identity.fingerprint);
  }, 60_000);

  test("twice is two attempts", async () => {
    const one = await ok(session, "mantra_submit_step", { ...P(), step: "fit-again" });
    const two = await ok(session, "mantra_submit_step", { ...P(), step: "fit-again" });
    expect(one.job_id).not.toBe(two.job_id);
    for (const job of [one.job_id, two.job_id]) await until(() => status(session, job), (v) => ENDED.includes(v.execution_state));
    const runs = await until(
      () => ok(session, "mantra_project_runs", P()),
      (t) => [one.job_id, two.job_id].every((id) => t.rows.some((r: any) => r.attempt_id === id)),
    );
    expect(runs.rows.filter((r: any) => [one.job_id, two.job_id].includes(r.attempt_id)).length).toBe(2);
  }, 60_000);

  test("a step that is not one of the project's is refused: unknown, a path, a symlink out, another project's", async () => {
    const jobsBefore = readdirSync(join(project, "jobs")).length;
    expect((await refused(session, "mantra_submit_step", { ...P(), step: "no-such-step" })).kind).toBe("refused");
    for (const step of ["../../outside", "/etc", "fit-again/../fit-ok", "a b"]) {
      const result = await call(session, "mantra_submit_step", { ...P(), step }).catch(() => ({ isError: true }));
      expect(result.isError).toBe(true);
    }
    // A step directory that is a symlink out of the project.
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "mantra-mcp-outside-")));
    await Bun.$`cp -R ${join(project, "steps", "fit-again")} ${join(outside, "stolen")}`.quiet();
    symlinkSync(join(outside, "stolen"), join(project, "steps", "linked"));
    const linked = await refused(session, "mantra_submit_step", { ...P(), step: "linked" });
    expect(linked.kind).toBe("refused");
    expect(linked.message).toContain("outside its root");
    // A step copied in from another project keeps that project's id.
    mkdirSync(join(project, "steps", "foreign", "source"), { recursive: true });
    const descriptor = JSON.parse(readFileSync(join(project, "steps", "fit-again", "source", "step.json"), "utf8"));
    descriptor.project.project_id = "proj-20200101-000000-0000";
    writeFileSync(join(project, "steps", "foreign", "source", "step.json"), JSON.stringify(descriptor));
    const foreign = await refused(session, "mantra_submit_step", { ...P(), step: "foreign" });
    expect(foreign.message).toContain("declares project");
    expect(readdirSync(join(project, "jobs")).length).toBe(jobsBefore);
  });
});

describe("a job is not the connection that started it", () => {
  test("submit, disconnect, restart the adapter, poll, cancel explicitly", async () => {
    const first = await connect(config());
    const submitted = await ok(first, "mantra_submit_step", { ...P(), step: "sim-long" });
    const job: string = submitted.job_id;
    await until(() => status(first, job), (v) => v.execution_state === "running");
    await first.close(); // the client goes away, and the adapter process with it

    await Bun.sleep(700);
    const second = await connect(config()); // a new adapter: no session database to restore
    try {
      const after = await status(second, job);
      expect(after.execution_state).toBe("running"); // "disconnect cancels the job" fails here
      // No attempt yet, so no result, and none is invented from the job's state.
      expect((await refused(second, "mantra_run_result", { ...P(), attempt_id: job })).kind).toBe("refused");

      const cancel = await ok(second, "mantra_cancel_job", { ...P(), job_id: job });
      expect(cancel.cancellation_requested).toBe(true);
      expect(cancel.state_before).toBe("running");
      expect(["cancelling", "cancelled"]).toContain(cancel.execution_state);
      const ended = await until(() => status(second, job), (v) => v.execution_state !== "cancelling" && v.execution_state !== "running");
      expect(ended.execution_state).toBe("cancelled");
      expect(ended.status.exit.cancelled).toBe(true);
      expect(ended.status.exit.result_present).toBe(false);

      const row = await until(
        () => ok(second, "mantra_project_runs", P()),
        (t) => t.rows.some((r: any) => r.attempt_id === job),
      );
      expect(row.rows.find((r: any) => r.attempt_id === job).execution_state).toBe("cancelled");
      const result = await ok(second, "mantra_run_result", { ...P(), attempt_id: job });
      expect(result.execution_state).toBe("cancelled");
      expect(result.result).toBeNull();
    } finally {
      // Whatever happened above, the long job is not left running.
      await runner.run(["job", "cancel", "--project", project, job, "--wait"]);
      await second.close();
    }
  }, 90_000);

  test("cancelling an ended job reports it as it is and writes nothing", async () => {
    const before = readdirSync(join(project, "jobs", s.okAttempt)).sort();
    const cancel = await ok(session, "mantra_cancel_job", { ...P(), job_id: s.okAttempt });
    expect(cancel).toMatchObject({ cancellation_requested: false, already_ended: true, execution_state: "completed" });
    expect(readdirSync(join(project, "jobs", s.okAttempt)).sort()).toEqual(before);
    expect((await refused(session, "mantra_cancel_job", { ...P(), job_id: "fit-20200101-000000-beef" })).kind).toBe("refused");
  });

  test("an unknown job stays unknown: a cancellation request does not make it an ending", async () => {
    const cancel = await ok(session, "mantra_cancel_job", { ...P(), job_id: s.unknownJob });
    expect(cancel.cancellation_requested).toBe(true);
    expect((await status(session, s.unknownJob)).execution_state).toBe("unknown");
  });
});
