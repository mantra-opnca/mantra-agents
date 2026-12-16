# The pinned `mantra`

Everything here runs a `mantra` executable that someone built and named. Nothing downloads,
builds or searches for one.

- Tests and scripts read `MANTRA_CLI` and `MANTRA_UI`; without them, `.mantra-bin/mantra` and
  `.mantra-bin/mantra-ui` (git-ignored). `.mantra-bin/REVISION` holds the MANTRA commit they were
  built from, and every captured fixture is stamped with it.
- `mantra-mcp` takes the executable from its configuration file (`mantra`, an absolute path) and
  checks `mantra --version` against `SUPPORTED_MANTRA_VERSIONS` (`packages/contract/src/version.ts`)
  before it serves a tool. Another version is a compatibility error at start, never a best-effort read.
- An agent given `--project DIR` reads through `--mantra PATH`, else `MANTRA_CLI`, else `mantra` on
  `PATH`.

The fixtures in this revision were captured with `mantra 0.1.0` at MANTRA commit `20d2a97e`.
To move the pin: copy the new executables, write the new commit to `.mantra-bin/REVISION`, run
`bun evals/capture.ts` and `bun packages/mcp/scripts/capture-samples.ts`, then `bun test`. A
request the provisional schemas no longer read fails `packages/contract/test/ui-agent.test.ts`.
