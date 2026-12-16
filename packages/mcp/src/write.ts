import type { McpServer } from "@modelcontextprotocol/server";
import type { ServerContext } from "./server.ts";

/** The consequential tools (`mantra_submit_step`, `mantra_cancel_job`), registered only where the `write` group is enabled. */
export function registerWriteTools(_server: McpServer, _context: ServerContext): void {
  // Stage 2.
}
