# The pinned `mantra`

Everything here runs a `mantra` executable that someone built and named. The hub's own code never
downloads or builds one. GitHub CI builds `mantra` and `mantra-ui` from the commit named in
`.github/actions/mantra/action.yml`; moving the pin includes that commit.

- Tests and scripts read `MANTRA_CLI` and `MANTRA_UI`; without them, `.mantra-bin/mantra` and
  `.mantra-bin/mantra-ui` (git-ignored). `.mantra-bin/REVISION` holds the MANTRA commit they were
  built from (`.mantra-bin/BUILD` says which build), and every captured fixture is stamped with it.
- `mantra-mcp` takes the executable from its configuration file (`mantra`, an absolute path) and
  checks `mantra --version` against `SUPPORTED_MANTRA_VERSIONS` (`packages/contract/src/version.ts`)
  before it serves a tool. Another version is a compatibility error at start, never a best-effort read.
- An agent given `--project DIR` reads through `--mantra PATH`, else `MANTRA_CLI`, else `mantra` on
  `PATH`.

The fixtures in this revision were captured with `mantra 0.1.0` at MANTRA commit `2f979571`.
To move the pin: copy the new executables, write the new commit to `.mantra-bin/REVISION`, run
`bun evals/capture.ts` and `bun packages/mcp/scripts/capture-samples.ts`, then `bun test`. A
request MANTRA's schemas no longer read fails `packages/contract/test/ui-agent.test.ts`.

The schemas under `packages/contract/schemas/` are copies of MANTRA's generated
`schemas/ui-*.schema.json`. With `MANTRA_SCHEMAS` naming that directory (as MANTRA's
`just check-agents` sets it), a test fails if a copy differs by a byte; to move them, copy the three
files again. In the MANTRA repository this hub is the `agents/` submodule.
