// The two consequential tools. They are registered only where the configuration enables the
// `write` group, and each goes through one native command: `mantra project submit --step` and
// `mantra job cancel`. There is no tool that takes a command or an argument vector.
//
// An MCP request that is cancelled, or a client that disconnects, touches no job: a job is a
// directory with its own supervisor, and only `mantra_cancel_job` asks MANTRA to end one.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { ToolError } from "./errors.ts";
import { expectSchema, isObject, NATIVE_SCHEMAS, type JsonObject } from "./native.ts";
import { OCCURRENCE_ID, resolveInside, resolveProject, STEP_NAME } from "./paths.ts";
import { guarded, ok, type ServerContext } from "./server.ts";

const ENDED = new Set(["completed", "partial", "failed", "cancelled"]);

export function registerWriteTools(server: McpServer, context: ServerContext): void {
  const { config, native } = context;
  const projectId = z.string().regex(OCCURRENCE_ID).describe("A project id from mantra_project_list. Never a path.");

  server.registerTool(
    "mantra_submit_step",
    {
      title: "Submit a project step (starts a job)",
      description:
        "CONSEQUENTIAL: starts a detached MANTRA job. Submits one existing step of a project (steps/NAME/source, as mantra project new-step made it) through mantra project submit and returns the native receipt at once: the job and attempt share one id. Every call is a new attempt; calling twice runs the analysis twice. The job outlives this request and this connection. It does not edit the step, the model or the analysis.",
      inputSchema: z.strictObject({
        project_id: projectId,
        step: z.string().regex(STEP_NAME).describe("The step's name under the project's steps directory. Not a path."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input) =>
      guarded(async () => {
        const project = resolveProject(config, input.project_id);
        const source = resolveInside(project.directory, join("steps", input.step, "source"), "the step");
        const descriptorPath = join(source, "step.json");
        if (!existsSync(descriptorPath)) throw new ToolError("refused", `step '${input.step}' has no step.json`);
        let descriptor: unknown;
        try {
          descriptor = JSON.parse(readFileSync(descriptorPath, "utf8"));
        } catch {
          throw new ToolError("refused", `step '${input.step}' has a step.json that is not JSON`);
        }
        const declared = isObject(descriptor) && isObject(descriptor.project) ? descriptor.project.project_id : undefined;
        if (declared !== project.project_id) {
          throw new ToolError(
            "refused",
            `step '${input.step}' declares project '${String(declared)}', not '${project.project_id}'; it is not submitted to a project it does not name`,
          );
        }
        const printed = await native.json(["project", "submit", "--step", source], "mantra project submit", {
          project,
          timeoutMs: config.limits.submitTimeoutMs,
        });
        if (!isObject(printed)) throw new ToolError("malformed_native_output", "mantra project submit did not print an object");
        let body: JsonObject;
        if (printed.schema_version === NATIVE_SCHEMAS.pipeline_submission) {
          // A fit-pipeline step starts a driver job, whose stages become attempts of their own.
          const receipt = expectSchema(printed, NATIVE_SCHEMAS.pipeline_submission, "the pipeline submission");
          body = {
            native_schema: NATIVE_SCHEMAS.pipeline_submission,
            receipt_kind: "pipeline_driver",
            job_id: receipt.pipeline_job ?? null,
            receipt,
            note: "A pipeline's driver job runs each stage as an attempt of its own. Follow the driver with mantra_job_status and read each stage's attempt from the run table.",
          };
        } else {
          const receipt = expectSchema(printed, NATIVE_SCHEMAS.step_receipt, "the step receipt");
          body = {
            native_schema: NATIVE_SCHEMAS.step_receipt,
            receipt_kind: "step",
            job_id: receipt.attempt_id ?? null,
            attempt_id: receipt.attempt_id ?? null,
            receipt,
            note: "The job was started; this says nothing about how it will end. Follow it with mantra_job_status, then read mantra_run_result once its attempt is recorded.",
          };
        }
        return ok(context, { project_id: project.project_id, step: input.step, submitted: true, ...body }, project);
      }),
  );

  server.registerTool(
    "mantra_cancel_job",
    {
      title: "Cancel a project job (ends it)",
      description:
        "CONSEQUENTIAL: asks MANTRA to end one job of a project through mantra job cancel (forced termination: SIGTERM, then SIGKILL). Returns the state when the request was made; cancellation is a request, so read mantra_job_status for the terminal state. A job that has already ended is reported as it is and nothing is written.",
      inputSchema: z.strictObject({
        project_id: projectId,
        job_id: z.string().regex(OCCURRENCE_ID),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (input) =>
      guarded(async () => {
        const project = resolveProject(config, input.project_id);
        const before = await native.jobStatus(project, input.job_id);
        const stateBefore = typeof before.state === "string" ? before.state : "";
        if (ENDED.has(stateBefore)) {
          return ok(
            context,
            {
              native_schema: NATIVE_SCHEMAS.job_status,
              project_id: project.project_id,
              job_id: input.job_id,
              cancellation_requested: false,
              already_ended: true,
              execution_state: stateBefore,
              note: `The job had already ended (${stateBefore}); no cancellation was requested and nothing was written.`,
            },
            project,
          );
        }
        const printed = await native.json(["job", "cancel", "--project", project.directory, input.job_id], "mantra job cancel", { project });
        const after = expectSchema(printed, NATIVE_SCHEMAS.job_status, "the job status report");
        return ok(
          context,
          {
            native_schema: NATIVE_SCHEMAS.job_status,
            project_id: project.project_id,
            job_id: input.job_id,
            cancellation_requested: true,
            already_ended: false,
            state_before: stateBefore,
            execution_state: after.state ?? null,
            terminal: typeof after.state === "string" && (ENDED.has(after.state) || after.state === "unknown"),
            note: "A cancellation was requested. The state above is the state when MANTRA answered; read mantra_job_status for the terminal one.",
          },
          project,
        );
      }),
  );
}
