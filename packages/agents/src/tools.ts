// What an agent may read. The request holds no path, so an agent reads only what the user named
// on the agent's own command line (`--project DIR`), through a fixed list of read-only `mantra`
// commands or the same reads behind `mantra-mcp`. Nothing here writes, submits or cancels, and no
// part of a request or of a model's answer chooses a command or a path.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { bounded, isObject, MantraRunner, scrubLocal, withoutSubjects, type Json, type JsonObject } from "@mantra/contract";

/** The `mantra` subcommands the CLI tools may start, by their leading words. */
export const READ_ONLY_COMMANDS: readonly (readonly string[])[] = [
  ["inspect-model"],
  ["verify-bundle"],
  ["job", "status"],
  ["project", "ls"],
  ["project", "show"],
  ["project", "runs"],
  ["model", "show"],
];

export function isReadOnly(args: readonly string[]): boolean {
  return READ_ONLY_COMMANDS.some((words) => words.every((word, i) => args[i] === word));
}

const ATTEMPT_ID = /^[a-z][a-z0-9-]*-\d{8}-\d{6}-[0-9a-f]{4}$/;
const MAX_BLOCK_BYTES = 24 * 1024;

export interface ReadTools {
  /** How the reads were made, said in the prompt and in reports. */
  readonly source: "mantra-mcp" | "mantra-cli";
  /** The project's run table rows: one per attempt, failed and partial ones included. */
  projectRuns(): Promise<Json>;
  /** One attempt's result as MANTRA recorded it. */
  runResult(attemptId: string): Promise<Json>;
  close(): Promise<void>;
}

function redact(value: Json, directory: string): Json {
  return bounded(withoutSubjects(scrubLocal(value, { directory })), MAX_BLOCK_BYTES);
}

/** The reads through the pinned `mantra` executable itself. */
export class CliReadTools implements ReadTools {
  readonly source = "mantra-cli" as const;
  private readonly runner: MantraRunner;
  private readonly directory: string;

  constructor(options: { mantra: string; project: string; timeoutMs?: number }) {
    this.runner = new MantraRunner({ executable: options.mantra, timeoutMs: options.timeoutMs ?? 30_000 });
    this.directory = resolve(options.project);
  }

  /** Runs one allowlisted command and reads its JSON. Anything else is refused before it starts. */
  async read(args: readonly string[]): Promise<Json> {
    if (!isReadOnly(args)) {
      throw new Error(`\`mantra ${args.slice(0, 2).join(" ")}\` is not one of this agent's read-only commands`);
    }
    const result = await this.runner.run(args);
    if (result.timedOut) throw new Error(`\`mantra ${args[0]}\` did not finish in time`);
    if (result.overflowed) throw new Error(`\`mantra ${args[0]}\` printed more than this agent reads`);
    if (result.exitCode !== 0) throw new Error(`\`mantra ${args[0]}\` exited ${result.exitCode}`);
    try {
      return JSON.parse(result.stdout) as Json;
    } catch {
      throw new Error(`\`mantra ${args[0]}\` did not print JSON`);
    }
  }

  async projectRuns(): Promise<Json> {
    const table = await this.read(["project", "runs", "--project", this.directory]);
    const rows = isObject(table) && Array.isArray(table.rows) ? table.rows : [];
    return redact(rows, this.directory);
  }

  async runResult(attemptId: string): Promise<Json> {
    if (!ATTEMPT_ID.test(attemptId)) throw new Error(`'${attemptId}' is not an attempt id`);
    const shown = await this.read(["project", "show", "--project", this.directory, attemptId]);
    // `project show` prints an envelope (mantra.project-show/v1alpha1); the attempt is its manifest.
    return redact(isObject(shown) ? (shown.manifest ?? null) : null, this.directory);
  }

  async close(): Promise<void> {}
}

const MCP_MAIN = resolve(import.meta.dir, "..", "..", "mcp", "src", "main.ts");

/** The same reads through `mantra-mcp`'s read tools, over stdio. */
export class McpReadTools implements ReadTools {
  readonly source = "mantra-mcp" as const;

  private constructor(
    private readonly client: Client,
    private readonly projectId: string,
    private readonly directory: string,
    private readonly configDir: string,
  ) {}

  static async connect(options: { mantra: string; project: string; timeoutMs?: number }): Promise<McpReadTools> {
    const directory = resolve(options.project);
    const configDir = mkdtempSync(join(tmpdir(), "mantra-agent-mcp-"));
    const configPath = join(configDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ mantra: options.mantra, project_roots: [directory], tool_groups: ["read"] }));
    const transport = new StdioClientTransport({ command: process.execPath, args: [MCP_MAIN, "--config", configPath], stderr: "ignore" });
    const client = new Client({ name: "mantra-agents", version: "0.1.0" });
    try {
      await client.connect(transport, { timeout: options.timeoutMs ?? 30_000 });
      const listed = await McpReadTools.call(client, "mantra_project_list", {});
      const projects = isObject(listed) && Array.isArray(listed.projects) ? listed.projects : [];
      const first = projects[0];
      if (projects.length !== 1 || !isObject(first) || typeof first.project_id !== "string") {
        throw new Error("the named directory is not one project");
      }
      return new McpReadTools(client, first.project_id, directory, configDir);
    } catch (error) {
      await client.close().catch(() => {});
      rmSync(configDir, { recursive: true, force: true });
      throw error;
    }
  }

  private static async call(client: Client, name: string, args: Record<string, unknown>): Promise<Json> {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) {
      const first = Array.isArray(result.content) ? result.content[0] : undefined;
      throw new Error(first && first.type === "text" ? first.text : `${name} failed`);
    }
    return (result.structuredContent ?? {}) as Json;
  }

  async projectRuns(): Promise<Json> {
    const page = await McpReadTools.call(this.client, "mantra_project_runs", { project_id: this.projectId });
    const rows = isObject(page) && Array.isArray(page.rows) ? page.rows : [];
    return redact(rows, this.directory);
  }

  async runResult(attemptId: string): Promise<Json> {
    if (!ATTEMPT_ID.test(attemptId)) throw new Error(`'${attemptId}' is not an attempt id`);
    const result = await McpReadTools.call(this.client, "mantra_run_result", { project_id: this.projectId, attempt_id: attemptId });
    const body: JsonObject = isObject(result) ? { ...result } : {};
    delete body.adapter;
    return redact(body, this.directory);
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => {});
    rmSync(this.configDir, { recursive: true, force: true });
  }
}

/** `mantra-mcp` where it starts, else the CLI reads; which one answered is on the returned tools. */
export async function openReadTools(options: {
  mantra: string;
  project: string;
  prefer?: "mcp" | "cli";
}): Promise<ReadTools> {
  if (options.prefer !== "cli") {
    try {
      return await McpReadTools.connect(options);
    } catch {
      // The adapter is optional: the same reads are made through the CLI.
    }
  }
  return new CliReadTools(options);
}
