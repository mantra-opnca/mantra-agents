import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { isObject, type Json, type JsonObject, type MantraRunner, type RunResult } from "@mantra/contract";
import type { Config } from "./config.ts";
import { ToolError } from "./errors.ts";
import { SHA256_HEX, type ProjectEntry } from "./paths.ts";

/** The native schema versions this adapter reads. Anything else is a compatibility error. */
export const NATIVE_SCHEMAS = {
  project: "mantra.project/v1alpha1",
  project_refs: "mantra.project-refs/v1alpha1",
  run_table: "mantra.run-table/v1alpha1",
  attempt: "mantra.attempt/v1alpha1",
  run_record: "mantra.run-record/v1alpha1",
  job_status: "mantra.job-status/v1alpha1",
  step_receipt: "mantra.step-receipt/v1alpha1",
  pipeline_submission: "mantra.pipeline-submission/v1alpha1",
  project_show: "mantra.project-show/v1alpha1",
  fit_pipeline_result: "mantra.fit-pipeline-result/v1alpha1",
  stage_result: "mantra.stage-result/v1alpha1",
} as const;

export { isObject, type Json, type JsonObject };

export function expectSchema(doc: unknown, expected: string, what: string): JsonObject {
  if (!isObject(doc)) throw new ToolError("malformed_native_output", `${what} is not a JSON object`);
  if (doc.schema_version !== expected) {
    throw new ToolError(
      "compatibility",
      `${what} is '${String(doc.schema_version)}', and this adapter reads '${expected}'; it does not reinterpret another version`,
    );
  }
  return doc;
}

export interface Digest {
  algorithm: string;
  hex: string;
  size_bytes: number;
}

export type ObjectRead =
  | { state: "verified"; bytes: Uint8Array }
  | { state: "missing" | "altered" | "too_large" | "unsupported_digest"; detail: string };

export class Native {
  constructor(
    readonly runner: MantraRunner,
    readonly config: Config,
    readonly mantraVersion: string,
  ) {}

  /** Replaces a project's directory in native text, so an error message carries no local path. */
  private scrub(text: string, project?: ProjectEntry): string {
    let out = text;
    if (project) out = out.split(project.directory).join("<project>");
    for (const [i, root] of this.config.projectRoots.entries()) out = out.split(root).join(`<project_root_${i}>`);
    for (const [i, root] of this.config.bundleRoots.entries()) out = out.split(root).join(`<bundle_root_${i}>`);
    out = out.split(this.config.workDir).join("<work>");
    return out;
  }

  /** A native error message fit to return: no local path, and bounded. */
  scrubbed(stderr: string, project?: ProjectEntry): string {
    return this.scrub(stderr.trim(), project).slice(0, 2000) || "no message";
  }

  /** Runs a command for what it writes rather than what it prints; stdout is returned unparsed. */
  async exec(args: readonly string[], what: string, options: { project?: ProjectEntry; okExit?: readonly number[]; timeoutMs?: number } = {}): Promise<RunResult> {
    const result = await this.runner.run(args, { timeoutMs: options.timeoutMs ?? this.config.limits.readTimeoutMs });
    this.check(result, what, options.project, options.okExit);
    return result;
  }

  private check(result: RunResult, what: string, project?: ProjectEntry, okExit: readonly number[] = [0]): void {
    if (result.timedOut) throw new ToolError("limit", `${what} did not finish within the adapter's time limit`);
    if (result.overflowed) {
      throw new ToolError("limit", `${what} printed more than the adapter's output limit; nothing of it was read`);
    }
    if (result.exitCode === null || !okExit.includes(result.exitCode)) {
      const stderr = this.scrub(result.stderr.trim(), project).slice(0, 2000);
      throw new ToolError("native_error", `${what} failed (exit ${result.exitCode}): ${stderr || "no message"}`);
    }
  }

  private parse(result: RunResult, what: string): Json {
    try {
      return JSON.parse(result.stdout) as Json;
    } catch {
      throw new ToolError("malformed_native_output", `${what} did not print JSON on stdout`);
    }
  }

  async json(
    args: readonly string[],
    what: string,
    options: { project?: ProjectEntry; okExit?: readonly number[]; timeoutMs?: number } = {},
  ): Promise<Json> {
    const result = await this.runner.run(args, { timeoutMs: options.timeoutMs ?? this.config.limits.readTimeoutMs });
    this.check(result, what, options.project, options.okExit);
    return this.parse(result, what);
  }

  projectLs(project: ProjectEntry): Promise<Json> {
    return this.json(["project", "ls", "--project", project.directory], "mantra project ls", { project });
  }

  async projectRuns(project: ProjectEntry): Promise<JsonObject> {
    const doc = await this.json(["project", "runs", "--project", project.directory], "mantra project runs", { project });
    return expectSchema(doc, NATIVE_SCHEMAS.run_table, "the run table");
  }

  /** `{schema_version: mantra.project-show/v1alpha1, kind, id, manifest, payloads}`; `payloads` is null without `--payloads`. */
  projectShow(project: ProjectEntry, id: string, payloads: boolean): Promise<Json> {
    const args = ["project", "show", "--project", project.directory, id];
    if (payloads) args.push("--payloads");
    return this.json(args, "mantra project show", { project });
  }

  async jobStatus(project: ProjectEntry, jobId: string): Promise<JsonObject> {
    // `job status` fails for a job it cannot find; the directory is checked first so an unknown id
    // is the adapter's own refusal, named as such.
    const directory = join(project.directory, "jobs", jobId);
    if (!existsSync(join(directory, "request.json"))) {
      throw new ToolError("refused", `no job '${jobId}' under the project's jobs directory`);
    }
    const doc = await this.json(["job", "status", "--project", project.directory, jobId], "mantra job status", { project });
    return expectSchema(doc, NATIVE_SCHEMAS.job_status, "the job status report");
  }

  inspectModel(modelPath: string, project?: ProjectEntry): Promise<Json> {
    return this.json(["inspect-model", modelPath], "mantra inspect-model", { project });
  }

  /** `verify-bundle` exits 1 for an invalid bundle and still prints its report; both are results. */
  verifyBundle(bundlePath: string): Promise<Json> {
    return this.json(["verify-bundle", bundlePath], "mantra verify-bundle", { okExit: [0, 1] });
  }

  /** Where the store keeps a digest's bytes (`docs/project-contract.md` section 8). */
  objectPath(project: ProjectEntry, hex: string): string {
    if (!SHA256_HEX.test(hex)) throw new ToolError("refused", "an object is named by 64 lowercase hex digits");
    return join(project.directory, "objects", "sha256", hex.slice(0, 2), hex);
  }

  /** Reads an object by digest and holds its bytes to that digest before anything parses them. */
  async readObject(project: ProjectEntry, digest: Digest): Promise<ObjectRead> {
    if (digest.algorithm !== "sha256") {
      return { state: "unsupported_digest", detail: `digest algorithm '${digest.algorithm}'` };
    }
    const path = this.objectPath(project, digest.hex);
    if (!existsSync(path)) return { state: "missing", detail: "the object is not in the project's store" };
    const size = statSync(path).size;
    if (size > this.config.limits.maxArtifactBytes) {
      return { state: "too_large", detail: `${size} bytes, over the adapter's artifact limit` };
    }
    const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
    const hex = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    if (hex !== digest.hex || bytes.byteLength !== digest.size_bytes) {
      return { state: "altered", detail: "the stored bytes do not match the recorded digest" };
    }
    return { state: "verified", bytes };
  }
}
