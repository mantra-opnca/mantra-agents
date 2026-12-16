import { beforeAll, expect, test } from "bun:test";
import { resolve } from "node:path";
import { writeConfig } from "./harness.ts";
import { scenario, type Scenario } from "./scenario.ts";

let s: Scenario;
beforeAll(async () => {
  s = await scenario();
}, 120_000);

// Raw bytes, with no SDK on the reading side: every line the adapter writes on stdout is one
// JSON-RPC message, also when a tool fails and when the native command writes to its own stderr.
test("stdout carries JSON-RPC messages and nothing else", async () => {
  const config = writeConfig({ mantra: s.mantra, project_roots: [s.projectsRoot] });
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "..", "src", "main.ts"), "--config", config], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mantra_project_runs", arguments: { project_id: s.projectId } } });
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "mantra_project_show", arguments: { project_id: s.projectId, id: "no-such-ref" } } });
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "mantra_job_status", arguments: { project_id: s.projectId, job_id: s.unknownJob } } });

  const decoder = new TextDecoder();
  let buffer = "";
  const messages: any[] = [];
  const reader = child.stdout.getReader();
  const deadline = Date.now() + 30_000;
  while (messages.filter((m) => m.id !== undefined).length < 4 && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim() === "") continue;
      messages.push(JSON.parse(line)); // a non-JSON line fails the test here
    }
  }
  child.stdin.end();
  child.kill();
  expect(buffer.trim()).toBe("");
  expect(messages.length).toBeGreaterThanOrEqual(4);
  for (const message of messages) expect(message.jsonrpc).toBe("2.0");
  const byId = new Map(messages.filter((m) => m.id !== undefined).map((m) => [m.id, m]));
  expect(byId.get(2).result.structuredContent.rows.length).toBeGreaterThan(0);
  expect(byId.get(3).result.isError).toBe(true);
  expect(byId.get(4).result.structuredContent.execution_state).toBe("unknown");
}, 60_000);
