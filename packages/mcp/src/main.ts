#!/usr/bin/env bun
// The stdio entry. stdout carries MCP messages and nothing else; every diagnostic goes to stderr.
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { CompatibilityError, updateCheckCommand } from "@mantra/contract";
import { ConfigError, loadConfig } from "./config.ts";
import { buildServer, createContext } from "./server.ts";

function configPath(argv: readonly string[]): string {
  const index = argv.indexOf("--config");
  const fromFlag = index >= 0 ? argv[index + 1] : undefined;
  const path = fromFlag ?? process.env.MANTRA_MCP_CONFIG;
  if (!path) throw new ConfigError("name a configuration file with --config PATH or MANTRA_MCP_CONFIG");
  return path;
}

if (process.argv[2] === "update-check") process.exit(await updateCheckCommand(process.argv.slice(3)));

try {
  const config = loadConfig(configPath(process.argv.slice(2)));
  const context = await createContext(config);
  console.error(`mantra-mcp: mantra ${context.native.mantraVersion}, ${config.projectRoots.length} project root(s), tool groups ${config.toolGroups.join("+")}`);
  serveStdio(() => buildServer(context), { onerror: (error) => console.error(`mantra-mcp: ${error.message}`) });
} catch (error) {
  if (error instanceof ConfigError || error instanceof CompatibilityError) {
    console.error(`mantra-mcp: ${error.name}: ${error.message}`);
    process.exit(2);
  }
  throw error;
}
