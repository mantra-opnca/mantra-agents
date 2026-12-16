# Tools and the MANTRA contracts behind them

Checked against `mantra 0.1.0` at MANTRA commit `2f979571`.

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
| `mantra_model_read` | `mantra model show --format json [--view map]`, `model status`, `model review [--events VIEW_EVENTS [--evaluate]]` (the events being the view's effective object, held to its digest), `model check`, on the revision's model object held to its digest | the command's report (`mantra.model-map/v1alpha2` for the map) |
| `mantra_model_explain` | `mantra model explain --format json TOPIC [KIND]`, or `mantra model templates` | the explanation |
| `mantra_new_model` | `mantra model new --id ID [--template T] FILE`, `mantra model apply FILE --op @OPS`, then `mantra project add-model FILE`, the file under the work directory | `mantra.model-revision/v1alpha1` |
| `mantra_objective_decomposition` | `mantra project materialize`, `verify-bundle`, then `mantra objective-decomposition BUNDLE --format json --subjects 0 [--against BUNDLE]` | `mantra.objective-decomposition-report/v1alpha1` |
| `mantra_identifiability` | materialize, then `mantra identifiability MODEL EVENTS --request FILE [--fit-report ESTIMATES]`, model and events being the bundle's own | `mantra.identifiability-request/v1alpha1` in, `mantra.identifiability-report/v1alpha1` out |
| `mantra_predictive_check` | materialize both runs, then `mantra vpc` or `mantra nca-check MODEL EVENTS --fit BUNDLE --simulation BUNDLE --request FILE` | `mantra.vpc-summary/v1alpha1`, or the NCA check's summary |
| `mantra_figures` | `mantra project figures [--all]` | `mantra.figure-list/v1alpha1` |
| figure resource | `mantra project figures --all`, then `mantra project export-figure --format svg|png` | the export's bytes, verified by MANTRA against the figure's manifest |
| `mantra_new_step` | `mantra project new-step --revision REV --view VIEW --command fit|simulate|explore|evaluate-population [--request request=FILE] NAME [-- FLAGS]`, the flags built from typed fields; a `fit_run` is materialized first and passed as `--fit` or `--fit-report` | `mantra.step/v1alpha1`, `mantra.step-analysis/v1alpha1` |
| `mantra_transform_revision` | `mantra project transform --op @FILE [--note] [--name] REV` | `mantra.model-revision/v1alpha1` |
| `mantra_add_starter_plotset` | `mantra project starter-plotset --kind fit-diagnostics --fit ATTEMPT [--simulation ATTEMPT --vpc-request FILE]`, then `mantra project add-plotset` | `mantra.plotset/v1alpha1` |
| `mantra_render_plotset` | `mantra project render-plotset [--plot NAME] PLOTSET` (exit 1 with a record is a result) | `mantra.plotset-render/v1alpha1` |

Not exposed, on purpose: a command that takes model and data paths from the caller;
`project init|add-model|add-data|set-ref|record-attempt`; `project submit --wait`; a raw
`json_patch`. A model and its data are reached through a revision, a view or a recorded run.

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
7. Closed at MANTRA `2f979571`: a `--script` action `wait-agent` holds a headless run until the
   agent answers, so a script accepts a proposal. (mantra#335, mantra#430)
8. Closed at MANTRA `2f979571`: the `v1alpha2` request's `reported` gives each artifact's own fit
   record, its `converged` flag included. (mantra#335)
9. **Commands that write no bundle cannot be steps.** `vpc`, `nca-check`, `identifiability` and
   `objective-decomposition` are not among `new-step`'s commands, so their results are not
   recorded in a project. The adapter runs them on a materialized run and returns the report;
   a VPC is kept only as a plotset's figure.
10. **A step that simulates a fit names the fit by a path.** `simulate --fit` takes a bundle
    directory, so the step's analysis holds the path of the adapter's materialized copy. A
    `--fit RUN` resolved by the project would make such a step portable.
11. **A review's evaluation prints its first subject's records.** `model review --evaluate` gives
    `first_subject` and `first_records` as a sample. The adapter withholds both.
