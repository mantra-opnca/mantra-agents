# Inputs the tests build their projects from

- `simple_initial.model.json`, `simple_population.events.json`: copied unchanged from
  `validation/basic/fixtures/` of `mantra` at `20d2a97e`. The events are simulated, not patient data.
- `pipeline-short-then-laplace.json`: a two-stage request whose first stage stops after one
  iteration, so the second is `not_run` under the default `require_converged` continuation.
- `pipeline-short-then-agq-over-guard.json`: a second stage whose adaptive grid is over the guard
  the run declares, so the stage fails before it has a result.
- `vpc.request.json`: `validation/posterior_predictive/fixtures/vpc.json` of `mantra` at `2f979571`,
  unchanged.
- `identifiability.post_fit.request.json`:
  `validation/identifiability_design/fixtures/parent_metabolite.post_fit.request.json`, unchanged.
- `exploration.grid.request.json`: `validation/vectors/fixtures/grid.request.json` with three
  points per axis in place of nine, so a test's step ends quickly.
