// Read tools that ask MANTRA about a model revision or a recorded run and wait for the answer:
// what a model says, an objective's decomposition, an identifiability assessment, a predictive
// check, and the project's figures. Each goes through one native command with a fixed argument
// list. Nothing here writes to a project; what a command needs as a file is under the work
// directory. Subject-level rows are withheld from every result.

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { bounded, boundedMembers } from "@mantra/contract";
import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { ToolError } from "./errors.ts";
import { isObject, type Json, type JsonObject } from "./native.ts";
import { OCCURRENCE_ID, resolveProject } from "./paths.ts";
import { guarded, ok, READ_ONLY, REVISION_ID, revisionModel, showPinned, type ServerContext } from "./server.ts";
import { artifactPath, materializeRun, readOutput, withScratch, writeRequest } from "./work.ts";

const SUBJECT_KEYS = ["subject", "subject_id", "subjects", "subject_ids", "unit", "unit_id", "units", "profile", "profiles"];

/**
 * A copy without subject-level rows: a list whose members name a subject, unit or profile is
 * replaced by its count, and a member that holds such identities by a statement that it was
 * withheld. A count is kept, so no denominator changes.
 */
export function withoutSubjectRows(value: Json): Json {
  if (Array.isArray(value)) {
    if (value.some((member) => isObject(member) && SUBJECT_KEYS.some((key) => key in member))) {
      return { withheld: "subject_level", count: value.length };
    }
    return value.map(withoutSubjectRows);
  }
  if (!isObject(value)) return value;
  const out: JsonObject = {};
  for (const [key, inner] of Object.entries(value)) {
    if (SUBJECT_KEYS.includes(key) && (Array.isArray(inner) || isObject(inner))) {
      out[key] = Array.isArray(inner) ? { withheld: "subject_level", count: inner.length } : { withheld: "subject_level" };
    } else {
      out[key] = withoutSubjectRows(inner);
    }
  }
  return out;
}

/** A review's evaluation shows its first subject's records as a sample; they are that subject's rows and are withheld. */
function withoutFirstSubject(value: Json): Json {
  if (Array.isArray(value)) return value.map(withoutFirstSubject);
  if (!isObject(value)) return value;
  const out: JsonObject = {};
  for (const [key, inner] of Object.entries(value)) {
    if (key === "first_subject") out[key] = { withheld: "subject_level" };
    else if (key === "first_records") out[key] = { withheld: "subject_level", count: Array.isArray(inner) ? inner.length : 0 };
    else out[key] = withoutFirstSubject(inner);
  }
  return out;
}

/** Figure builders whose marks are statistics of a population, a fit or a model, never a subject's records. */
export const AGGREGATE_FIGURE_BUILDERS = new Set([
  "shrinkage", "trace", "forest", "exposure-forest", "correlation", "spectrum", "slice", "vectors", "surface",
  "covariate-effects", "frem-variability", "covariate-search", "covariate-correlation", "envelope", "ridgeline",
  "vpc", "model-map", "residual-histogram",
]);

export const FIGURE_ID = /^fig:[0-9a-f]{64}$/;
const FIGURE_FORMATS = { svg: "image/svg+xml", png: "image/png" } as const;

export function figureResource(projectId: string, figureId: string, format: string): string {
  return `mantra://project/${projectId}/figure/${figureId.slice(4)}/${format}`;
}

const REQUEST = z.record(z.string(), z.unknown()).describe("The request document itself, with its schema_version. MANTRA validates it; nothing in it is defaulted here.");

