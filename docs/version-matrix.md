# Version matrix

| mantra | native schemas read | mantra-mcp | mantra-agents | mantra-agent (orchestrator) | MCP SDK | Bun |
| --- | --- | --- | --- | --- | --- | --- |
| 0.1.0 (commit `2f979571`) | `mantra.project`, `project-refs`, `run-table`, `attempt`, `run-record`, `job-status`, `step-receipt`, `fit-pipeline-result`, `stage-result` (all `v1alpha1`); `mantra.ui-agent-request` (`v1alpha2`), `ui-agent-response` and `ui-diagnostic` (`v1alpha1`), MANTRA's generated schemas | 0.1.0 | 0.1.0 | 0.1.0 | `@modelcontextprotocol/server` and `client` 2.5.0 | 1.3.3 |

Rules:

- `mantra-mcp` refuses a `mantra` whose version is not in its supported list, and refuses a native
  document whose `schema_version` it was not taught, by name.
- An agent refuses a request that is not `mantra.ui-agent-request/v1alpha2` with a valid response
  that names the version it was sent.
- `mantra-agents` uses `mantra-mcp` of the same repository revision for its reads, and the CLI
  reads where the adapter does not start. Neither needs the other to be installed by the user.
- The ui-agent and ui-diagnostic schemas under `packages/contract/schemas/` are copies of MANTRA's
  generated ones, held to the originals by a test wherever `MANTRA_SCHEMAS` is set. The `v1alpha1`
  request (MANTRA before `2f979571`) has no reader here: `mantra-agents` at or before hub commit
  `c349bd8` reads it.
