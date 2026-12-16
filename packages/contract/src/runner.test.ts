import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MantraRunner } from "./runner.ts";

function script(body: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "mantra-runner-")), "mantra");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

test("arguments reach the command as an array: no shell reads them", async () => {
  const runner = new MantraRunner({ executable: script('for a in "$@"; do echo "[$a]"; done') });
  const result = await runner.run(["a b", "$(echo injected)", "; rm -rf /", "`id`"]);
  expect(result.stdout).toBe("[a b]\n[$(echo injected)]\n[; rm -rf /]\n[`id`]\n");
});

test("only allowlisted environment variables are passed", async () => {
  process.env.MANTRA_TEST_SECRET = "hunter2";
  const runner = new MantraRunner({ executable: script("env") });
  const result = await runner.run([]);
  expect(result.stdout).not.toContain("hunter2");
  expect(result.stdout).toContain("PATH=");
});

test("a command past its time limit is stopped, also when a descendant keeps its pipes open", async () => {
  const runner = new MantraRunner({ executable: script("sleep 30"), timeoutMs: 200 });
  const started = Date.now();
  const result = await runner.run([]);
  expect(result.timedOut).toBe(true);
  expect(result.exitCode).toBeNull();
  expect(Date.now() - started).toBeLessThan(3000);
});

test("output past the cap is drained, flagged and never silently cut", async () => {
  const runner = new MantraRunner({ executable: script("head -c 300000 /dev/zero | tr '\\0' 'x'"), maxOutputBytes: 1000 });
  const result = await runner.run([]);
  expect(result.overflowed).toBe(true);
  expect(result.stdout.length).toBe(1000);
  expect(result.exitCode).toBe(0);
});

test("a relative executable is refused", () => {
  expect(() => new MantraRunner({ executable: "mantra" })).toThrow(/absolute path/);
});