export function registerAnalysisTools(server: McpServer, context: ServerContext): void {
  const { config, native } = context;
  const projectId = z.string().regex(OCCURRENCE_ID).describe("A project id from mantra_project_list. Never a path.");
  const runId = (what: string) => z.string().min(1).max(200).describe(`${what}: an attempt id or run id from mantra_project_runs. A ref name is not accepted.`);
  const half = Math.floor(config.limits.maxResultBytes / 2);
  const compute = { timeoutMs: config.limits.computeTimeoutMs };

  server.registerTool(
    "mantra_model_read",
    {
      title: "Read a model revision as MANTRA describes it",
      description:
        "One of MANTRA's own readings of a revision's model package, read from the store by its digest: 'listing' (mantra model show: parameters, random-effect blocks, individual parameters with their expressions as text, the component, the endpoints), 'map' (the compiled model's topology, mantra.model-map), 'status' (what a model under construction still lacks), 'review' (how each random effect enters, every variance and covariance, each slot, route, residual scale and covariate; an audit aid, not a proof; with view_id it reads the model against that view's events, and with evaluate it adds predictions at zero random effects counted by record state) or 'check' (whether it compiles).",
      inputSchema: z.strictObject({
        project_id: projectId,
        revision_id: z.string().regex(REVISION_ID).describe("A pinned revision id. A ref name is not accepted here."),
        report: z.enum(["listing", "map", "status", "review", "check"]),
        view_id: z.string().regex(/^view:[0-9a-f]{64}$/).optional().describe("With report 'review': read the model against this view's events (their declarations, the covariate check, the unit boundary). A pinned view id."),
        evaluate: z.boolean().optional().describe("With view_id: also evaluate the model on those records at zero random effects, counted by record state."),
      }),
      annotations: READ_ONLY,
    },
    (input) =>
      guarded(async () => {
        const project = resolveProject(config, input.project_id);
        const { path, sha256 } = await revisionModel(native, project, input.revision_id);
        if (input.view_id !== undefined && input.report !== "review") throw new ToolError("refused", "view_id is read by report 'review' only");
        if (input.evaluate === true && input.view_id === undefined) throw new ToolError("refused", "evaluate needs a view_id: the model is evaluated on a view's records");
        const events: string[] = [];
        if (input.view_id !== undefined) {
          const { shown } = await showPinned(native, project, input.view_id, false);
          const manifest = isObject(shown.manifest) ? shown.manifest : {};
          const effective = isObject(manifest.effective) && isObject(manifest.effective.digest) ? manifest.effective.digest : undefined;
          if (!effective || typeof effective.hex !== "string" || typeof effective.size_bytes !== "number" || typeof effective.algorithm !== "string") {
            throw new ToolError("malformed_native_output", "the view names no effective events digest");
          }
          const read = await native.readObject(project, { algorithm: effective.algorithm, hex: effective.hex, size_bytes: effective.size_bytes });
          if (read.state !== "verified") {
            throw new ToolError("artifact", `the view's events are ${read.state} (${read.detail}); a filtered view stores no events object of its own, and the model was not read against it`);
          }
          events.push("--events", native.objectPath(project, effective.hex));
          if (input.evaluate === true) events.push("--evaluate");
        }
        const args: Record<typeof input.report, string[]> = {
          listing: ["model", "show", "--format", "json", path],
          map: ["model", "show", "--format", "json", "--view", "map", path],
          status: ["model", "status", "--format", "json", path],
          review: ["model", "review", "--format", "json", ...events, path],
          check: ["model", "check", path],
        };
        // `model check` exits 1 for a model that does not compile and still prints its report.
        const printed = await native.json(args[input.report], `mantra model ${input.report}`, {
          project,
          okExit: input.report === "check" ? [0, 1] : [0],
          timeoutMs: input.evaluate === true ? config.limits.computeTimeoutMs : config.limits.readTimeoutMs,
        });
        const report = withoutFirstSubject(printed);
        return ok(
          context,
          {
            project_id: project.project_id,
            revision_id: input.revision_id,
            sha256,
            report_kind: input.report,
            view_id: input.view_id ?? null,
            report: isObject(report) ? boundedMembers(report, half) : bounded(report, config.limits.maxResultBytes),
          },
          project,
        );
      }),
  );

  server.registerTool(
    "mantra_model_explain",
    {
      title: "What a construction of the model grammar takes",
      description:
        "mantra model explain: a component kind, a likelihood kind, an expression node or a typed operation, with each field's type and its finite alternatives; a component or likelihood kind also has a minimal example as a base and the operations that build it. Without kind, the kinds of the topic. The operations are the vocabulary mantra_transform_revision and mantra_new_model apply. Topic 'template' is mantra model templates.",
      inputSchema: z.strictObject({
        topic: z.enum(["component", "likelihood", "expression", "operation", "template"]).describe("'template' lists the templates mantra_new_model starts from."),
        kind: z.string().regex(/^[a-z][a-z0-9_]*$/).max(80).optional(),
      }),
      annotations: READ_ONLY,
    },
    (input) =>
      guarded(async () => {
        if (input.topic === "template") {
          if (input.kind !== undefined) throw new ToolError("refused", "the templates are a list; 'template' takes no kind");
          const templates = await native.json(["model", "templates"], "mantra model templates");
          return ok(context, { topic: input.topic, kind: null, explanation: bounded(templates, config.limits.maxResultBytes) });
        }
        const args = ["model", "explain", "--format", "json", input.topic];
        if (input.kind !== undefined) args.push(input.kind);
        const report = await native.json(args, "mantra model explain");
        return ok(context, { topic: input.topic, kind: input.kind ?? null, explanation: bounded(report, config.limits.maxResultBytes) });
      }),
  );

  server.registerTool(
    "mantra_objective_decomposition",
    {
      title: "An objective decomposed by endpoint and shared term",
      description:
        "mantra objective-decomposition on a recorded run (a fit, a stage or a pipeline result): each endpoint's conditional data term at the joint mode and the shared terms, at population level and along the fit's accepted points, under the objective's own name. With 'against', the difference from a second run on the same data; MANTRA refuses different data or objectives and marks a different model. Terms are named at their level and never apportioned. Unit-level rows are withheld.",
      inputSchema: z.strictObject({ project_id: projectId, run: runId("The run to decompose"), against: runId("A second run to compare with").optional() }),
      annotations: READ_ONLY,
    },
    (input) =>
      guarded(async () => {
        const project = resolveProject(config, input.project_id);
        const run = await materializeRun(native, config, project, input.run);
        const against = input.against === undefined ? undefined : await materializeRun(native, config, project, input.against);
        return withScratch(config, async (scratch) => {
          const output = join(scratch, "decomposition.json");
          const args = ["objective-decomposition", run.directory, "--format", "json", "--subjects", "0", "--output", output];
          if (against) args.push("--against", against.directory);
          const result = await native.runner.run(args, compute);
          if (result.timedOut) throw new ToolError("limit", "mantra objective-decomposition did not finish within the adapter's compute limit");
          if (result.exitCode !== 0) {
            throw new ToolError("native_error", `mantra objective-decomposition failed (exit ${result.exitCode}): ${native.scrubbed(result.stderr, project)}`);
          }
          const report = readOutput(output, "mantra objective-decomposition", config.limits.maxArtifactBytes);
          return ok(
            context,
            {
              project_id: project.project_id,
              run: { attempt_id: run.attempt_id, run_id: run.run_id },
              against: against ? { attempt_id: against.attempt_id, run_id: against.run_id } : null,
              native_schema: report.schema_version ?? null,
              report: boundedMembers(withoutSubjectRows(report) as JsonObject, half),
            },
            project,
          );
        });
      }),
  );

  server.registerTool(
    "mantra_identifiability",
    {
      title: "Local identifiability of a named information operator",
      description:
        "mantra identifiability on the model and events of a recorded run, from a mantra.identifiability-request/v1alpha2 the call carries: the directions of the operator the request names are classified null, weak or informed. A request with mode post_fit anchors at that run's fitted point, so the run must be a fit. The report's state is local and at the tested points; it never says a model is identifiable without qualification, and neither should a summary of it.",
      inputSchema: z.strictObject({ project_id: projectId, run: runId("The run whose model and events are assessed"), request: REQUEST }),
      annotations: READ_ONLY,
    },
    (input) =>
      guarded(async () => {
        const project = resolveProject(config, input.project_id);
        const run = await materializeRun(native, config, project, input.run);
        return withScratch(config, async (scratch) => {
          const request = writeRequest(scratch, "request.json", input.request, ["mantra.identifiability-request/v1alpha2", "mantra.identifiability-request/v1alpha1"]);
          const output = join(scratch, "identifiability.json");
          const args = ["identifiability", run.model, run.events, "--request", request, "--output", output];
          if (input.request.mode === "post_fit") {
            const estimates = artifactPath(run, "fit_estimates");
            if (!estimates) throw new ToolError("refused", `run '${run.run_id}' holds no fit_estimates artifact, and a post_fit request anchors at a fitted point`);
            args.push("--fit-report", estimates);
          }
          const result = await native.runner.run(args, compute);
          if (result.timedOut) throw new ToolError("limit", "mantra identifiability did not finish within the adapter's compute limit");
          if (result.exitCode !== 0) {
            throw new ToolError("native_error", `mantra identifiability failed (exit ${result.exitCode}): ${native.scrubbed(result.stderr, project)}`);
          }
          const report = readOutput(output, "mantra identifiability", config.limits.maxArtifactBytes);
          return ok(
            context,
            {
              project_id: project.project_id,
              run: { attempt_id: run.attempt_id, run_id: run.run_id },
              native_schema: report.schema_version ?? null,
              // The report's own words for its standing, beside the report and never in place of it.
              state: report.state ?? null,
              status: report.status ?? null,
              report: boundedMembers(withoutSubjectRows(report) as JsonObject, half),
            },
            project,
          );
        });
      }),
  );

  server.registerTool(
    "mantra_predictive_check",
    {
      title: "A visual or NCA predictive check of a fit against its simulation",
      description:
        "mantra vpc or mantra nca-check: the observed records of a fit's run against a recorded simulation of that fit on the same events (a simulate step with fit_run), from the request the call carries (mantra.vpc-request/v1alpha1 and its sibling schemas, or mantra.nca-check-request/v1alpha1). Returns MANTRA's summary with every denominator; failed replicates stay in it. An NCA request that names opnca needs opnca on the adapter's PATH. Per-profile rows are withheld. Nothing is recorded in the project; to keep a VPC as a figure, use mantra_add_starter_plotset.",
      inputSchema: z.strictObject({
        project_id: projectId,
        check: z.enum(["vpc", "nca-check"]),
        fit_run: runId("The fit"),
        simulation_run: runId("A simulation of that fit"),
        request: REQUEST,
      }),
      annotations: READ_ONLY,
    },
    (input) =>
      guarded(async () => {
        const project = resolveProject(config, input.project_id);
        const fit = await materializeRun(native, config, project, input.fit_run);
        const simulation = await materializeRun(native, config, project, input.simulation_run);
        if (!artifactPath(fit, "fit_estimates")) throw new ToolError("refused", `run '${fit.run_id}' holds no fit_estimates artifact; fit_run must be a fit`);
        if (!artifactPath(simulation, "simulation_report")) {
          throw new ToolError("refused", `run '${simulation.run_id}' holds no simulation_report artifact; simulation_run must be a simulation`);
        }
        return withScratch(config, async (scratch) => {
          const schema = input.request.schema_version;
          if (typeof schema !== "string" || !/^mantra\.[a-z-]+-request\/v1alpha\d+$/.test(schema)) {
            throw new ToolError("refused", `the request's schema_version is '${String(schema)}', which is not a MANTRA request schema`);
          }
          const request = writeRequest(scratch, "request.json", input.request, [schema]);
          const output = join(scratch, "check.json");
          const args = [input.check, fit.model, fit.events, "--fit", fit.directory, "--simulation", simulation.directory, "--request", request, "--output", output];
          const result = await native.runner.run(args, compute);
          if (result.timedOut) throw new ToolError("limit", `mantra ${input.check} did not finish within the adapter's compute limit`);
          if (result.exitCode !== 0) {
            throw new ToolError("native_error", `mantra ${input.check} failed (exit ${result.exitCode}): ${native.scrubbed(result.stderr, project)}`);
          }
          const summary = readOutput(output, `mantra ${input.check}`, config.limits.maxArtifactBytes);
          return ok(
            context,
            {
              project_id: project.project_id,
              check: input.check,
              fit_run: { attempt_id: fit.attempt_id, run_id: fit.run_id },
              simulation_run: { attempt_id: simulation.attempt_id, run_id: simulation.run_id },
              native_schema: summary.schema_version ?? null,
              summary: boundedMembers(withoutSubjectRows(summary) as JsonObject, half),
            },
            project,
          );
        });
      }),
  );

  const figureList = async (project: ReturnType<typeof resolveProject>, all: boolean): Promise<JsonObject[]> => {
    const args = ["project", "figures", "--project", project.directory];
    if (all) args.push("--all");
    const listing = await native.json(args, "mantra project figures", { project });
    if (!isObject(listing) || listing.schema_version !== "mantra.figure-list/v1alpha1") {
      throw new ToolError("compatibility", "mantra project figures did not print a 'mantra.figure-list/v1alpha1'");
    }
    return (Array.isArray(listing.figures) ? listing.figures : []).filter(isObject);
  };
  const servable = (builder: unknown) => config.allowSubjectLevelResources || (typeof builder === "string" && AGGREGATE_FIGURE_BUILDERS.has(builder));

  server.registerTool(
    "mantra_figures",
    {
      title: "A project's recorded figures",
      description:
        "mantra project figures (mantra.figure-list/v1alpha1): the current figures, or with all every one, each with its id, plotset and plot, builder, lifecycle state and what it supersedes. A figure of population or fit statistics has a resource per format (SVG, PNG) holding its recorded bytes. A figure that draws subjects' records (observations, residuals against records, random-effect estimates) has no resource unless the adapter's configuration allows subject-level resources.",
      inputSchema: z.strictObject({ project_id: projectId, all: z.boolean().optional() }),
      annotations: READ_ONLY,
    },
    (input) =>
      guarded(async () => {
        const project = resolveProject(config, input.project_id);
        const figures = (await figureList(project, input.all === true)).map((figure) => {
          const id = typeof figure.figure_id === "string" ? figure.figure_id : "";
          const formats = (Array.isArray(figure.formats) ? figure.formats : []).filter((f): f is "svg" | "png" => f === "svg" || f === "png");
          const served = FIGURE_ID.test(id) && servable(figure.builder);
          return {
            ...figure,
            subject_level: !(typeof figure.builder === "string" && AGGREGATE_FIGURE_BUILDERS.has(figure.builder)),
            resources: served ? Object.fromEntries(formats.map((format) => [format, figureResource(project.project_id, id, format)])) : null,
          } as JsonObject;
        });
        return ok(context, { native_schema: "mantra.figure-list/v1alpha1", project_id: project.project_id, figures: bounded(figures, config.limits.maxResultBytes), total: figures.length }, project);
      }),
  );

  server.registerResource(
    "mantra-figure",
    new ResourceTemplate("mantra://project/{project_id}/figure/{hex}/{format}", { list: undefined }),
    {
      title: "A recorded figure's export",
      description:
        "The bytes of one export (svg or png) of a recorded figure, written by mantra project export-figure, which verifies them against the figure's manifest. A figure that draws subjects' records is served only where the configuration allows subject-level resources.",
    },
    async (uri, variables) => {
      const project = resolveProject(config, decodeURIComponent(String(variables.project_id)));
      const id = `fig:${String(variables.hex)}`;
      const format = String(variables.format);
      if (!FIGURE_ID.test(id)) throw new ToolError("refused", "a figure is named by 64 lowercase hex digits");
      if (format !== "svg" && format !== "png") throw new ToolError("refused", "a figure is served as svg or png");
      const figure = (await figureList(project, true)).find((f) => f.figure_id === id);
      if (!figure) throw new ToolError("refused", "the project records no figure with that id");
      if (!servable(figure.builder)) {
        throw new ToolError("refused", `a '${String(figure.builder)}' figure draws subjects' records, and this adapter's configuration does not allow serving them (allow_subject_level_resources is false)`);
      }
      return withScratch(config, async (scratch) => {
        const output = join(scratch, `figure.${format}`);
        const result = await native.runner.run(["project", "export-figure", "--project", project.directory, "--format", format, "--output", output, id], compute);
        if (result.timedOut || result.exitCode !== 0) {
          throw new ToolError("native_error", `mantra project export-figure failed: ${native.scrubbed(result.stderr, project)}`);
        }
        if (statSync(output).size > config.limits.maxArtifactBytes) throw new ToolError("limit", "the figure's export is over the adapter's artifact limit");
        const bytes = readFileSync(output);
        return format === "svg"
          ? { contents: [{ uri: uri.href, mimeType: FIGURE_FORMATS.svg, text: bytes.toString("utf8") }] }
          : { contents: [{ uri: uri.href, mimeType: FIGURE_FORMATS.png, blob: bytes.toString("base64") }] };
      });
    },
  );
}
