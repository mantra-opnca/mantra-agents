# The agents

An agent is an executable `mantra ui --agent` starts once per question. It reads one
`mantra.ui-agent-request/v1alpha2` on stdin and writes one `mantra.ui-agent-response/v1alpha1` on
stdout. The contract is MANTRA's (`docs/tui.md`, "An optional agent"); nothing here extends it.

## What every agent holds to

- **It cannot act.** It proposes palette commands; the workspace runs one only when the user
  accepts it. The model behind an agent is given no tool.
- **It computes nothing.** Every status, name and number in an answer is read from the request or
  from a declared read of MANTRA's own reports.
- **It always answers.** An unknown request version, a provider that fails, a model that never
  answers or returns no object: each gives a valid response whose message says what happened, with
  no proposals. The exit status is 0 whenever a response was written.
- **Its commands are declared and enforced in code.** Each agent lists the workspace commands it
  may propose (`packages/agents/src/agents/index.ts`). A proposal outside the list, one that is not
  a workspace command, and `ask`, `accept`, `reject` or `quit` are dropped before the answer
  leaves, and the message says how many and why.
- **Forbidden claims are withheld.** An answer that calls a fit NONMEM- or FOCEI-compatible, says
  "the FIM" with no definition, names an objective MANTRA does not have, or calls a fit converged
  where no record the agent read says so of that fit, is replaced by a response that names the
  rule (`packages/agents/src/guard.ts`). A bundle or job status of `completed` is not a record of
  convergence: the request's screen record carries no convergence field, so an agent with no
  project to read can never assert one.

## The agents

| Agent | For | May propose |
| --- | --- | --- |
| `navigator` | finding and showing what is open | `open refresh select runs events plot plotset figure details monitor subject replicate residual curves log labels window result jobs search help`, and `model` for its viewing leaves only |
| `diagnostics` | a run's standing and the diagnostics that test it | `select details plot residual curves log labels window subject replicate monitor result diagnostics request set unset` |
| `request` | preparing an analysis request and following its job | `select fit simulate diagnostics evaluate-population request set unset submit monitor result jobs cancel sync retrieve` |
| `author` | editing the selected model as a draft, by typed operations | `select model details` (never `model patch`) |
| `binding` | binding a source table and reading records by state | `open select bind events subject window details`, and `plot observations|timeline` |
| `comparison` | comparing project runs; recording the user's decision | `runs search select mark compare decide figure plotset export details report`, and `project ls|show|runs` |

Each is `packages/agents/bin/mantra-agent-NAME.ts`. Each has cases in `evals/cases.ts` declared
against the same spec.

## Options

```text
--provider claude-cli|anthropic-api|stub   default claude-cli        (MANTRA_AGENT_PROVIDER)
--model NAME                               provider's model           (MANTRA_AGENT_MODEL)
--project DIR                              a project this agent may read (MANTRA_AGENT_PROJECT)
--mantra PATH                              the mantra executable for reads (MANTRA_CLI, else PATH)
--tools mcp|cli                            how reads are made; default mantra-mcp, CLI where it does not start
--budget-seconds N                         default 280; the workspace stops an agent at 300
```

An unknown option is an error, said in the response.

## What an agent reads

The request holds no path, subject id or typed text, so an agent can read only what the user names
on the agent's own command line. With `--project DIR` it reads, before asking the model and by a
rule in code (`packages/agents/src/context.ts`): the project's run table, and the result of up to
four project attempts on the screen, the selected one first. The model never asks for a read and
never chooses a command or a path.

Reads go through `mantra-mcp`'s read tools over stdio (`mantra_project_runs`,
`mantra_run_result`), or, where the adapter does not start, through a fixed list of read-only
`mantra` commands (`inspect-model`, `verify-bundle`, `job status`, `project ls|show|runs`,
`model show`). Anything else is refused before it starts. Nothing an agent does writes, submits or
cancels.

## Providers and what they are sent

