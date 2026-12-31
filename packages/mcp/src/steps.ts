// Write tools that add to a project without running an analysis: a step for a declared analysis
// (`mantra project new-step`), a revision derived by typed operations (`mantra project transform`),
// a starter plotset (`mantra project starter-plotset` and `add-plotset`) and its figures
// (`mantra project render-plotset`). Each has a fixed argument list built from typed fields; none
// takes a command line. A step is only written here: `mantra_submit_step` starts it.
//
// Everything a project records is immutable, so none of these changes or removes anything.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bounded } from "@mantra/contract";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { AGGREGATE_FIGURE_BUILDERS, FIGURE_ID, figureResource } from "./analysis.ts";
import { ToolError } from "./errors.ts";
import { isObject, type Json, type JsonObject } from "./native.ts";
import { OCCURRENCE_ID, resolveProject, STEP_NAME } from "./paths.ts";
import { guarded, ok, REVISION_ID, showPinned, type ServerContext } from "./server.ts";
import { artifactPath, materializeRun, withScratch, writeRequest } from "./work.ts";

const VIEW_ID = /^view:[0-9a-f]{64}$/;
const PLOTSET_ID = /^pls:[0-9a-f]{64}$/;
const REF_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WORD = /^[a-z][a-z0-9-]{0,63}$/;
const ADDS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

const run = (what: string) => z.string().min(1).max(200).describe(`${what}: an attempt id or run id. A ref name is not accepted.`);
const document = z.record(z.string(), z.unknown());

/** The analyses a step may declare. Each is a subcommand `project new-step` accepts, with the flags named here and no others. */
const ANALYSIS = z.discriminatedUnion("command", [
  z.strictObject({
    command: z.literal("fit"),
    optimizer: z.string().regex(WORD).optional().describe("An optimizer of MANTRA's catalog (mantra optimizers). Omitted: MANTRA's default."),
    population_objective: z.string().regex(WORD).optional().describe("--population-objective, by MANTRA's name for it (marginal-integral is the default). The objective is named in the result; it is never renamed."),
    max_iterations: z.number().int().min(1).max(100_000).optional(),
    seed: z.number().int().min(0).optional(),
  }),
  z.strictObject({
    command: z.literal("simulate"),
    fit_run: run("Simulate the fitted model of this fit").optional(),
    replicates: z.number().int().min(1).max(100_000).optional(),
    seed: z.number().int().min(0).optional(),
    with_variability: z.boolean().optional(),
    no_random_effects: z.boolean().optional(),
    no_residual_noise: z.boolean().optional(),
    capture_failures: z.boolean().optional(),
    sample_grid: z.strictObject({ start: z.number(), end: z.number(), step: z.number().positive() }).optional().describe("--sample-grid START:END:STEP, in the events' time unit."),
  }),
  z.strictObject({
    command: z.literal("explore"),
    request: document.describe("A mantra.surface-exploration-request/v1alpha2: slices, designs or profiles of the objective it names."),
    fit_run: run("The fit a request with anchor.kind = fit_report anchors at").optional(),
  }),
  z.strictObject({
    command: z.literal("evaluate-population"),
  }),
]);

