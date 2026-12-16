# Inputs the tests build their projects from

- `simple_initial.model.json`, `simple_population.events.json`: copied unchanged from
  `validation/basic/fixtures/` of `mantra` at `20d2a97e`. The events are simulated, not patient data.
- `pipeline-short-then-laplace.json`: a two-stage request whose first stage stops after one
  iteration, so the second is `not_run` under the default `require_converged` continuation.
