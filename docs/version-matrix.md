# Version matrix

| mantra | native schemas read | mantra-mcp | mantra-agents | mantra-agent (orchestrator) | MCP SDK | Bun |
| --- | --- | --- | --- | --- | --- | --- |
| 0.1.0 (commit `20d2a97e`) | `mantra.project`, `project-refs`, `run-table`, `attempt`, `run-record`, `job-status`, `step-receipt`, `fit-pipeline-result`, `stage-result` (all `v1alpha1`); `mantra.ui-agent-request`, `ui-agent-response`, `ui-diagnostic` (`v1alpha1`, provisional schemas) | 0.1.0 | 0.1.0 | 0.1.0 | `@modelcontextprotocol/server` and `client` 2.5.0 | 1.3.3 |

Rules:

- `mantra-mcp` refuses a `mantra` whose version is not in its supported list, and refuses a native
  document whose `schema_version` it was not taught, by name.
- An agent refuses a request that is not `mantra.ui-agent-request/v1alpha1` with a valid response
  that names the version it was sent.
- `mantra-agents` uses `mantra-mcp` of the same repository revision for its reads, and the CLI
  reads where the adapter does not start. Neither needs the other to be installed by the user.
- The ui-agent and ui-diagnostic schemas under `packages/contract/schemas/provisional/` were written
  by hand from MANTRA's Rust types and are held to captured requests by a test. They are replaced
  by MANTRA's generated schemas when it publishes them (mantra#335 Stage 0).
