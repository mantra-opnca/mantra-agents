#!/usr/bin/env bun
// Captures the eval fixtures: the exact requests the pinned `mantra-ui` sends, taken by running
// it headless with an agent that only writes down what it was given, and the redacted reads an
// agent makes for the project screens. Run by hand when the pinned MANTRA changes:
//
//   bun evals/capture.ts
//
// Every fixture is stamped with the MANTRA version and revision it came from.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubRoot, MantraRunner, parseRequest, pinnedMantra, pinnedMantraUi } from "@mantra/contract";
import { CliReadTools, gatherContext, modelReference } from "mantra-agents";
import { scenario } from "../packages/mcp/test/scenario.ts";

const OUT = join(hubRoot(), "evals", "fixtures", "requests");
const INPUTS = join(hubRoot(), "fixtures", "mantra", "inputs");
const MODEL = join(INPUTS, "simple_initial.model.json");
const EVENTS = join(INPUTS, "simple_population.events.json");
const REVISION = readFileSync(join(hubRoot(), ".mantra-bin", "REVISION"), "utf8").trim();

const work = realpathSync(mkdtempSync(join(tmpdir(), "mantra-agents-capture-")));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
const recorder = join(work, "recorder");
writeFileSync(recorder, '#!/bin/sh\ncat > "$REC_OUT"\necho \'{"message": "recorded", "proposals": []}\'\n');
chmodSync(recorder, 0o755);

const mantra = new MantraRunner({ executable: pinnedMantra(), timeoutMs: 120_000 });
const version = (await mantra.run(["--version"])).stdout.trim();

async function capture(name: string, opened: string[], steps: string[], question: string, project?: string, expectMarks?: string[], reference = false): Promise<void> {
  const requestPath = join(work, `${name}.json`);
  const script = [...steps.flatMap((s) => ["palette", `type:${s}`, "enter"]), "palette", `type:@${question}`, "enter", "wait-agent:60"].join(",");
  const child = Bun.spawn([pinnedMantraUi(), "--headless", "140x45", "--agent", recorder, "--script", script, "--frames", "80", ...opened], {
    env: { ...process.env, REC_OUT: requestPath },
    stdout: "ignore",
    stderr: "pipe",
  });
  if ((await child.exited) !== 0) throw new Error(`${name}: mantra-ui failed: ${await new Response(child.stderr).text()}`);
  const parsed = parseRequest(readFileSync(requestPath, "utf8"));
  if (!parsed.ok) throw new Error(`${name}: ${parsed.detail}`);
  const fixture: Record<string, unknown> = {
    captured: { mantra: version, mantra_revision: REVISION, steps, opened: opened.map((o) => (o.startsWith("--") ? o : "<path>")) },
    request: parsed.request,
  };
  if (project) {
    const tools = new CliReadTools({ mantra: pinnedMantra(), project });
    fixture.context = await gatherContext(parsed.request, tools);
  } else if (reference) {
    // What the author agent reads: `mantra model`'s operations, from the pinned executable's help.
    fixture.context = { source: "none", unavailable: [], reference: await modelReference(pinnedMantra()) };
  }
  if (expectMarks && JSON.stringify(parsed.request.screen.marks) !== JSON.stringify(expectMarks)) {
    throw new Error(`${name}: the marks are ${JSON.stringify(parsed.request.screen.marks)}, not ${JSON.stringify(expectMarks)}`);
  }
  writeFileSync(join(OUT, `${name}.json`), `${JSON.stringify(fixture, null, 1)}\n`);
  console.log(`captured ${name}`);
}

mkdirSync(OUT, { recursive: true });
const converged = join(work, "converged");
const unconverged = join(work, "unconverged");
for (const [bundle, extra] of [[converged, []], [unconverged, ["--max-iterations", "1"]]] as const) {
  const fit = await mantra.run(["fit", MODEL, EVENTS, "--bundle", bundle, ...extra]);
  if (fit.exitCode !== 0) throw new Error(`fit failed: ${fit.stderr}`);
}
const s = await scenario();

await capture("bundle-converged", [converged], [], "did this fit converge?");
await capture("bundle-unconverged", [unconverged], [], "is this fit finished?");
await capture("model-events", [MODEL, EVENTS], [], "fit this with a small iteration budget first");
await capture("model-draft", [MODEL, EVENTS], ["model draft"], "set CL's initial estimate to 5 and check the draft", undefined, undefined, true);
await capture("project-runs", ["--project", s.project], [], "which of these runs can I trust?", s.project);
await capture(
  "project-comparison",
  ["--project", s.project],
  ["select 1", "mark", "select 2", "mark", "compare"],
  "which run is better?",
  s.project,
  [s.okAttempt, s.shortAttempt],
);
