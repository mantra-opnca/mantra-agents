import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MantraRunner, pinnedMantra } from "@mantra/contract";
import { call, connect, ok, type Session } from "./harness.ts";

// Does `mantra_transform_revision` take every edit `mantra model` makes? Each `mantra model`
// subcommand reports the typed operations it applied. Here each is run on a file, its operations
// are replayed through the tool on the revision before it, and the two results must have one
// semantic hash. A kind with no subcommand is given as an operation. What the check leaves out is
// listed at the end, by name.

const mantraPath = pinnedMantra();
const runner = new MantraRunner({ executable: mantraPath, timeoutMs: 120_000 });
let root: string;
let session: Session;
let projectId: string;
const seen = new Set<string>();

async function mantra(...args: string[]): Promise<any> {
  const result = await runner.run(args);
  if (result.exitCode !== 0) throw new Error(`mantra ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim() === "" ? null : JSON.parse(result.stdout);
}

type Edit = string[] | { kind: string; [key: string]: unknown } | ((file: string) => Promise<string[]>);

/** Replays a chain of edits from a template. Each edit must leave a model that compiles. */
async function chain(template: string, edits: Edit[]): Promise<void> {
  const file = join(root, `${template}-${Math.random().toString(16).slice(2)}.json`);
  await mantra("model", "new", "--template", template, file);
  let revision: string = (await mantra("project", "add-model", "--project", join(root, "p"), file)).revision_id;
  for (const step of edits) {
    // An edit that must read the file first (its digest) is given as a function of it.
    const edit = typeof step === "function" ? await step(file) : step;
    let operations: any[];
    let expected: string | undefined;
    if (Array.isArray(edit)) {
      const [command, ...rest] = edit;
      const report = await mantra("model", command!, file, ...rest);
      expect(report.compiles).toBe(true);
      operations = report.operations;
      expected = report.semantic_hash;
    } else {
      operations = [edit];
    }
    const result = await ok(session, "mantra_transform_revision", { project_id: projectId, revision_id: revision, operations });
    if (expected !== undefined) expect([operations.map((o) => o.kind), result.model.semantic_hash]).toEqual([operations.map((o) => o.kind), expected]);
    else await mantra("project", "extract", "--project", join(root, "p"), "--model-file", file, result.revision_id);
    for (const operation of operations) seen.add(operation.kind);
    revision = result.revision_id;
  }
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mantra-mcp-vocabulary-")));
  projectId = (await mantra("project", "init", "--name", "vocabulary", join(root, "p"))).project_id;
  session = await connect({ mantra: mantraPath, project_roots: [root], tool_groups: ["read", "write"], work_dir: realpathSync(mkdtempSync(join(tmpdir(), "mantra-mcp-work-"))) });
}, 60_000);
afterAll(async () => {
  await session?.close();
});

const OCCASION = ["--trigger", "dose", "--sharing", "independent", "--before-first-boundary"];

describe("the operations mantra model reports are the operations the transform takes", () => {
  test("parameters, effects, individual parameters, residual error and covariates", async () => {
    await chain("one_compartment_oral", [
      ["set-parameter", "CL", "--value", "5"],
      { kind: "set_initial", parameter: "V", value: 22 },
      ["add-parameter", "TVQ", "1.0", "--unit", "L/h"],
      ["remove-parameter", "TVQ"],
      ["add-effect", "ETA_X", "--block", "IIV", "--variance", "0.04"],
      ["set-block-structure", "IIV", "--group", "ETA_CL,ETA_V", "--group", "ETA_KA", "--group", "ETA_X"],
      ["set-block-structure", "IIV", "--dense"],
      ["set-covariance", "ETA_CL", "ETA_KA", "0.02"],
      ["remove-effect", "ETA_X"],
      ["add-individual", "F_i", "--unit", "1", "--expression", "1.0"],
      ["set-expression", "F_i", "--expression", "0.9"],
      ["remove-individual", "F_i"],
      ["set-residual-error", "DV", "--likelihood", "proportional_normal", "--residual", "sigma_prop=SIGMA_PROP"],
      ["add-covariate-effect", "CL_i", "WT", "--form", "power", "--reference", "70", "--coefficient", "THETA_WT=0.75:1:real"],
      ["add-covariate-term", "V_i", "AGE", "--term", "linear", "--entry", "multiplicative", "--chart", "log", "--reference", "40", "--coefficient", "THETA_AGE=0.1:1:real"],
      ["set-imputation", "WT", "step_forward"],
    ]);
  }, 120_000);

  test("ports, relations, rules, renames, dosing, occasions, mixtures, networks and the component", async () => {
    await chain("one_compartment_oral", [
      ["add-output", "CONC2", "--expression", "central / V_i", "--unit", "mg/L"],
      ["remove-output", "CONC2"],
      ["add-covariate-effect", "CL_i", "AGE", "--form", "exponential", "--reference", "40", "--coefficient", "THETA_AGE=0.01:1/a:real"],
      ["add-input", "AGE_IN", "--covariate", "AGE", "--unit", "a"],
      ["remove-input", "AGE_IN"],
      ["add-parameter", "V2", "50", "--unit", "L"],
      ["relate", "VREL", "factor", "--dependent", "V2", "--source", "V", "--auxiliary", "V_RATIO"],
      ["remove-relation", "VREL"],
      ["remove-parameter", "V2"],
      ["add-model-event", "--rule", "{id = EXTRA, trigger = state_start(), events = [{delay = 2.0, unit = {symbol = h}, action = dose(administration = extravascular, amount = 5.0)}]}"],
      ["remove-model-event", "EXTRA"],
      ["set-dose-value", "bioavailability", "--source", "literal:0.9"],
      ["add-occasion-effect", "KAPPA_CL", "CL_i", "--block", "IOV", "--variance", "0.04", ...OCCASION, "own_occasion"],
      ["set-level", "IOV", "occasion", ...OCCASION, "reject"],
      ["rename", "--class", "parameter", "CL", "TVCL"],
    ]);
    await chain("one_compartment_oral", [
      ["add-mixture", "MIX", "--class", "slow", "--class", "fast", "--weights", "0.5,0.5", "--split", "Ka=0.8,1.6"],
      ["remove-mixture", "--keep", "slow"],
    ]);
    await chain("one_compartment_oral", [
      ["add-network", "EFF", "--input", "WT:kg:70:15", "--hidden", "2:tanh", "--network-output", "EFFECT:1:positive", "--seed", "17"],
    ]);
    // One checked network edit (#447): a stated network and the expression that calls it, made
    // against the digest of the package it meets.
    await chain("one_compartment_oral", [
      async (file) => {
        const request = join(root, "network-edit.json");
        await Bun.write(request, JSON.stringify({
          schema_version: "mantra.network-edit/v1alpha1",
          base_digest: (await mantra("model", "check", file)).package_hash,
          action: "insert",
          network: {
            id: "SIZE",
            inputs: [{ id: "WT", unit: { symbol: "kg" }, center: 70, scale: 15 }],
            layers: [{ kind: "dense", width: 1, activation: "tanh", weights: [{ constant: 1 }] }],
            outputs: [{ id: "EFFECT", unit: { symbol: "1" }, transform: "identity", offset: 1, scale: 0.2 }],
          },
          calls: [{
            site: { kind: "individual_parameter", id: "CL_i" },
            expression: { op: "multiply", args: [
              { op: "fixed", id: "CL" },
              { op: "network", network: "SIZE", output: "EFFECT", inputs: [{ op: "covariate", id: "WT" }] },
              { op: "exp", arg: { op: "random_effect", id: "ETA_CL" } },
            ] },
          }],
          reads: ["WT"],
        }));
        return ["apply-network", "--request", request];
      },
    ]);
    await chain("one_compartment_oral", [
      ["add-component", "one_compartment_linear", "PK", "--set", "administration=iv_bolus", "--set", "clearance=CL_i", "--set", "volume=V_i"],
      { kind: "add_peripheral", clearance: { id: "Q", value: 2, unit: "L/h", domain: "positive" }, volume: { id: "V2", value: 30, unit: "L", domain: "positive" } },
    ]);
    await chain("generic_ode_one_compartment", [
      ["add-trajectory", "BW", "BW_i", "--unit", "kg", "--form", "linear", "--clock", "time(h)", "--parameter", "BW0=70:kg", "--parameter", "BWSLOPE=0.001:kg/h:real", "--error", "SIGMA_BW=0.1:kg", "--window", "0,672"],
    ]);
    // Declared reactions (#329): the template's elimination declared with its rate written in
    // another order, so deriving the derivatives from it rewrites them.
    await chain("generic_ode_one_compartment", [
      ["add-reaction", "--declare-only", "--reaction", "{id = elimination, stoichiometry = {Central = -1}, rate = expression(expression = Central * CL_i / V_i)}"],
      ["derive-derivatives"],
      ["add-reaction", "--reaction", "{id = second_elimination, stoichiometry = {Central = -1}, rate = mass_action(forward = CL_i / V_i)}"],
      ["remove-reaction", "second_elimination"],
    ]);
    // A declared state assignment (#329), added and removed.
    await chain("generic_ode_one_compartment", [
      ["add-assignment", "--assignment", "{id = washout, values = {Central = literal(value = 0)}}"],
      ["remove-assignment", "washout"],
    ]);
    // Process noise on the component (#22), declared and removed through `mantra model apply`.
    await chain("generic_ode_one_compartment", [
      ["apply", "--op", JSON.stringify({ kind: "add_process_noise", process_noise: { drivers: ["W"], diffusion: { Central: { W: { op: "constant", value: 0.1 } } } } })],
      ["apply", "--op", JSON.stringify({ kind: "remove_process_noise" })],
    ]);
  }, 120_000);

  test("every likelihood kind's own example, where its base is a template", async () => {
    const kinds = (await ok(session, "mantra_model_explain", { topic: "likelihood" })).explanation.kinds.map((k: any) => k.kind);
    const bases = new Map<string, string>();
    let applied = 0;
    for (const kind of kinds) {
      const example = (await ok(session, "mantra_model_explain", { topic: "likelihood", kind })).explanation.example;
      if (!example?.operations || example.base === "empty") continue;
      if (!bases.has(example.base)) {
        bases.set(example.base, (await ok(session, "mantra_new_model", { project_id: projectId, model_id: `base-${example.base}`, template: example.base })).revision_id);
      }
      const result = await call(session, "mantra_transform_revision", { project_id: projectId, revision_id: bases.get(example.base), operations: example.operations });
      expect([kind, result.isError ?? false]).toEqual([kind, false]);
      for (const operation of example.operations) seen.add(operation.kind);
      applied += 1;
    }
    expect(applied).toBeGreaterThan(15);
  }, 120_000);

  test("what this check covers, and what it does not", async () => {
    const all: string[] = (await ok(session, "mantra_model_explain", { topic: "operation" })).explanation.kinds.map((k: any) => k.kind);
    const unchecked = all.filter((kind) => !seen.has(kind)).sort();
    // `json_patch` is refused by the tool on purpose. The others are not replayed here: a
    // register needs a rule that reads it, removing a chain needs its members moved first,
    // `add_iov_lumped` on these templates gives a second subject-level block the compiler refuses,
    // and a spatial field (#22) is a model's one structural component, which every template
    // already declares, so neither field operation applies to one.
    expect(unchecked).toEqual(["add_iov_lumped", "add_model_event_register", "add_spatial_field", "json_patch", "remove_hidden_chain", "remove_model_event_register", "remove_spatial_field"]);
  });
});
