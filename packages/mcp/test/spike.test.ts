import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect, ok, type Session } from "./harness.ts";
import { scenario, type Scenario } from "./scenario.ts";

let s: Scenario;
let session: Session;

beforeAll(async () => {
  s = await scenario();
  session = await connect({ mantra: s.mantra, project_roots: [s.projectsRoot], bundle_roots: [s.bundlesRoot] });
}, 120_000);
afterAll(async () => {
  await session?.close();
});

describe("the stdio spike (#311 Stage 0)", () => {
  test("the SDK's client completes the opening exchange with the adapter on Bun", () => {
    expect(session.client.getServerVersion()?.name).toBe("mantra-mcp");
    expect(session.client.getInstructions()).toContain("completed job is not a converged fit");
  });

  test("capabilities name versions, roots by index and the native schemas, and no path", async () => {
    const caps = await ok(session, "mantra_capabilities");
    expect(caps.mantra_version).toBe("0.1.0");
    expect(caps.tool_groups).toEqual(["read"]);
    expect(caps.project_roots).toEqual([{ index: 0, name: "projects" }]);
    expect(caps.native_schemas).toContain("mantra.run-table/v1alpha1");
    expect(JSON.stringify(caps)).not.toContain(s.projectsRoot);
  });

  test("every tool's input schema is closed, and with only the read group no tool writes", async () => {
    const { tools } = await session.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "mantra_capabilities",
      "mantra_figures",
      "mantra_identifiability",
      "mantra_inspect_model",
      "mantra_job_status",
      "mantra_model_explain",
      "mantra_model_read",
      "mantra_objective_decomposition",
      "mantra_predictive_check",
      "mantra_project_list",
      "mantra_project_runs",
      "mantra_project_show",
      "mantra_run_result",
      "mantra_verify_bundle",
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }
  });

  test("an argument the schema does not name is rejected, not ignored", async () => {
    const result: any = await session.client
      .callTool({ name: "mantra_capabilities", arguments: { argv: ["rm", "-rf"] } })
      .catch((error: Error) => ({ isError: true, thrown: error.message }));
    expect(result.isError).toBe(true);
  });

  test("the adapter's own diagnostics went to stderr", () => {
    expect(session.stderr()).toContain("mantra-mcp: mantra 0.1.0");
  });
});
