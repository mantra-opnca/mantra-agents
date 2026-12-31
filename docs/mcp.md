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
  "work_dir": "/abs/path/outside/every/root",
  "limits": { "max_result_bytes": 65536, "max_page_size": 50, "read_timeout_ms": 60000, "submit_timeout_ms": 30000, "max_artifact_bytes": 33554432, "compute_timeout_ms": 300000 }
}
```

`bun packages/mcp/src/main.ts update-check [--json]` says whether a newer release of this
repository is published, and does nothing else. A running server never asks.

Only `mantra` and one root are needed; the limits shown are the defaults. An unknown key is an error.
`work_dir` is where the adapter writes what a native command needs as a file (a run materialized
as a bundle, a request document, an output it then reads). It must be outside every root. Left
out, it is a directory under the system's temporary directory, which a reboot clears: a step that
simulates a fit names that fit's bundle there, so name a directory that stays if such a step will
be submitted again later. A configuration or version
error is written to stderr and the process exits 2; stdout carries protocol messages only
(`packages/mcp/test/stdout.test.ts`).

## Tools

Read group (always on):

- the project, job and result contracts: `mantra_capabilities`, `mantra_project_list`,
  `mantra_project_runs`, `mantra_project_show`, `mantra_inspect_model`, `mantra_verify_bundle`,
  `mantra_job_status`, `mantra_run_result`;
- a model revision as MANTRA describes it: `mantra_model_read` (listing, map, status, review,
  check; a review can read a view's events and evaluate the model on them) and
  `mantra_model_explain` (the grammar's kinds, the typed operations and the templates);
- analyses of a recorded run, which the adapter waits for: `mantra_objective_decomposition`,
  `mantra_identifiability`, `mantra_predictive_check` (VPC and NCA check);
- `mantra_figures`, the project's recorded figures.

Write group (`"tool_groups": ["read", "write"]`):

- `mantra_submit_step` and `mantra_cancel_job`, annotated as consequential: one starts a job, the
  other ends one;
- tools that add to a project and run no analysis: `mantra_new_step` (a step for a typed fit,
  simulation, surface exploration or population evaluation), `mantra_new_model` (a root revision
  from a template, or from an empty model with the operations that complete it),
  `mantra_transform_revision` (a new revision by typed operations), `mantra_add_starter_plotset` and `mantra_render_plotset`.

There is no tool that takes an argument vector, a path outside a configured root, or a shell
string. `mantra_new_step` takes an analysis as typed fields; a flag its schema does not name cannot
be passed.

Resources: `mantra://project/{project_id}/manifest/{id}` (pinned ids only, never a ref),
`mantra://project/{project_id}/object/sha256/{hex}` (a run artifact's exact bytes, only with
`allow_subject_level_resources`) and `mantra://project/{project_id}/figure/{hex}/{svg|png}` (a
recorded figure's export, written by `mantra project export-figure`).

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
- An analysis of a run reads that run written back as a bundle by `mantra project materialize`,
  which MANTRA's verifier is asked about on every use. A run is named by attempt or run id; a ref
  is refused there.
- An identifiability report's `state` is given in the report's words (for example
  `locally_identified_at_tested_points`), with the operator it names. It is never shortened to
  "identifiable".
- A figure of population or fit statistics (trace, shrinkage, forest, correlation, spectrum, VPC,
  slices and surfaces, covariate figures, the model map) is served as its recorded bytes. A figure
  that draws subjects' records (observations, residuals against records, random-effect estimates,
  trajectories) is listed and not served unless `allow_subject_level_resources` is true.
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
  `mantra project submit`. A step whose
  `project_id` is another project's is refused. `mantra_cancel_job` requests cancellation through
  `mantra job cancel` and writes nothing for a job that has already ended.
- A model is edited by MANTRA's typed operations only. `packages/mcp/test/vocabulary.test.ts`
  runs each `mantra model` edit subcommand on a file, replays the operations it reports through
  `mantra_transform_revision`, and holds the two results to one semantic hash: 36 of the 41
  operation kinds. Not replayed: `add_model_event_register` and its removal,
  `remove_hidden_chain` and `add_iov_lumped`; `json_patch` is refused on purpose.
- MANTRA registers no model that does not compile, so every revision compiles. An edit that
  compiles only together with another (an input port and the covariate effect that reads it) goes
  in one call's operation list. A draft that does not compile yet has no place in a project.
- The adapter writes to a project only through `mantra project add-model`, `new-step`, `transform`,
  `starter-plotset`, `add-plotset` and `render-plotset`. Each adds an immutable record; none
  changes or removes one, and none registers data. A step is written by one tool and started by
  another, so writing a step never runs an analysis.
- A step submitted through the adapter and the same step submitted through the CLI give artifacts
  with the same digests (`packages/mcp/test/write.test.ts`). The fields that differ are provenance
  only: ids, times, and the recorded command line.

## Hosts checked

| Host | Checked | How |
| --- | --- | --- |
| MCP TypeScript SDK client 2.5.0 on Bun 1.3.3 | yes | every test under `packages/mcp/test/` |
| MCP Inspector 2.19.0 (CLI mode) | yes | `tools/list`, `tools/call`, `resources/templates/list` by hand |
| Claude Code 2.1.348 | yes, read tools | `claude -p --mcp-config FILE --strict-mcp-config --allowedTools mcp__mantra__mantra_capabilities` (2026-12-16): the server connects, its read tools (eight at that commit) are listed, and one `mantra_capabilities` call returns the adapter's result. Not checked: the same server through a project `.mcp.json`, which waits as "Pending approval" until the user approves it, and the submit and cancel tools in this host |

## Not done

- Commands with no tool: `explore-sensitivity`, `diagnostics`, `metrics`, `design` and the design
  family, `fit-pipeline` and `uncertainty` as steps, covariate screening and search, FREM, QSP,
  `document`, tuning sweeps, comparisons and decisions, and registering data or a model file from
  outside the project. A plotset
  other than the starter `fit-diagnostics` one is not written here.
- The tools added after the first ten were checked with the SDK client only, not in the Inspector
  or Claude Code.
- Only the four state-bearing tools (`mantra_project_runs`, `mantra_verify_bundle`, `mantra_job_status`,
  `mantra_run_result`) declare an `outputSchema`; the native blocks inside them are open objects whose
  contracts are MANTRA's own schemas.
- No tool returns a run artifact's rows; `mantra_run_result` is a summary selected from native fields.
- HTTP transport, authentication and multi-user use are out of scope: this is a local stdio server.
