#!/usr/bin/env bun
// Writes `fixtures/mcp/`: the adapter's tool manifest and one recorded session over stdio, taken
// with the MCP SDK's client against the pinned `mantra`. The session covers a converged fit, an
// unconverged one, a failed attempt, an unknown job, a valid and an altered bundle, and a refused
// request. Ids carry the time they were made; nothing here is a path on this machine.
//
//   bun packages/mcp/scripts/capture-samples.ts

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hubRoot } from "@mantra/contract";
import { connect } from "../test/harness.ts";
import { scenario } from "../test/scenario.ts";

const OUT = join(hubRoot(), "fixtures", "mcp");
mkdirSync(OUT, { recursive: true });
const s = await scenario();
const session = await connect({ mantra: s.mantra, project_roots: [s.projectsRoot], bundle_roots: [s.bundlesRoot] });
const revision = readFileSync(join(hubRoot(), ".mantra-bin", "REVISION"), "utf8").trim();

const tools = await session.client.listTools();
writeFileSync(join(OUT, "tools-list.json"), `${JSON.stringify({ mantra_revision: revision, ...tools }, null, 1)}\n`);

const calls: [string, string, Record<string, unknown>][] = [
  ["capabilities", "mantra_capabilities", {}],
  ["project list", "mantra_project_list", {}],
  ["run table", "mantra_project_runs", { project_id: s.projectId }],
  ["a converged fit", "mantra_run_result", { project_id: s.projectId, attempt_id: s.okAttempt }],
  ["a completed, unconverged fit (partial)", "mantra_run_result", { project_id: s.projectId, attempt_id: s.shortAttempt }],
  ["a failed attempt with no result", "mantra_run_result", { project_id: s.projectId, attempt_id: s.failedAttempt }],
  ["a pipeline whose second stage did not run", "mantra_run_result", { project_id: s.projectId, attempt_id: s.pipelineAttempt }],
  ["a job whose state is unknown", "mantra_job_status", { project_id: s.projectId, job_id: s.unknownJob }],
  ["a valid bundle", "mantra_verify_bundle", { bundle_root: 0, path: s.validBundle }],
  ["an altered bundle", "mantra_verify_bundle", { bundle_root: 0, path: s.alteredBundle }],
  ["a path outside the configured root (refused)", "mantra_verify_bundle", { bundle_root: 0, path: "../outside" }],
  ["a project id this adapter was not given (refused)", "mantra_project_runs", { project_id: "proj-20200101-000000-0000" }],
];
const exchanges = [];
for (const [what, name, args] of calls) {
  const result = await session.client.callTool({ name, arguments: args });
  exchanges.push({ what, request: { method: "tools/call", params: { name, arguments: args } }, result: { isError: result.isError ?? false, structuredContent: result.structuredContent } });
}
writeFileSync(join(OUT, "session.json"), `${JSON.stringify({ mantra_revision: revision, client: "@modelcontextprotocol/client 2.5.0", exchanges }, null, 1)}\n`);
await session.close();
const text = readFileSync(join(OUT, "session.json"), "utf8");
if (text.includes(s.projectsRoot) || text.includes(s.bundlesRoot) || /\/(Users|private|var|tmp)\//.test(text)) throw new Error("the recorded session holds a local path");
console.log(`wrote ${exchanges.length} exchanges and ${tools.tools.length} tools`);
