// The project every adapter test reads: built once per test process with the pinned `mantra`, in
// a temporary directory outside any repository. Each case is one a wrong reading would get wrong.

import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubRoot, MantraRunner, pinnedMantra } from "@mantra/contract";

export interface Scenario {
  mantra: string;
  /** A directory holding the project and nothing else that is a project. */
  projectsRoot: string;
  project: string;
  projectId: string;
  revisionId: string;
  viewId: string;
  /** Completed, converged, `success`. */
  okAttempt: string;
  okRun: string;
  /** Completed with exit 0, not converged, `partial`. */
  shortAttempt: string;
  /** Failed before any result: no run record. */
  failedAttempt: string;
  /** An attempt ingested from a pipeline bundle whose second stage did not run. */
  pipelineAttempt: string;
  /** An attempt ingested from a pipeline bundle whose second stage failed: its adaptive grid is over the declared guard. */
  failedStageAttempt: string;
  /** A job with a supervisor record, no exit record and no live supervisor. */
  unknownJob: string;
  /** A ref that pointed at the converged attempt and was then moved to the unconverged one. */
  movedRef: string;
  bundlesRoot: string;
  /** Relative to `bundlesRoot`. */
  validBundle: string;
  alteredBundle: string;
  /** A symlink inside `bundlesRoot` that leads outside it. */
  escapingLink: string;
  outside: string;
}

const INPUTS = join(hubRoot(), "fixtures", "mantra", "inputs");

async function build(): Promise<Scenario> {
  const mantra = pinnedMantra();
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mantra-mcp-scenario-")));
  process.on("exit", () => rmSync(base, { recursive: true, force: true }));
  const runner = new MantraRunner({ executable: mantra, timeoutMs: 120_000 });
  const run = async (...args: string[]): Promise<any> => {
    const result = await runner.run(args);
    if (result.exitCode !== 0) throw new Error(`mantra ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim() === "" ? null : JSON.parse(result.stdout);
  };
  const runAllowingFailure = async (...args: string[]): Promise<any> => {
    const result = await runner.run(args);
    return JSON.parse(result.stdout);
  };

  const projectsRoot = join(base, "projects");
  const bundlesRoot = join(base, "bundles");
  const outside = join(base, "outside");
  mkdirSync(projectsRoot);
  mkdirSync(bundlesRoot);
  mkdirSync(outside);
  const project = join(projectsRoot, "study");
  const model = join(INPUTS, "simple_initial.model.json");
  const events = join(INPUTS, "simple_population.events.json");
  const pipeline = join(INPUTS, "pipeline-short-then-laplace.json");

  const projectDoc = await run("project", "init", "--name", "study", project);
  const revision = await run("project", "add-model", "--project", project, model);
  const data = await run("project", "add-data", "--project", project, events);
  const revisionId: string = revision.revision_id;
  const viewId: string = data.view.view_id;

  const step = async (name: string, ...flags: string[]): Promise<any> => {
    await run("project", "new-step", "--project", project, "--revision", revisionId, "--view", viewId, "--command", "fit", name, ...flags);
    return runAllowingFailure("project", "submit", "--step", join(project, "steps", name, "source"), "--wait");
  };
  const ok = await step("fit-ok");
  const short = await step("fit-short", "--", "--max-iterations", "1");
  const failed = await step("fit-refused", "--", "--optimizer", "npag");

  // A pipeline run as a standalone bundle and ingested, so the project holds a pipeline result.
  const pipelineBundle = join(bundlesRoot, "pipeline");
  await run("fit-pipeline", model, events, pipeline, "--bundle", pipelineBundle);
  const ingested = await run("project", "record-attempt", "--project", project, "--bundle", pipelineBundle);
  const pipelineAttempt: string = ingested.attempt_id ?? ingested.attempt?.attempt_id;

  // A pipeline whose second stage fails before it has a result: a 5-node grid over three random
  // effects is 125 nodes per subject, over the guard this run declares.
  const failedStageBundle = join(bundlesRoot, "pipeline-failed-stage");
  await run("fit-pipeline", model, events, join(INPUTS, "pipeline-short-then-agq-over-guard.json"), "--max-quadrature-points", "10", "--bundle", failedStageBundle);
  const ingestedFailed = await run("project", "record-attempt", "--project", project, "--bundle", failedStageBundle);
  const failedStageAttempt: string = ingestedFailed.attempt_id ?? ingestedFailed.attempt?.attempt_id;

  // A job whose supervisor is gone without an exit record: `unknown`, never a success or a failure.
  const unknownJob = "fit-20200101-000000-dead";
  const unknownDir = join(project, "jobs", unknownJob);
  cpSync(join(project, "jobs", ok.attempt_id), unknownDir, { recursive: true });
  rmSync(join(unknownDir, "exit.json"));
  const request = JSON.parse(readFileSync(join(unknownDir, "request.json"), "utf8"));
  request.job_id = unknownJob;
  writeFileSync(join(unknownDir, "request.json"), JSON.stringify(request));
  const supervisor = JSON.parse(readFileSync(join(unknownDir, "supervisor.json"), "utf8"));
  supervisor.supervisor_pid = 2147483646;
  supervisor.child_pid = 2147483645;
  supervisor.child_pgid = 2147483645;
  writeFileSync(join(unknownDir, "supervisor.json"), JSON.stringify(supervisor));

  const movedRef = "selected";
  await run("project", "set-ref", "--project", project, movedRef, ok.attempt_id);
  await run("project", "set-ref", "--project", project, movedRef, short.attempt_id);

  await run("fit", model, events, "--bundle", join(bundlesRoot, "valid"));
  cpSync(join(bundlesRoot, "valid"), join(bundlesRoot, "altered"), { recursive: true });
  const estimates = join(bundlesRoot, "altered", "estimates.json");
  writeFileSync(estimates, readFileSync(estimates, "utf8").replace('"converged": true', '"converged": false'));
  cpSync(join(bundlesRoot, "valid"), join(outside, "bundle"), { recursive: true });
  symlinkSync(join(outside, "bundle"), join(bundlesRoot, "escape"));

  return {
    mantra,
    projectsRoot,
    project,
    projectId: projectDoc.project_id,
    revisionId,
    viewId,
    okAttempt: ok.attempt_id,
    okRun: ok.run_id,
    shortAttempt: short.attempt_id,
    failedAttempt: failed.attempt_id,
    pipelineAttempt,
    failedStageAttempt,
    unknownJob,
    movedRef,
    bundlesRoot,
    validBundle: "valid",
    alteredBundle: "altered",
    escapingLink: "escape",
    outside,
  };
}

let cached: Promise<Scenario> | undefined;
export function scenario(): Promise<Scenario> {
  cached ??= build();
  return cached;
}