| Provider | What it is | Default model |
| --- | --- | --- |
| `claude-cli` | the Claude Code CLI in print mode: `claude -p --tools "" --no-session-persistence`, as MANTRA's `claude-sonnet` wrapper did | `sonnet` |
| `anthropic-api` | (checked with one real call on `claude-sonnet-5-5`, 2026-12-16) one Messages call with a structured output through the Anthropic SDK; credentials are the SDK's own (`ant auth login`, or `ANTHROPIC_API_KEY`); a policy decline is retried on the API's default fallback model | `claude-opus-5-5` |
| `stub` | no model: answers from `MANTRA_AGENT_STUB` and appends each prompt to `MANTRA_AGENT_RECORD` | |

A provider is sent, and only sent: the agent's standing instructions; the request's rules; the
commands the agent may propose with their availability; the screen record as the workspace
redacted it; what was read from the project, with this machine's paths, host and user names and
every subject-level value withheld; and the user's question as typed. The question is the user's
own text and is sent unchanged. Nothing else on the machine is read or sent. The offline tests
record every prompt and fail on a path, a known directory or a subject value in one
(`evals/graders.ts`, `noLeak`).

## The orchestrator

`mantra-agent --agents a,b,c` is one agent to the workspace. It routes by rules over the question
and the screen (each spec's `route`), asks at most two specialists at once under one deadline, and
merges: each message and each proposal's rationale is tagged `[agent]`, the same command proposed
twice appears once, and two agents proposing different `fit`, `simulate`, `decide`, `submit` or
`bind` commands is said so the user picks one. A specialist that fails or never answers gives its
own failure answer, so the merged answer is on time and names it. With no rule matching, the first
listed agent is asked.

Routing by rules is the default. Routing by a model, or asking more specialists per question, is
adopted only if evals show a multi-agent answer passing more graders than the best single agent at
a stated cost in model calls.

**After the move to the `v1alpha2` request** (`evals/reports/real-claude-cli-sonnet.json`, hub
commit `15c469e`, ten cases, single agent, ten calls): 8 answered with no grader finding. The other
two were true answers the claim guard withheld (a field named as "the fit's own converged value";
a list of `converged: true` under a line naming run A). Both phrasings are now read correctly and
tested, and the two recorded answers pass the guard offline; they were not asked again. The
`author` case, which on the first run proposed a `model explain` topic MANTRA rejects, now
proposes `model set-parameter CL --value 5` then `model check` from the syntax reference.

**Gate, as run on 2026-12-15** (`evals/reports/real-claude-cli-sonnet.json`, Sonnet through the
Claude Code CLI, nine cases, hub commit `768ad4b`): not met. The case's own agent answered 8 of 9
with no grader finding in 9 model calls; the ninth was a true answer the claim guard withheld,
since fixed and answered clean on a rerun of the comparison cases
(`real-claude-cli-sonnet-subset.json`, commit `95e7bd3`). The orchestrator over all six agents
used 14 calls and passed no grader the single agent failed; in five cases it asked a second
specialist that added nothing the graders could credit, and in two a second specialist's answer
was withheld. So rule-based routing stays, and the evidence gives no reason to ask more than the
best-matching specialist. The graders test rules, not how useful an answer is, so this is evidence
about cost and rule-keeping, not a ranking of answer quality.

## What an agent is given

- **The request** (`v1alpha2`): the redacted screen, the commands, `reported` (each opened
  artifact's own fit record: its objective, its `converged` flag, failed subjects, the
  conditional-Hessian audit, its uncertainty's qualification) and `history` (this session's earlier
  exchanges and what became of each proposal). Convergence is read from `reported` first, so an
  agent can say whether a bundle's fit converged with no project named. A `v1alpha1` request is
  refused by name.
- **Project reads**, only with `--project DIR`: the run table and up to four on-screen attempts.
- **A syntax reference**, for `author` only: the operations of `mantra model` with their usage and
  options, read from the executable's `--help`. It holds nothing of the user's.

The model is asked for an answer in a stricter form than the published response (every field
required, no reference to resolve); a test holds that form inside MANTRA's schema.

## Evals

- `evals/fixtures/requests/`: requests the pinned `mantra-ui` sent, captured headless
  (`bun evals/capture.ts`) and stamped with the MANTRA revision; project fixtures also hold the
  redacted reads.
- `evals/graders.ts`: a valid response; proposals inside the declared set; no unavailable command
  proposed first; no forbidden claim; no local path or subject value in a prompt.
- `evals/evals.test.ts`: for each case an exemplar answer passes every grader, and each wrong
  model fails the grader that targets it: `completed` reported as converged, an unconverged run
  called converged because another converged, `decide` proposed while unavailable, a command
  outside the declared set, a leaked path.
- `evals/headless.test.ts`: each executable behind the real `mantra-ui`, off-screen. A script waits
  for the agent (`wait-agent`), accepts a proposal as a user would, and asks again: an accepted
  plot runs, an accepted `model` edit compiles in the draft, a refused edit is shown as refused, and
  the next request's `history` says which.
- `evals/real-model.ts`: the same cases against a real model, on demand, with the call count said
  first. Reports are under `evals/reports/`, stamped with the provider, model and commit. A run in
  which no case is answered exits 1: it is not evidence about the agents.

## Known limits

- An agent cannot see a model's contents: the screen record holds no listing, and the agent is
  given no path. The `author` agent proposes `model listing` and asks, rather than guess an id.
- The `author` agent checks an edit's operation name against `mantra model`'s own list and
  `model explain`'s topics. It does not check the operation's arguments; MANTRA does, when the
  proposal is accepted, and a refused edit is shown as refused with nothing written.
- With no `mantra` executable to read (`--mantra`, `MANTRA_CLI`, `PATH`), the `author` agent has
  no syntax reference, says so in its prompt, and its operation names go unchecked.
- The claim guard reads sentences with patterns. It is strict on purpose: it withholds some true
  answers, and it is not a proof that an answer it passes is right. The first real-model run
  showed two phrasings of a true answer withheld (a sentence naming a converged and an unconverged
  run together; a table row labelled `Converged`); both are now read correctly and tested, and
  others will exist.

## Programming a network (research)

`mantra-program-network` (`packages/orchestrator/src/programming.ts`, mantra issue #447) is not a
workspace agent and `mantra ui` never starts it. It is a bounded loop a user runs: a model writes one
small network at a time and is told one number or one refusal code.

```text
mantra-program-network --view FILE --model-package FILE --events FILE --request FILE --work DIR
                       --authorize-trials N --transcript FILE [--provider ... --model NAME --mantra PATH]
```

- **The view is opt-in and closed.** `mantra-agents.network-view/v1alpha1` holds the network's inputs
  and outputs, its call sites, the limits and a context you wrote. An unknown field, a subject, a
  record, an estimate, a digest or a path in it is an error; nothing is dropped in silence. Read it
  before you run: its whole text is sent to the provider.
- **The answer is a network and its reasons.** Free weights, parameter names, other inputs, call
  sites, a base or a scoring rule have no place in it, and an answer that adds one is refused whole.
- **`mantra` keeps the evaluator.** Scores come from `mantra propose-effect replay --visible-only`;
  the model gets the gain or a code, never a diagnostic. The hidden subjects are not read.
- **Trials are authorized by number, with no default,** and every answer spends one, malformed ones
  included. `mantra`'s own budget still holds. Ctrl-C ends the run and keeps its transcript.
- **Nothing is promoted.** The transcript records every answer and its feedback;
  `replayTranscript` runs it again with no model, and `auditTranscript` gives it to a second provider
  to look for unexplained constants.

The package `mantra` writes with `--selected` is an ordinary one: it needs nothing of this hub.
The redaction is what the hub sends. It does not sandbox the provider: `claude-cli` runs with no
tools, as every agent here does.
