# mantra-mcp

An MCP server over stdio that exposes MANTRA's project, job and result contracts. It is an
adapter: every tool runs one named `mantra` command or reads one object from a project's store by
its recorded digest, and returns MANTRA's own documents, bounded. It adds no scientific
interpretation, never repairs or defaults a document it cannot read, and holds no state between
calls: a job outlives the adapter and the client.

## Run

```sh
bun packages/mcp/src/main.ts --config /abs/path/config.json     # or MANTRA_MCP_CONFIG
```

```json
{
  "mantra": "/abs/path/to/mantra",
  "project_roots": ["/abs/path/to/projects"],
  "bundle_roots": ["/abs/path/to/bundles"],
  "tool_groups": ["read"],
  "allow_subject_level_resources": false,
  "limits": { "max_result_bytes": 65536, "max_page_size": 50, "read_timeout_ms": 60000, "submit_timeout_ms": 30000, "max_artifact_bytes": 33554432 }
}
```

Only `mantra` and one root are needed; the limits shown are the defaults. An unknown key is an error. A configuration or version
error is written to stderr and the process exits 2; stdout carries protocol messages only
(`packages/mcp/test/stdout.test.ts`).

## Tools

Read group (always on): `mantra_capabilities`, `mantra_project_list`, `mantra_project_runs`,
`mantra_project_show`, `mantra_inspect_model`, `mantra_verify_bundle`, `mantra_job_status`,
`mantra_run_result`. Write group (`"tool_groups": ["read", "write"]`): `mantra_submit_step`,
`mantra_cancel_job`, both annotated as consequential. There is no tool that takes an argument
vector, a path outside a configured root, or a shell string.

Resources: `mantra://project/{project_id}/manifest/{id}` (pinned ids only, never a ref) and
`mantra://project/{project_id}/object/sha256/{hex}` (a run artifact's exact bytes, only with
`allow_subject_level_resources`).

`docs/tool-mapping.md` gives the command and schema behind each. `fixtures/mcp/tools-list.json` is
the manifest as a client receives it, and `fixtures/mcp/session.json` a recorded session.

## What a result says, and does not

- `execution_state` (did the job end, and how), `artifact_state` (are the recorded bytes there and
  unaltered) and `scientific_status` (MANTRA's own `success`, `partial` or `failed`) are three
  fields. None is derived from another. Exit 0 is not convergence; `partial` is not complete; a
  job that is `unknown` stays `unknown`.
- A fit's objective is given by MANTRA's name for it with its declared settings. Its
  `population_evaluation` block is nested under that name because its `status` can read
  `converged` beside a fit whose `converged` is false.
- A pipeline's `authoritative_stage` is null unless MANTRA's own result names one.
- An artifact is found by its recorded kind and digest, never by file name. A missing, altered,
  oversized or withheld payload is said as that state.
- A ref is a moving name. Tools that need identity take a pinned id; a tool that accepts a ref
  returns the id it resolved to.
- Results are bounded: a block over the limit is replaced by its size and outline with
  `truncated: true`, lists are paged in native order, subject-level rows are withheld with their
  count kept, and this machine's paths, host and user names are withheld.

## Boundary

- The `mantra` executable is the configured absolute path, started with an argument array, a small
  environment, a time limit and an output cap. Its version is checked at start.
- A project is addressed by its id and found under a configured root; a bundle by a root index and
  a relative path whose real path must stay inside that root. `..`, absolute paths, symlink escapes
  and a project id that does not match are refused before anything runs.
- `mantra_submit_step` submits a step that already exists in the project, through
  `mantra project submit`; the adapter does not write steps, models or data. A step whose
  `project_id` is another project's is refused. `mantra_cancel_job` requests cancellation through
  `mantra job cancel` and writes nothing for a job that has already ended.
- A step submitted through the adapter and the same step submitted through the CLI give artifacts
  with the same digests (`packages/mcp/test/write.test.ts`). The fields that differ are provenance
  only: ids, times, and the recorded command line.

## Hosts checked

| Host | Checked | How |
| --- | --- | --- |
| MCP TypeScript SDK client 2.5.0 on Bun 1.3.3 | yes | every test under `packages/mcp/test/` |
| MCP Inspector 2.19.0 (CLI mode) | yes | `tools/list`, `tools/call`, `resources/templates/list` by hand |
| Claude Code 2.1.348 | yes, read tools | `claude -p --mcp-config FILE --strict-mcp-config --allowedTools mcp__mantra__mantra_capabilities` (2026-12-16): the server connects, its eight read tools are listed, and one `mantra_capabilities` call returns the adapter's result. Not checked: the same server through a project `.mcp.json`, which waits as "Pending approval" until the user approves it, and the submit and cancel tools in this host |

## Not done

- Only the four state-bearing tools (`mantra_project_runs`, `mantra_verify_bundle`, `mantra_job_status`,
  `mantra_run_result`) declare an `outputSchema`; the native blocks inside them are open objects whose
  contracts are MANTRA's own schemas.
- No tool returns a run artifact's rows; `mantra_run_result` is a summary selected from native fields.
- HTTP transport, authentication and multi-user use are out of scope: this is a local stdio server.
