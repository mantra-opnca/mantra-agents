# Tools and the MANTRA contracts behind them

Checked against `mantra 0.1.0` at MANTRA commit `20d2a97e`.

| Tool | MANTRA command or read | Native schema returned or read |
| --- | --- | --- |
| `mantra_capabilities` | `mantra --version`, the adapter's configuration | none (adapter's own) |
| `mantra_project_list` | `mantra project ls --project DIR` | `mantra.project/v1alpha1`, `mantra.project-refs/v1alpha1` |
| `mantra_project_runs` | `mantra project runs --project DIR` | `mantra.run-table/v1alpha1` |
| `mantra_project_show` | `mantra project show --project DIR ID --payloads` | the manifest's own (`mantra.attempt/v1alpha1`, `mantra.run-record/v1alpha1`, ...) |
| `mantra_inspect_model` | `mantra inspect-model FILE`, the file being the revision's model object read from `objects/sha256/` and held to its digest | the inspect report |
| `mantra_verify_bundle` | `mantra verify-bundle DIR` (exit 1 with a report is a result) | the verification report |
| `mantra_job_status` | `mantra job status --project DIR JOB` | `mantra.job-status/v1alpha1` |
| `mantra_run_result` | `project runs`, `project show ATTEMPT --payloads`, `project show RUN --payloads`, then the fit artifact read from the store by kind (`fit_estimates`, `fit_stage_result`, `fit_pipeline_result`) and digest | `mantra.run-table`, `mantra.attempt`, `mantra.run-record`, `mantra.stage-result`, `mantra.fit-pipeline-result` (all `v1alpha1`) |
| `mantra_submit_step` | `mantra project submit --step STEP_DIR`, the step directory found under the project by its name | `mantra.step-receipt/v1alpha1` |
| `mantra_cancel_job` | `mantra job status`, then `mantra job cancel --project DIR JOB` | `mantra.job-status/v1alpha1` |

Not exposed, on purpose: `fit`, `simulate`, `fit-pipeline` and every other command that takes
model and data paths directly; `project init|add-model|add-data|new-step|set-ref|record-attempt`;
`project submit --wait`. An analysis is submitted as a step a person or MANTRA already wrote.

## Gaps on MANTRA's side

Found while mapping. Each is worked around here in the stated way and is a candidate change in
MANTRA; none is filed as an issue yet.

1. **A pipeline step's submit receipt has no schema.** `project submit` of a fit-pipeline step
   prints `{"pipeline_job": "..."}` with no `schema_version`. The adapter reads that one key and
   says the receipt is unversioned.
2. **No command prints a run's artifact by kind.** A fit's estimates are reached by reading
   `project show --payloads`, finding the payload of kind `fit_estimates` and reading the object
   file by its digest. The adapter verifies the digest itself. A `project show-artifact RUN KIND`
   would make this one native call.
3. **`project show` prints two shapes.** Without `--payloads` it prints the bare manifest; with it,
   `{kind, manifest, payloads}`. The adapter always passes `--payloads`.
4. **The command catalog is library-only.** `command_spec()` has no CLI endpoint, so
   `mantra_capabilities` cannot list MANTRA's subcommands and flags from MANTRA itself.
5. **`job status` on a job that does not exist exits 0** with its error on stderr. The adapter
   checks that the job's request record exists first.
6. **Attempt manifests hold absolute paths and the user and host names** (`environment.cli_args`,
   `agent.user`, hostname). The adapter withholds them; a portable record would not hold them.
7. **`mantra-ui --headless --script` cannot wait for an agent's answer**, so a script cannot accept
   a proposal. (mantra#335)
8. **The agent request carries no convergence or scientific status** for the selected artifact,
   only a bundle status in which `completed` covers a converged fit. Evidence for the `v1alpha2`
   request fields that mantra#335 leaves as a decision gate.
