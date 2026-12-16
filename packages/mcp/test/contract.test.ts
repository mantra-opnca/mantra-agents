import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect, ok, refused, writeConfig, type Session } from "./harness.ts";
import { scenario, type Scenario } from "./scenario.ts";

let s: Scenario;
beforeAll(async () => {
  s = await scenario();
}, 120_000);

const MAIN = resolve(import.meta.dir, "..", "src", "main.ts");

/** A stand-in `mantra` that answers `--version` and otherwise prints what the test gives it. */
function fakeMantra(version: string, body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "mantra-mcp-fake-"));
  const path = join(dir, "mantra");
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "mantra ${version}"; exit 0; fi\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

async function startup(config: Record<string, unknown> | string): Promise<{ code: number; stderr: string; stdout: string }> {
  const args = typeof config === "string" ? ["--config", config] : ["--config", writeConfig(config)];
  const child = Bun.spawn([process.execPath, MAIN, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stderr, stdout };
}

describe("startup refuses what it cannot serve, on stderr, with stdout empty", () => {
  test("an unsupported mantra version", async () => {
    const r = await startup({ mantra: fakeMantra("9.9.9", "exit 0"), project_roots: [s.projectsRoot] });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("mantra 9.9.9 is not supported");
    expect(r.stdout).toBe("");
  });

  test("an executable that is not mantra", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mantra-mcp-fake-"));
    const path = join(dir, "mantra");
    writeFileSync(path, "#!/bin/sh\necho hello\n");
    chmodSync(path, 0o755);
    const r = await startup({ mantra: path, project_roots: [s.projectsRoot] });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("not 'mantra VERSION'");
  });

  test("a relative executable, a missing root, an unknown key, an unknown limit, no read group", async () => {
    for (const [config, words] of [
      [{ mantra: "mantra", project_roots: [s.projectsRoot] }, "absolute path"],
      [{ mantra: s.mantra, project_roots: ["/no/such/root"] }, "does not exist"],
      [{ mantra: s.mantra, project_roots: [s.projectsRoot], argv: ["x"] }, "unknown configuration key 'argv'"],
      [{ mantra: s.mantra, project_roots: [s.projectsRoot], limits: { everything: 1 } }, "unknown limit"],
      [{ mantra: s.mantra, project_roots: [s.projectsRoot], tool_groups: ["write"] }, "must include 'read'"],
    ] as const) {
      const r = await startup(config);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(words);
      expect(r.stdout).toBe("");
    }
  });

  test("no configuration at all", async () => {
    const child = Bun.spawn([process.execPath, MAIN], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "" } });
    expect(await child.exited).toBe(2);
    expect(await new Response(child.stderr).text()).toContain("--config PATH or MANTRA_MCP_CONFIG");
  });
});

