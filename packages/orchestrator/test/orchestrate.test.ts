import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hubRoot, isValidResponse, type AgentRequest } from "@mantra/contract";
import { AGENTS, agentNamed, RecordingProvider, type AgentRun, type Scripted } from "mantra-agents";
import { merge, orchestrate, route } from "../src/index.ts";

const load = (name: string) => JSON.parse(readFileSync(join(hubRoot(), "evals", "fixtures", "requests", `${name}.json`), "utf8")).request as AgentRequest;
const ask = (name: string, question: string): AgentRequest => ({ ...load(name), question });
const names = (request: AgentRequest, specs = AGENTS) => route(request, specs).map((r) => r.spec.name);

describe("rule-based routing", () => {
  test("a question goes to the specialists whose words it uses", () => {
    expect(names(ask("bundle-converged", "did this fit converge?"))[0]).toBe("diagnostics");
    expect(names(ask("model-events", "submit a fit with 5 iterations"))[0]).toBe("request");
    expect(names(ask("model-draft", "add a covariate effect of weight on CL"))[0]).toBe("author");
    expect(names(ask("model-events", "bind my csv with the BLQ column"))[0]).toBe("binding");
    expect(names(ask("project-comparison", "which run is better?"))[0]).toBe("comparison");
    expect(names(ask("bundle-converged", "show the timeline plot"))[0]).toBe("navigator");
  });
  test("at most two are asked, and only from the listed agents", () => {
    const request = ask("project-comparison", "compare the fits, check the residuals, and submit a refit of the model");
    expect(route(request, AGENTS).length).toBe(2);
    const listed = [agentNamed("navigator")!, agentNamed("diagnostics")!];
    for (const r of route(request, listed)) expect(listed).toContain(r.spec);
  });
  test("with no rule matching, the first listed agent is asked and the route says why", () => {
    const routed = route(ask("bundle-converged", "hmm"), [agentNamed("binding")!, agentNamed("author")!]);
    expect(routed.map((r) => r.spec.name)).toEqual(["binding"]);
    expect(routed[0]!.why[0]).toContain("no rule matched");
  });
  test("routing reads the question and screen only: it is the same every time", () => {
    const request = ask("project-runs", "is the selected run converged, and which is best?");
    expect(names(request)).toEqual(names(request));
  });
});

const run = (message: string, proposals: [string, string][] = []): AgentRun => ({
  response: { schema_version: "mantra.ui-agent-response/v1alpha1", message, proposals: proposals.map(([command, argument]) => ({ command, argument, rationale: "why" })) },
  outcome: "answered",
  dropped: [],
});

describe("merging", () => {
  test("every sentence and proposal is tagged with the agent that gave it, in routing order", () => {
    const merged = merge([
      { agent: "diagnostics", run: run("Partial.", [["details", ""]]) },
      { agent: "request", run: run("Refit.", [["fit", "--max-iterations 50"], ["submit", ""]]) },
    ]);
    expect(isValidResponse(merged)).toBe(true);
    expect(merged.message).toBe("[diagnostics] Partial.\n\n[request] Refit.");
    expect(merged.proposals.map((p) => `${p.command} ${p.rationale}`)).toEqual(["details [diagnostics] why", "fit [request] why", "submit [request] why"]);
  });
  test("the same command from two agents is proposed once", () => {
    const merged = merge([
      { agent: "navigator", run: run("a", [["plot", "residuals"]]) },
      { agent: "diagnostics", run: run("b", [["plot", " residuals "], ["residual", "npde"]]) },
    ]);
    expect(merged.proposals.map((p) => p.command)).toEqual(["plot", "residual"]);
    expect(merged.proposals[0]!.rationale).toStartWith("[navigator]");
  });
  test("two agents proposing different fits is said, and both stay for the user to choose", () => {
    const merged = merge([
      { agent: "request", run: run("a", [["fit", "--max-iterations 5"]]) },
      { agent: "diagnostics", run: run("b", [["fit", "--optimizer lbfgs"]]) },
    ]);
    expect(merged.proposals).toHaveLength(2);
    expect(merged.message).toContain("request and diagnostics propose different `fit` commands; accept one");
  });
  test("one agent's answer is given as it is, with its proposals tagged", () => {
    const merged = merge([{ agent: "navigator", run: run("Here.", [["plot", "timeline"]]) }]);
    expect(merged.message).toBe("Here.");
    expect(merged.proposals[0]!.rationale).toBe("[navigator] why");
  });
});

describe("orchestrating", () => {
  const request = ask("project-runs", "is this run converged, and should I refit it with more iterations?");
  const scripted = (script: Record<string, Scripted>) => {
    const providers = new Map<string, RecordingProvider>();
    return {
      providers,
      provider: (agent: string) => {
        const p = new RecordingProvider(script[agent] ?? { fail: `no script for ${agent}` });
        providers.set(agent, p);
        return p;
      },
    };
  };

  test("the routed specialists are asked at once and their answers merged", async () => {
    const s = scripted({
      diagnostics: { answer: { message: "The record says its status is completed.", proposals: [{ command: "details", argument: "", rationale: "read it" }] } },
      request: { answer: { message: "A longer fit.", proposals: [{ command: "fit", argument: "--max-iterations 200", rationale: "more budget" }] } },
    });
    const result = await orchestrate(request, AGENTS, { provider: s.provider, budgetMs: 10_000 });
    expect(result.routed.map((r) => r.spec.name).sort()).toEqual(["diagnostics", "request"]);
    expect(isValidResponse(result.response)).toBe(true);
    expect(result.response.proposals.map((p) => p.command).sort()).toEqual(["details", "fit"]);
    expect([...s.providers.keys()].sort()).toEqual(["diagnostics", "request"]);
  });

  test("a hung specialist does not hold the answer: it comes inside the budget and names it", async () => {
    const s = scripted({
      diagnostics: { hang: true },
      request: { answer: { message: "A longer fit.", proposals: [{ command: "fit", argument: "--max-iterations 200", rationale: "more budget" }] } },
    });
    const started = Date.now();
    const result = await orchestrate(request, AGENTS, { provider: s.provider, budgetMs: 5_600 });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(isValidResponse(result.response)).toBe(true);
    expect(result.response.message).toContain("The diagnostics agent has no answer");
    expect(result.response.message).toContain("[request] A longer fit.");
    expect(result.response.proposals.map((p) => p.command)).toEqual(["fit"]);
  });

  test("a failing specialist is named; a specialist's withheld answer stays withheld", async () => {
    const s = scripted({
      diagnostics: { answer: { message: "The run completed, so the fit converged.", proposals: [] } },
      request: { fail: "rate limited" },
    });
    const result = await orchestrate({ ...request, screen: { ...request.screen, artifacts: [] } }, AGENTS, { provider: s.provider, budgetMs: 10_000 });
    expect(result.response.message).toContain("[diagnostics] The diagnostics agent's answer was withheld");
    expect(result.response.message).toContain("[request] The request agent has no answer: rate limited");
    expect(result.response.message).not.toContain("so the fit converged");
    expect(result.response.proposals).toEqual([]);
  });

  test("a specialist's proposals stay inside its own declared set after merging", async () => {
    const s = scripted({
      diagnostics: { answer: { message: "Submit it.", proposals: [{ command: "submit", argument: "", rationale: "go" }] } },
      request: { answer: { message: "Edit it.", proposals: [{ command: "model", argument: "save", rationale: "write" }] } },
    });
    const result = await orchestrate(request, AGENTS, { provider: s.provider, budgetMs: 10_000 });
    expect(result.response.proposals).toEqual([]);
    expect(result.response.message).toContain("dropped");
  });
});
