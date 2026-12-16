// What a native command needs as a file and the project does not hold as one: a run written back as
// a bundle (`mantra project materialize`), a request document a tool call carried, an output the
// adapter then reads. All of it lives under the configured work directory, outside every project,
// and none of its paths is returned to a host.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { ToolError } from "./errors.ts";
import { isObject, type Json, type JsonObject, type Native } from "./native.ts";
import { OCCURRENCE_ID, type ProjectEntry } from "./paths.ts";

export const RUN_ID = /^run-[a-z0-9-]+$/;

export interface MaterializedRun {
  attempt_id: string;
  run_id: string;
  command: string;
  /** The bundle directory. Never returned to a host. */
  directory: string;
  manifest: JsonObject;
  /** The bundle's own model package and events, as the run read them. */
  model: string;
  events: string;
}

/** The run table's row for an attempt or run id. A ref name is refused: a ref can move. */
export async function runRow(native: Native, project: ProjectEntry, id: string): Promise<JsonObject> {
  if (!OCCURRENCE_ID.test(id) && !RUN_ID.test(id)) {
    throw new ToolError("refused", `'${id}' is neither an attempt id nor a run id; a ref name is not accepted here, since a ref can move`);
  }
  const table = await native.projectRuns(project);
  const rows = Array.isArray(table.rows) ? table.rows.filter(isObject) : [];
  const row = rows.find((r) => r.attempt_id === id || r.run_id === id);
  if (!row) throw new ToolError("refused", `the project's run table has no attempt or run '${id}'`);
  if (typeof row.run_id !== "string") {
    throw new ToolError("refused", `attempt '${String(row.attempt_id)}' recorded no run, so there is nothing of it to read`);
  }
  return row;
}

/** The artifact of a bundle with this kind, by the manifest and never by a file name. */
export function artifactPath(run: MaterializedRun, kind: string): string | undefined {
  const artifacts = Array.isArray(run.manifest.artifacts) ? run.manifest.artifacts : [];
  const found = artifacts.filter((a) => isObject(a) && a.kind === kind && typeof a.path === "string");
  if (found.length !== 1) return undefined;
  const path = (found[0] as JsonObject).path as string;
  if (path.includes("..") || path.startsWith("/")) return undefined;
  return join(run.directory, path);
}

/**
 * A recorded run as a standalone bundle under the work directory. MANTRA writes it and MANTRA's
 * verifier is asked about it on every use, so a bundle altered since it was written is written
 * again and never read.
 */
export async function materializeRun(native: Native, config: Config, project: ProjectEntry, id: string): Promise<MaterializedRun> {
  const row = await runRow(native, project, id);
  const runId = String(row.run_id);
  const parent = join(config.workDir, project.project_id, "runs");
  mkdirSync(parent, { recursive: true });
  const directory = join(parent, runId);
  if (existsSync(directory)) {
    const report = await native.verifyBundle(directory).catch(() => null);
    if (!isObject(report) || report.valid !== true) rmSync(directory, { recursive: true, force: true });
  }
  if (!existsSync(directory)) {
    await native.json(["project", "materialize", "--project", project.directory, "--bundle", directory, runId], "mantra project materialize", {
      project,
      timeoutMs: config.limits.computeTimeoutMs,
    });
  }
  let manifest: Json;
  try {
    manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as Json;
  } catch {
    throw new ToolError("malformed_native_output", "the materialized bundle has no readable manifest");
  }
  if (!isObject(manifest)) throw new ToolError("malformed_native_output", "the materialized bundle's manifest is not an object");
  const model = join(directory, "model", "package.json");
  const events = join(directory, "events.json");
  if (!existsSync(model) || !existsSync(events)) {
    throw new ToolError("artifact", `run '${runId}' materializes without its model or its events (a withheld or collected payload); it cannot be analysed here`);
  }
  return { attempt_id: String(row.attempt_id), run_id: runId, command: String(row.command ?? manifest.command ?? ""), directory, manifest, model, events };
}

/** A directory for one call's request documents and outputs, removed when the call ends. */
export async function withScratch<T>(config: Config, run: (directory: string) => Promise<T>): Promise<T> {
  const parent = join(config.workDir, "scratch");
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, "call-"));
  try {
    return await run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Writes a request document a tool call carried, held to the schema the command reads. */
export function writeRequest(directory: string, name: string, document: Record<string, unknown>, schemas: readonly string[]): string {
  const schema = document.schema_version;
  if (typeof schema !== "string" || !schemas.includes(schema)) {
    throw new ToolError("refused", `the request's schema_version is '${String(schema)}'; this tool passes ${schemas.map((s) => `'${s}'`).join(" or ")}`);
  }
  const path = join(directory, name);
  writeFileSync(path, JSON.stringify(document));
  return path;
}

export function readOutput(path: string, what: string, maxBytes: number): JsonObject {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ToolError("malformed_native_output", `${what} wrote no output`);
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw new ToolError("limit", `${what} wrote more than the adapter's artifact limit`);
  let doc: Json;
  try {
    doc = JSON.parse(text) as Json;
  } catch {
    throw new ToolError("malformed_native_output", `${what} did not write JSON`);
  }
  if (!isObject(doc)) throw new ToolError("malformed_native_output", `${what} did not write a JSON object`);
  return doc;
}