export function registerAuthoringTools(server: McpServer, context: ServerContext): void {
  const { config, native } = context;
  const projectId = z.string().regex(OCCURRENCE_ID).describe("A project id from mantra_project_list. Never a path.");
  const compute = config.limits.computeTimeoutMs;

  server.registerTool(
    "mantra_new_step",
    {
      title: "Write a step for a declared analysis (does not run it)",
      description:
        "WRITES to the project: creates steps/NAME through mantra project new-step for one revision, one view and one declared analysis: a fit, a simulation (of the package, or of a recorded fit), a surface exploration (slices and profiles from a request document) or a population evaluation. The analysis is a typed request, checked by MANTRA's own parser; a flag not named in this tool's schema cannot be passed. Nothing runs: start the step with mantra_submit_step. A name already in use is refused.",
      inputSchema: z.strictObject({
        project_id: projectId,
        name: z.string().regex(STEP_NAME).describe("The new step's name under the project's steps directory. Not a path."),
        revision_id: z.string().regex(REVISION_ID).describe("A pinned revision id."),
        view_id: z.string().regex(VIEW_ID).describe("A pinned view id."),
        analysis: ANALYSIS,
      }),
      annotations: ADDS,
    },
    (input) =>
      guarded(async () => {
        const project = resolveProject(config, input.project_id);
        if (existsSync(join(project.directory, "steps", input.name))) {
          throw new ToolError("refused", `the project already has a step '${input.name}'; a step is not overwritten`);
        }
        await showPinned(native, project, input.revision_id, false);
        await showPinned(native, project, input.view_id, false);
        return withScratch(config, async (scratch) => {
          const analysis = input.analysis;
          const flags: string[] = [];
          const requests: string[] = [];
          const used: JsonObject = {};
          if (analysis.command === "fit") {
            if (analysis.optimizer !== undefined) flags.push("--optimizer", analysis.optimizer);
            if (analysis.population_objective !== undefined) flags.push("--population-objective", analysis.population_objective);
            if (analysis.max_iterations !== undefined) flags.push("--max-iterations", String(analysis.max_iterations));
            if (analysis.seed !== undefined) flags.push("--seed", String(analysis.seed));
          } else if (analysis.command === "simulate") {
            if (analysis.fit_run !== undefined) {
              const fit = await materializeRun(native, config, project, analysis.fit_run);
              if (!artifactPath(fit, "fit_estimates")) throw new ToolError("refused", `run '${fit.run_id}' holds no fit_estimates artifact; fit_run must be a fit`);
              flags.push("--fit", fit.directory);
              used.fit_run = { attempt_id: fit.attempt_id, run_id: fit.run_id };
            }
            if (analysis.replicates !== undefined) flags.push("--replicates", String(analysis.replicates));
            if (analysis.seed !== undefined) flags.push("--seed", String(analysis.seed));
            if (analysis.with_variability) flags.push("--with-variability");
            if (analysis.no_random_effects) flags.push("--no-random-effects");
            if (analysis.no_residual_noise) flags.push("--no-residual-noise");
            if (analysis.capture_failures) flags.push("--capture-failures");
            if (analysis.sample_grid) flags.push("--sample-grid", `${analysis.sample_grid.start}:${analysis.sample_grid.end}:${analysis.sample_grid.step}`);
          } else if (analysis.command === "explore") {
            requests.push("--request", `request=${writeRequest(scratch, "request.json", analysis.request, ["mantra.surface-exploration-request/v1alpha2", "mantra.surface-exploration-request/v1alpha1"])}`);
            if (analysis.fit_run !== undefined) {
              const fit = await materializeRun(native, config, project, analysis.fit_run);
              const estimates = artifactPath(fit, "fit_estimates");
              if (!estimates) throw new ToolError("refused", `run '${fit.run_id}' holds no fit_estimates artifact; fit_run must be a fit`);
              flags.push("--fit-report", estimates);
              used.fit_run = { attempt_id: fit.attempt_id, run_id: fit.run_id };
            }
          }
          const args = [
            "project", "new-step", "--project", project.directory, "--revision", input.revision_id, "--view", input.view_id,
            "--command", analysis.command, ...requests, input.name,
          ];
          if (flags.length > 0) args.push("--", ...flags);
          const printed = await native.json(args, "mantra project new-step", { project, timeoutMs: compute });
          let recorded: Json = null;
          try {
            recorded = JSON.parse(readFileSync(join(project.directory, "steps", input.name, "source", "analysis.json"), "utf8")) as Json;
          } catch {
            // The step's own analysis document is shown where it can be read; its absence is not an error of this call.
          }
          return ok(
            context,
            {
              project_id: project.project_id,
              step: input.name,
              written: true,
              submitted: false,
              origin: { revision_id: input.revision_id, view_id: input.view_id },
              analysis: bounded(recorded, config.limits.maxResultBytes),
              ...used,
              descriptor: isObject(printed) ? bounded(printed.descriptor ?? null, config.limits.maxResultBytes) : null,
              note: "The step was written and nothing has run. Start it with mantra_submit_step; each submission is a new attempt.",
            },
            project,
          );
        });
      }),
  );

  server.registerTool(
    "mantra_transform_revision",
    {
      title: "Derive a model revision by typed operations",
      description:
        "WRITES to the project: applies typed model operations to a revision through mantra project transform and registers the result as a new revision 'transformed_from' it, with the operations and the structural diff recorded. The source revision is unchanged. Each operation is an object with a 'kind' of MANTRA's vocabulary (set_initial, set_covariance, add_peripheral, set_residual_error, add_covariate_effect, add_covariate_term, ...; read one with mantra_model_explain topic 'operation'). The result must load and compile; a no-op is refused. A raw json_patch is not accepted here.",
      inputSchema: z.strictObject({
        project_id: projectId,
        revision_id: z.string().regex(REVISION_ID).describe("The pinned revision to derive from."),
        operations: z.array(z.looseObject({ kind: z.string().regex(/^[a-z][a-z0-9_]*$/) })).min(1).max(64),
        note: z.string().max(500).optional(),
        name: z.string().regex(REF_NAME).optional().describe("A ref name for the new revision."),
      }),
      annotations: ADDS,
    },
    (input) =>
      guarded(async () => {
        const project = resolveProject(config, input.project_id);
        if (input.operations.some((op) => op.kind === "json_patch")) {
          throw new ToolError("refused", "a json_patch is not a typed operation; this tool applies the operations mantra model explain operation lists");
        }
        await showPinned(native, project, input.revision_id, false);
        return withScratch(config, async (scratch) => {
          const file = join(scratch, "operations.json");
          writeFileSync(file, JSON.stringify(input.operations));
          const args = ["project", "transform", "--project", project.directory, "--op", `@${file}`];
          if (input.note !== undefined) args.push("--note", input.note);
          if (input.name !== undefined) args.push("--name", input.name);
          args.push(input.revision_id);
          const revision = await native.json(args, "mantra project transform", { project, timeoutMs: compute });
          if (!isObject(revision) || typeof revision.revision_id !== "string") {
            throw new ToolError("malformed_native_output", "mantra project transform did not print a revision");
          }
          const derivation = isObject(revision.derivation) ? revision.derivation : {};
          return ok(
            context,
            {
              project_id: project.project_id,
              native_schema: revision.schema_version ?? null,
              source_revision_id: input.revision_id,
              revision_id: revision.revision_id,
              capture: revision.capture ?? null,
              model: revision.model ?? null,
              operations: bounded(derivation.operations ?? null, config.limits.maxResultBytes),
              diff: bounded(derivation.diff ?? null, config.limits.maxResultBytes),
              note: "A new revision was registered; the source revision and every run of it are unchanged. It has no fit until a step of it is submitted.",
            },
            project,
          );
        });
      }),
  );

  server.registerTool(
    "mantra_new_model",
    {
      title: "Register a new model as a root revision",
      description:
        "WRITES to the project: writes a new model package with mantra model new (a complete template, or an empty model), applies the typed operations given with mantra model apply, and registers the result with mantra project add-model as a root revision ('created'). An empty model compiles only once it has a component and an endpoint, and MANTRA registers no package that does not compile, so an empty start needs the operations that complete it in this call (a component or likelihood kind's example in mantra_model_explain is such a list). Nothing is fitted. A raw json_patch is not accepted.",
      inputSchema: z.strictObject({
        project_id: projectId,
        model_id: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/).describe("The scientific model's id."),
        template: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional().describe("A template of mantra model templates (mantra_model_explain topic 'template'). Omitted: an empty model."),
        operations: z.array(z.looseObject({ kind: z.string().regex(/^[a-z][a-z0-9_]*$/) })).max(128).optional(),
        note: z.string().max(500).optional(),
        name: z.string().regex(REF_NAME).optional().describe("A ref name for the revision."),
      }),
      annotations: ADDS,
    },
    (input) =>
      guarded(async () => {
        const project = resolveProject(config, input.project_id);
        const operations = input.operations ?? [];
        if (operations.some((op) => op.kind === "json_patch")) {
          throw new ToolError("refused", "a json_patch is not a typed operation; this tool applies the operations mantra model explain operation lists");
        }
        if (input.template === undefined && operations.length === 0) {
          throw new ToolError("refused", "an empty model does not compile and is not registered; give a template, or the operations that add its component and endpoint");
        }
        return withScratch(config, async (scratch) => {
          const file = join(scratch, "model.json");
          const create = ["model", "new", "--id", input.model_id];
          if (input.template !== undefined) create.push("--template", input.template);
          create.push(file);
          await native.exec(create, "mantra model new", { project, timeoutMs: compute });
          let applied: Json = null;
          if (operations.length > 0) {
            const ops = join(scratch, "operations.json");
            writeFileSync(ops, JSON.stringify(operations));
            const report = await native.json(["model", "apply", file, "--op", `@${ops}`], "mantra model apply", { project, timeoutMs: compute });
            if (!isObject(report)) throw new ToolError("malformed_native_output", "mantra model apply did not print a report");
            if (report.compiles !== true) {
              throw new ToolError("refused", `the model does not compile after its operations, so it was not registered: ${String(report.compile_error ?? "no reason given")}`);
            }
            applied = report.operations ?? null;
          }
          const add = ["project", "add-model", "--project", project.directory];
          if (input.note !== undefined) add.push("--note", input.note);
          if (input.name !== undefined) add.push("--name", input.name);
          add.push(file);
          const revision = await native.json(add, "mantra project add-model", { project, timeoutMs: compute });
          if (!isObject(revision) || typeof revision.revision_id !== "string") {
            throw new ToolError("malformed_native_output", "mantra project add-model did not print a revision");
          }
          return ok(
            context,
            {
              project_id: project.project_id,
              native_schema: revision.schema_version ?? null,
              revision_id: revision.revision_id,
              capture: revision.capture ?? null,
              derivation: bounded(revision.derivation ?? null, config.limits.maxResultBytes),
              model: revision.model ?? null,
              template: input.template ?? null,
              operations: bounded(applied, config.limits.maxResultBytes),
              note: "A root revision was registered. It has no data and no fit: a step needs a view, and a view comes from data registered outside this adapter.",
            },
            project,
          );
        });
      }),
  );

  server.registerTool(
    "mantra_add_starter_plotset",
    {
      title: "Record the starter diagnostic plotset of a fit",
      description:
        "WRITES to the project: mantra project starter-plotset (kind fit-diagnostics) for a fit attempt, then mantra project add-plotset. The plotset names the diagnostic figures the fit's run holds the artifacts for; with a recorded simulation of the fit and a VPC request it adds a VPC. A figure the inputs cannot supply is listed in 'omitted' with MANTRA's reason. Nothing is drawn: draw it with mantra_render_plotset.",
      inputSchema: z.strictObject({
        project_id: projectId,
        fit: z.string().regex(OCCURRENCE_ID).describe("The fit's attempt id."),
        simulation: z.string().regex(OCCURRENCE_ID).optional().describe("The attempt id of a simulation of that fit on the same events."),
        vpc_request: document.optional().describe("A VPC request document, kept in the plotset. Needs simulation."),
        name: z.string().regex(REF_NAME).optional().describe("A ref name for the plotset."),
      }),
      annotations: ADDS,
    },
    (input) =>
      guarded(async () => {
        const project = resolveProject(config, input.project_id);
        if ((input.simulation === undefined) !== (input.vpc_request === undefined)) {
          throw new ToolError("refused", "a VPC needs both a simulation and a vpc_request; give both or neither");
        }
        return withScratch(config, async (scratch) => {
          const file = join(scratch, "plotset.json");
          const args = ["project", "starter-plotset", "--project", project.directory, "--kind", "fit-diagnostics", "--fit", input.fit, "--output", file];
          if (input.simulation !== undefined && input.vpc_request !== undefined) {
            const schema = input.vpc_request.schema_version;
            if (typeof schema !== "string" || !/^mantra\.[a-z-]+-request\/v1alpha\d+$/.test(schema)) {
              throw new ToolError("refused", `the VPC request's schema_version is '${String(schema)}', which is not a MANTRA request schema`);
            }
            args.push("--simulation", input.simulation, "--vpc-request", writeRequest(scratch, "vpc-request.json", input.vpc_request, [schema]));
          }
          await native.exec(args, "mantra project starter-plotset", { project, timeoutMs: compute });
          const add = ["project", "add-plotset", "--project", project.directory, file];
          if (input.name !== undefined) add.push("--name", input.name);
          const plotset = await native.json(add, "mantra project add-plotset", { project, timeoutMs: compute });
          if (!isObject(plotset) || typeof plotset.plotset_id !== "string") {
            throw new ToolError("malformed_native_output", "mantra project add-plotset did not print a plotset");
          }
          const plots = (Array.isArray(plotset.plots) ? plotset.plots : []).filter(isObject).map((plot) => ({ name: plot.name ?? null, builder: plot.builder ?? null }));
          return ok(
            context,
            {
              project_id: project.project_id,
              native_schema: plotset.schema_version ?? null,
              plotset_id: plotset.plotset_id,
              name: plotset.name ?? null,
              plots,
              omitted: bounded(plotset.omitted ?? [], config.limits.maxResultBytes),
              sources: bounded(plotset.sources ?? null, config.limits.maxResultBytes),
              note: "The plotset was recorded and nothing was drawn. Draw it with mantra_render_plotset.",
            },
            project,
          );
        });
      }),
  );

  server.registerTool(
    "mantra_render_plotset",
    {
      title: "Draw a recorded plotset's figures",
      description:
        "WRITES to the project: mantra project render-plotset draws a recorded plotset's plots through MANTRA's own builders and records a figure for each. A plot whose current figure already shows the same thing is reported unchanged; a new figure supersedes the plot's earlier one, which stays. A plot that fails is reported with MANTRA's reason and the others are drawn. Read the list with mantra_figures; a figure of population or fit statistics has a resource per format.",
      inputSchema: z.strictObject({
        project_id: projectId,
        plotset_id: z.string().regex(PLOTSET_ID).describe("A pinned plotset id, from mantra_add_starter_plotset or mantra_project_list (kind plotsets)."),
        plots: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)).max(64).optional().describe("Draw only these plots, by name."),
      }),
      annotations: ADDS,
    },
    (input) =>
      guarded(async () => {
        const project = resolveProject(config, input.project_id);
        const args = ["project", "render-plotset", "--project", project.directory];
        for (const plot of input.plots ?? []) args.push("--plot", plot);
        args.push(input.plotset_id);
        // Exit 1 says a plot failed; the record of what was drawn and what failed is still printed.
        const render = await native.json(args, "mantra project render-plotset", { project, okExit: [0, 1], timeoutMs: compute });
        if (!isObject(render) || render.schema_version !== "mantra.plotset-render/v1alpha1") {
          throw new ToolError("compatibility", "mantra project render-plotset did not print a 'mantra.plotset-render/v1alpha1'");
        }
        const plotset = await showPinned(native, project, input.plotset_id, false);
        const builders = new Map<string, string>();
        const manifest = isObject(plotset.shown.manifest) ? plotset.shown.manifest : {};
        for (const plot of Array.isArray(manifest.plots) ? manifest.plots : []) {
          if (isObject(plot) && typeof plot.name === "string" && typeof plot.builder === "string") builders.set(plot.name, plot.builder);
        }
        const plots = (Array.isArray(render.plots) ? render.plots : []).filter(isObject).map((plot) => {
          const id = typeof plot.figure_id === "string" ? plot.figure_id : "";
          const builder = typeof plot.plot === "string" ? builders.get(plot.plot) : undefined;
          const formats = (Array.isArray(plot.exports) ? plot.exports : []).filter(isObject).map((e) => e.format).filter((f): f is "svg" | "png" => f === "svg" || f === "png");
          const served = FIGURE_ID.test(id) && (config.allowSubjectLevelResources || (builder !== undefined && AGGREGATE_FIGURE_BUILDERS.has(builder)));
          const entry: JsonObject = {
            plot: plot.plot ?? null,
            builder: builder ?? null,
            outcome: plot.outcome ?? null,
            figure_id: id || null,
            resources: served ? Object.fromEntries(formats.map((format) => [format, figureResource(project.project_id, id, format)])) : null,
          };
          for (const key of ["reason", "error", "message", "supersedes"]) if (key in plot) entry[key] = bounded(plot[key] ?? null, 4096);
          return entry;
        });
        const failed = plots.filter((plot) => plot.outcome === "failed").length;
        return ok(
          context,
          { project_id: project.project_id, native_schema: render.schema_version, plotset_id: input.plotset_id, plots: bounded(plots, config.limits.maxResultBytes), planned: plots.length, failed },
          project,
        );
      }),
  );
}