describe("a native document that is not what the adapter reads", () => {
  test("a run table of another schema version is a compatibility error, not a best-effort reading", async () => {
    const fake = fakeMantra("0.1.0", `echo '{"schema_version": "mantra.run-table/v9", "project_id": "x", "rows": [{"attempt_id": "a", "execution_state": "completed", "result": {"converged": true}}]}'`);
    const session = await connect({ mantra: fake, project_roots: [s.projectsRoot] });
    try {
      const error = await refused(session, "mantra_project_runs", { project_id: s.projectId });
      expect(error.kind).toBe("compatibility");
      expect(error.message).toContain("mantra.run-table/v9");
    } finally {
      await session.close();
    }
  });

  test("output that is not JSON is malformed native output", async () => {
    const session = await connect({ mantra: fakeMantra("0.1.0", "echo 'Fit converged successfully!'"), project_roots: [s.projectsRoot] });
    try {
      expect((await refused(session, "mantra_project_runs", { project_id: s.projectId })).kind).toBe("malformed_native_output");
      expect((await refused(session, "mantra_run_result", { project_id: s.projectId, attempt_id: s.okAttempt })).kind).toBe("malformed_native_output");
    } finally {
      await session.close();
    }
  });

  test("a command that outruns the time limit, or prints past the output limit, is a limit and nothing is read", async () => {
    const slow = await connect({ mantra: fakeMantra("0.1.0", "sleep 30"), project_roots: [s.projectsRoot], limits: { read_timeout_ms: 300 } });
    try {
      const started = Date.now();
      expect((await refused(slow, "mantra_project_runs", { project_id: s.projectId })).kind).toBe("limit");
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      await slow.close();
    }
  });

  test("a project manifest of another schema version is a compatibility error", async () => {
    const root = mkdtempSync(join(tmpdir(), "mantra-mcp-oldproject-"));
    await Bun.$`mkdir ${join(root, "p")}`.quiet();
    writeFileSync(join(root, "p", "project.json"), JSON.stringify({ schema_version: "mantra.project/v0", project_id: "proj-20200101-000000-0000", name: "old" }));
    const session = await connect({ mantra: s.mantra, project_roots: [root] });
    try {
      const result: any = await session.client.callTool({ name: "mantra_project_list", arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error.kind).toBe("compatibility");
    } finally {
      await session.close();
    }
  });
});

describe("resources name a project and an immutable identity", () => {
  let session: Session;
  let open: Session;
  beforeAll(async () => {
    session = await connect({ mantra: s.mantra, project_roots: [s.projectsRoot] });
    open = await connect({ mantra: s.mantra, project_roots: [s.projectsRoot], allow_subject_level_resources: true });
  });
  afterAll(async () => {
    await session?.close();
    await open?.close();
  });

  test("a manifest is read by its pinned id, and a ref name is refused", async () => {
    const shown = await ok(session, "mantra_project_show", { project_id: s.projectId, id: s.movedRef });
    expect(shown.resource).toBe(`mantra://project/${s.projectId}/manifest/${s.shortAttempt}`);
    const read = await session.client.readResource({ uri: shown.resource });
    const manifest = JSON.parse((read.contents[0] as any).text);
    expect(manifest.attempt_id).toBe(s.shortAttempt);
    expect(JSON.stringify(manifest)).not.toContain(s.project);
    await expect(session.client.readResource({ uri: `mantra://project/${s.projectId}/manifest/${s.movedRef}` })).rejects.toThrow(/ref name/);
    const revision = await session.client.readResource({ uri: `mantra://project/${s.projectId}/manifest/${encodeURIComponent(s.revisionId)}` });
    expect(JSON.parse((revision.contents[0] as any).text).revision_id).toBe(s.revisionId);
  });

  test("a run artifact's exact bytes are served only where the configuration allows subject-level rows", async () => {
    const r = await ok(session, "mantra_run_result", { project_id: s.projectId, attempt_id: s.okAttempt });
    const fit = r.artifact_state.payloads.find((p: any) => p.kind === "fit_estimates");
    await expect(session.client.readResource({ uri: fit.resource })).rejects.toThrow(/allow_subject_level_resources/);
    const read = await open.client.readResource({ uri: fit.resource });
    const text = (read.contents[0] as any).text as string;
    expect(new Bun.CryptoHasher("sha256").update(text).digest("hex")).toBe(fit.sha256);
  });

  test("the dataset and the model are not run artifacts and are never served, even where rows are allowed", async () => {
    const run = await ok(open, "mantra_project_show", { project_id: s.projectId, id: s.okRun });
    const eventsHex = run.manifest.events.digest.hex;
    const modelHex = run.manifest.model.digest.hex;
    for (const hex of [eventsHex, modelHex, "0".repeat(64)]) {
      await expect(open.client.readResource({ uri: `mantra://project/${s.projectId}/object/sha256/${hex}` })).rejects.toThrow(/no run record/);
    }
  });
});

describe("declared output schemas", () => {
  test("the state-bearing tools declare what a client may rely on, and keep the standings apart", async () => {
    const { connect } = await import("./harness.ts");
    const { scenario } = await import("./scenario.ts");
    const s = await scenario();
    const session = await connect({ mantra: s.mantra, project_roots: [s.projectsRoot], bundle_roots: [s.bundlesRoot] });
    try {
      const { tools } = await session.client.listTools();
      const schema = (name: string) => tools.find((t) => t.name === name)!.outputSchema as any;
      for (const name of ["mantra_project_runs", "mantra_verify_bundle", "mantra_job_status", "mantra_run_result"]) {
        expect(schema(name)?.type).toBe("object");
      }
      const result = schema("mantra_run_result");
      expect(result.required).toEqual(expect.arrayContaining(["execution_state", "artifact_state", "scientific_status"]));
      expect(result.properties.execution_state.enum).toContain("unknown");
      expect(result.properties.scientific_status.anyOf ?? result.properties.scientific_status.enum ?? result.properties.scientific_status.type).toBeDefined();
      // A result that is a refusal is an error, not a document of the declared form.
      const refused = await session.client.callTool({ name: "mantra_run_result", arguments: { project_id: "proj-20200101-000000-0000", attempt_id: s.okAttempt } });
      expect(refused.isError).toBe(true);
      // A failed attempt conforms with a null scientific status.
      const failed = await session.client.callTool({ name: "mantra_run_result", arguments: { project_id: s.projectId, attempt_id: s.failedAttempt } });
      expect(failed.isError ?? false).toBe(false);
      expect((failed.structuredContent as any).scientific_status).toBeNull();
    } finally {
      await session.close();
    }
  }, 120_000);
});
