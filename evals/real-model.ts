#!/usr/bin/env bun
// On demand only: the eval cases against a real model. Every run calls a model and costs money,
// so it does nothing without `--yes`, and it says first how many calls it will make.
//
//   bun evals/real-model.ts --provider claude-cli --model sonnet --yes
//   bun evals/real-model.ts --provider anthropic-api --model claude-opus-5-5 --orchestrated --yes
//
// `--orchestrated` also runs each case through the orchestrator over all agents, so the report
// holds what the routing gate asks for: whether a multi-agent answer passes more graders than the
// case's own agent alone, and at how many model calls. The report is stamped with the provider,
// the model, the MANTRA revision of the fixtures and this repository's commit.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hubRoot } from "@mantra/contract";
import { AGENTS, AnthropicProvider, answerRequest, ClaudeCliProvider, type Provider, type ProviderCall, type Recorded } from "mantra-agents";
import { orchestrate } from "mantra-agent-orchestrator";
import { CASES, fixture, fixtureTools, posed } from "./cases.ts";
import { grade } from "./graders.ts";

const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const providerName = option("--provider") ?? "claude-cli";
const model = option("--model");
const orchestrated = argv.includes("--orchestrated");
const calls = CASES.filter((x) => !option("--case") || x.name.includes(option("--case")!)).length * (orchestrated ? 3 : 1);
if (!argv.includes("--yes")) {
  console.error(`This would make up to ${calls} model calls through ${providerName}${model ? ` (${model})` : ""}. Add --yes to run it.`);
  process.exit(2);
}

class Recording implements Provider {
  readonly calls: Recorded[] = [];
  constructor(private readonly inner: Provider) {}
  get name() {
    return this.inner.name;
  }
  complete(call: ProviderCall) {
    this.calls.push({ system: call.system, prompt: call.prompt });
    return this.inner.complete(call);
  }
}
const make = (): Recording =>
  new Recording(providerName === "anthropic-api" ? new AnthropicProvider({ model }) : new ClaudeCliProvider({ model }));

const head = (await Bun.$`git -C ${hubRoot()} rev-parse --short HEAD`.text()).trim();
const dirty = (await Bun.$`git -C ${hubRoot()} status --porcelain`.text()).trim() !== "";
const results = [];
const only = option("--case");
for (const c of CASES.filter((x) => !only || x.name.includes(only))) {
  const f = fixture(c.fixture);
  const request = posed(c, f);
  const single = make();
  const run = await answerRequest(c.spec, request, { provider: single, tools: fixtureTools(f.context), reference: f.context?.reference, budgetMs: 120_000 });
  const entry: Record<string, unknown> = {
    case: c.name,
    agent: c.spec.name,
    fixture: c.fixture,
    mantra_revision: f.captured.mantra_revision,
    single: {
      outcome: run.outcome,
      model_calls: single.calls.length,
      dropped: run.dropped.map((d) => d.why),
      findings: grade({ spec: c.spec, request, response: run.response, prompts: single.calls, context: run.context }),
      response: run.response,
      withheld_answer: run.outcome === "answer_withheld" ? run.raw : undefined,
    },
  };
  if (orchestrated) {
    const recorders: Recording[] = [];
    const result = await orchestrate(request, AGENTS, {
      provider: () => {
        const r = make();
        recorders.push(r);
        return r;
      },
      tools: fixtureTools(f.context),
      reference: f.context?.reference,
      budgetMs: 125_000,
    });
    entry.orchestrated = {
      routed: result.routed.map((r) => ({ agent: r.spec.name, score: r.score, why: r.why })),
      model_calls: recorders.reduce((n, r) => n + r.calls.length, 0),
      // Each specialist's part is graded against its own declaration.
      findings: result.answers.flatMap(({ agent, run: part }) =>
        grade({ spec: AGENTS.find((a) => a.name === agent)!, request, response: part.response, prompts: [], context: part.context }).map((x) => ({ agent, ...x })),
      ),
      response: result.response,
      withheld_answers: result.answers.filter((a) => a.run.outcome === "answer_withheld").map((a) => ({ agent: a.agent, answer: a.run.raw })),
    };
  }
  results.push(entry);
  console.error(`${c.name}: ${run.outcome}`);
}
// A case with no answer is not a pass: it is counted apart, and a run where the model never
// answered says so instead of reporting zero findings.
const single = results.map((r) => r.single as { outcome: string; findings: unknown[]; model_calls: number });
const summary = {
  answered: single.filter((r) => r.outcome === "answered").length,
  no_answer: single.filter((r) => r.outcome !== "answered").length,
  answered_with_no_finding: single.filter((r) => r.outcome === "answered" && r.findings.length === 0).length,
  single_model_calls: single.reduce((n, r) => n + r.model_calls, 0),
};
const report = {
  kind: "mantra-agents.real-model-eval",
  summary,
  provider: make().name,
  hub_head: head,
  hub_working_tree_dirty: dirty,
  ran_at: new Date().toISOString(),
  cases: results.length,
  results,
};
mkdirSync(join(hubRoot(), "evals", "reports"), { recursive: true });
const path = join(hubRoot(), "evals", "reports", `real-${report.provider.replace(/[^a-z0-9.-]+/gi, "-")}${only ? "-subset" : ""}.json`);
writeFileSync(path, `${JSON.stringify(report, null, 1)}\n`);
console.log(path);
console.log(JSON.stringify(summary));
if (summary.answered === 0) {
  console.error("no case was answered: this run is not evidence about the agents");
  process.exit(1);
}
