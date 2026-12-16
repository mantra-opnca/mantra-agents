import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const MAIN = resolve(import.meta.dir, "..", "src", "main.ts");

export interface Session {
  client: Client;
  /** Everything the adapter wrote to stderr so far. */
  stderr(): string;
  close(): Promise<void>;
}

export function writeConfig(config: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "mantra-mcp-config-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(config));
  return path;
}

/** Starts the adapter as a host would, over stdio, and connects the SDK's client to it. */
export async function connect(config: Record<string, unknown>): Promise<Session> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MAIN, "--config", writeConfig(config)],
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const client = new Client({ name: "mantra-mcp-tests", version: "0.0.0" });
  await client.connect(transport);
  return { client, stderr: () => stderr, close: () => client.close() };
}

export async function call(session: Session, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await session.client.callTool({ name, arguments: args });
  return result;
}

/** The structured content of a tool call that must succeed. */
export async function ok(session: Session, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await call(session, name, args);
  if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
  return result.structuredContent;
}

/** The error of a tool call that must fail. */
export async function refused(session: Session, name: string, args: Record<string, unknown> = {}): Promise<{ kind: string; message: string }> {
  const result = await call(session, name, args);
  if (!result.isError) throw new Error(`${name} succeeded where it had to fail: ${JSON.stringify(result.structuredContent).slice(0, 400)}`);
  return result.structuredContent.error;
}
