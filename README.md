# mantra-agents

Two optional layers over [MANTRA](https://github.com/jprybylski/mantra)'s own contracts, kept
outside its repository. Neither computes anything: both read MANTRA's reports and act only through
MANTRA's commands.

| Package | What it is | Issue |
| --- | --- | --- |
| `packages/mcp` (`mantra-mcp`) | An MCP server over stdio: MANTRA's project, job and result contracts as tools and resources. MANTRA is the server. | mantra#311 |
| `packages/agents` (`mantra-agents`) | The agents behind `mantra ui --agent`: one executable per specialist. MANTRA is the client. | mantra#335 |
| `packages/orchestrator` (`mantra-agent`) | One executable that routes a question to specialists and merges their answers. | mantra#335 |
| `packages/contract` | What they share: the pinned-`mantra` runner, the version check, redaction, and the `mantra.ui-agent-request/v1alpha2` contract. | |
| `evals` | Captured requests, deterministic graders, end-to-end sessions through `mantra-ui`, on-demand real-model runs. | |

Each package has its own version. See `docs/version-matrix.md` for which work together.

## Setup

```sh
bun install
# a built mantra and mantra-ui, by copy or by environment (docs/pinned-mantra.md)
export MANTRA_CLI=/path/to/mantra MANTRA_UI=/path/to/mantra-ui
bun test                      # offline: no model is called
bunx tsc --noEmit -p tsconfig.json
```

## An agent in the workspace

```sh
mantra-ui --agent "/path/to/packages/agents/bin/mantra-agent-navigator.ts" MODEL EVENTS
mantra-ui --agent "/path/to/packages/orchestrator/bin/mantra-agent.ts --agents navigator,diagnostics,request --project DIR" --project DIR
```

Type `@your question` in the palette. Nothing an agent proposes runs until you accept it.
`docs/agents.md` has the agents, their declared commands, the providers and what each is sent.

## The MCP adapter

```sh
bun packages/mcp/src/main.ts --config config.json
```

`docs/mcp.md` has the configuration, the tools and the security boundary;
`docs/tool-mapping.md` maps every tool to the MANTRA command and schema behind it.
