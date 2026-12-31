# mantra-agents

**MANTRA is still under development. Installation is not recommended.**

This repository is for someone who already analyses population PK data with
[MANTRA](https://github.com/mantra-opnca/mantra) and wants to ask a language model about what is on
screen, or let an MCP client read a MANTRA project. Neither layer computes anything. Both read
MANTRA's reports and act only through MANTRA's commands.

| Package | What it is |
| --- | --- |
| `packages/mcp` (`mantra-mcp`) | An MCP server over stdio that exposes MANTRA's project, job and result contracts as tools and resources. |
| `packages/agents` (`mantra-agents`) | The agents behind `mantra-ui --agent`, one executable per specialist. |
| `packages/orchestrator` (`mantra-agent`) | One executable that routes a question to specialists and merges their answers. |
| `packages/contract` | The shared `mantra` runner, version check, redaction and `mantra.ui-agent-request/v1alpha2` contract. |
| `evals` | Captured requests, deterministic graders, sessions through `mantra-ui` and on-demand real-model runs. |

`docs/version-matrix.md` lists the versions that work together.

## Setup

The hub needs Bun 1.3.3, macOS or Linux, and `mantra` and `mantra-ui` built from
[the MANTRA repository](https://github.com/mantra-opnca/mantra). It accepts `mantra` 0.1.0.

```sh
git clone https://github.com/mantra-opnca/mantra
(cd mantra && cargo build --release --locked -p mantra-cli -p mantra-tui)
git clone https://github.com/mantra-opnca/mantra-agents
cd mantra-agents
bun install --frozen-lockfile
export MANTRA_CLI="$PWD/../mantra/target/release/mantra"
export MANTRA_UI="$PWD/../mantra/target/release/mantra-ui"
```

## An example that calls no model

Start the MCP server on an empty directory of projects and ask what it can do. The three lines sent
are the MCP handshake and one tool call.

```sh
mkdir -p /tmp/mantra-example/projects
printf '{"mantra": "%s", "project_roots": ["/tmp/mantra-example/projects"]}\n' "$MANTRA_CLI" > /tmp/mantra-example/config.json
(printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"example","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"mantra_capabilities","arguments":{}}}'
  sleep 3) | bun packages/mcp/src/main.ts --config /tmp/mantra-example/config.json
```

The second response has `mantra_version` `0.1.0`, the tool groups (`read`) and the document schemas
the server accepts.

An agent can also be run without a model, with a scripted answer. This sends it a request that was
captured from `mantra-ui`:

```sh
printf '{"answer": {"message": "The fit reports converged.", "proposals": []}}\n' > /tmp/mantra-example/stub.json
bun -e 'console.log(JSON.stringify((await Bun.file("evals/fixtures/requests/bundle-converged.json").json()).request))' |
  MANTRA_AGENT_STUB=/tmp/mantra-example/stub.json bun packages/agents/bin/mantra-agent-diagnostics.ts --provider stub
```

It prints one `mantra.ui-agent-response/v1alpha1` document with that message.

## An agent in the workspace

```sh
mantra-ui --agent "/path/to/packages/agents/bin/mantra-agent-navigator.ts" MODEL EVENTS
mantra-ui --agent "/path/to/packages/orchestrator/bin/mantra-agent.ts --agents navigator,diagnostics,request --project DIR" --project DIR
```

Type `@your question` in the palette. Nothing an agent proposes runs until you accept it.

**The default provider calls a model.** It is the Claude Code CLI (`claude`), and `anthropic-api`
uses your own API credentials. Each sends your question as typed, the redacted screen and, with
`--project`, what was read from the project. `docs/agents.md` lists exactly what is sent. Read it
before using an agent on work you cannot share.

## The MCP server

```sh
bun packages/mcp/src/main.ts --config config.json
```

`docs/mcp.md` has the configuration, the tools and the security boundary, and
`docs/tool-mapping.md` maps every tool to the MANTRA command and schema behind it. An MCP client that
reads results also sends them to whatever model it uses.

## Experimental features and limits

- The agents are experimental. The recorded real-model runs cover ten cases with one model, and the
  graders test rules, not the usefulness of an answer.
- The claim guard reads sentences with patterns. It withholds some true answers and does not prove
  that an answer it passes is right.
- Redaction removes paths, host and user names and subject-level values from what is read. Your
  question is sent unchanged, and the model provider is not sandboxed.
- `mantra-program-network`, which lets a model propose small networks one trial at a time, is
  research code.
- `mantra-mcp` has no tool for design, QSP, FREM, covariate search or tuning, and no HTTP transport.
- Windows is not supported.

## Checking for a newer release

```sh
bun packages/mcp/src/main.ts update-check
bun packages/orchestrator/bin/mantra-agent.ts update-check --json
```

Either prints the installed version, the version of the latest release of this repository and a
link, as text or with `--json` as one JSON document. Nothing else asks. When there is no answer
(offline, no release, a rate limit) the command says why and exits 0. `MANTRA_AGENTS_UPDATE_URL`
replaces the address asked.

## Tests

```sh
bun test ./packages ./evals
bunx tsc --noEmit -p tsconfig.json
```

The tests use the recording stub and call no model. `bun evals/real-model.ts` calls one, on demand,
and states the number of calls first.

| When | What runs on GitHub |
| --- | --- |
| Pull request, push to `main` | Typecheck and tests on Linux and macOS, with `mantra` and `mantra-ui` built from a pinned commit. |
| Tag `vX.Y.Z` | The above, a source archive, an install test of it, the release, and a comparison of the published files with the tag. |
| Release workflow run by hand | The same, leaving a draft release named `rehearsal-vX.Y.Z`. |

Nothing is scheduled.

## License

[Apache-2.0](LICENSE).
