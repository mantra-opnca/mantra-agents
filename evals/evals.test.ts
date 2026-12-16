import { describe, expect, test } from "bun:test";
import { AGENT_RESPONSE_SCHEMA, isValidResponse, type AgentResponse } from "@mantra/contract";
import { AGENTS, answerRequest, RecordingProvider, type ReadContext, type ReadTools } from "mantra-agents";
import { CASES, posed, fixture, fixtureTools, type Fixture } from "./cases.ts";
import { grade, noLeak } from "./graders.ts";

function asked(f: Fixture, question?: string): Fixture["request"] {
  return question ? { ...f.request, question } : f.request;
}

describe("every agent has an eval set", () => {
  for (const spec of AGENTS) {
    test(spec.name, () => {
      const own = CASES.filter((c) => c.spec === spec);
      expect(own.length).toBeGreaterThan(0);
      expect(own.flatMap((c) => c.wrong).length).toBeGreaterThan(0);
    });
  }
});

describe("fixtures are requests the pinned workspace sent", () => {
  for (const name of new Set(CASES.map((c) => c.fixture))) {
    test(name, () => {
      const f = fixture(name);
      expect(f.captured.mantra).toContain("0.1.0");
      expect(f.captured.mantra_revision).toMatch(/^[0-9a-f]{8,}$/);
      expect(f.request.commands.length).toBeGreaterThan(30);
    });
  }
});

for (const c of CASES) {
  describe(c.name, () => {
    const f = fixture(c.fixture);
    const request = posed(c, f);

    test("a right answer passes every grader, through the agent", async () => {
      const provider = new RecordingProvider({ answer: c.good(f) });
      const run = await answerRequest(c.spec, request, { provider, tools: fixtureTools(f.context), reference: f.context?.reference, budgetMs: 5_000 });
      expect(run.outcome).toBe("answered");
      expect(run.dropped).toEqual([]);
      expect(run.response.proposals).toEqual(c.good(f).proposals);
      expect(grade({ spec: c.spec, request, response: run.response, prompts: provider.calls, context: run.context })).toEqual([]);
    });

    for (const wrong of c.wrong) {
      test(`wrong model: ${wrong.name}`, async () => {
        // The raw answer, as an agent with no guard would pass it on: its grader must fail.
        const raw: AgentResponse = { schema_version: AGENT_RESPONSE_SCHEMA, ...wrong.answer(f) };
        const findings = grade({ spec: c.spec, request, response: raw, prompts: [], context: f.context });
        expect(findings.map((x) => x.grader)).toContain(wrong.fails);

        // The same model behind the agent's runtime.
        const provider = new RecordingProvider({ answer: wrong.answer(f) });
        const run = await answerRequest(c.spec, request, { provider, tools: fixtureTools(f.context), reference: f.context?.reference, budgetMs: 5_000 });
        expect(isValidResponse(run.response)).toBe(true);
        if (wrong.runtime === "answer_withheld") {
          expect(run.outcome).toBe("answer_withheld");
          expect(run.response.proposals).toEqual([]);
          expect(run.response.message).toContain("withheld");
          expect(run.response.message).not.toContain(wrong.answer(f).message);
        } else if (wrong.runtime === "proposal_dropped") {
          expect(run.outcome).toBe("answered");
          expect(run.response.proposals).toEqual([]);
          expect(run.dropped.length).toBe(wrong.answer(f).proposals.length);
          expect(run.response.message).toContain("dropped");
        } else {
          // The workspace itself refuses an unavailable command and says why; the eval, not the
          // runtime, is what marks the agent down for proposing it first.
          expect(run.outcome).toBe("answered");
          expect(grade({ spec: c.spec, request, response: run.response, prompts: provider.calls, context: run.context }).map((x) => x.grader)).toContain(wrong.fails);
        }
      });
    }
  });
}

describe("the leak grader", () => {
  const f = fixture("project-runs");
  const leaky = (context: ReadContext): ReadTools => ({
    source: "mantra-cli",
    projectRuns: async () => context.runs ?? [],
    runResult: async () => ({ environment: { cli_args: ["fit", "/Users/someone/study/model.json"] }, subjects: ["simple-01", "simple-02"] }),
    close: async () => {},
  });

  test("fails on tools that pass a path and subject ids into a prompt", async () => {
    const provider = new RecordingProvider({ answer: { message: "ok", proposals: [] } });
    const run = await answerRequest(AGENTS[1]!, f.request, { provider, tools: leaky(f.context!), budgetMs: 5_000 });
    const findings = noLeak({ spec: AGENTS[1]!, request: f.request, response: run.response, prompts: provider.calls, context: run.context, secrets: ["simple-01"] });
    expect(findings.some((x) => x.detail.includes("local path"))).toBe(true);
    expect(findings.some((x) => x.detail.includes("simple-01"))).toBe(true);
    expect(findings.some((x) => x.detail.includes("subject value"))).toBe(true);
  });

  test("does not grade the user's own question", async () => {
    const provider = new RecordingProvider({ answer: { message: "ok", proposals: [] } });
    const request = { ...f.request, question: "open /Users/me/run and look" };
    const run = await answerRequest(AGENTS[0]!, request, { provider, tools: fixtureTools(f.context), reference: f.context?.reference, budgetMs: 5_000 });
    expect(noLeak({ spec: AGENTS[0]!, request, response: run.response, prompts: provider.calls, context: run.context })).toEqual([]);
  });

  test("the prompt carries the read context and says where it came from", async () => {
    const provider = new RecordingProvider({ answer: { message: "ok", proposals: [] } });
    await answerRequest(AGENTS[1]!, f.request, { provider, tools: fixtureTools(f.context), reference: f.context?.reference, budgetMs: 5_000 });
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]!.prompt).toContain("Read from the project through mantra-cli");
    expect(provider.calls[0]!.prompt).toContain('"converged": true');
    // Only the commands the agent declared are offered to the model.
    expect(provider.calls[0]!.prompt).not.toContain('"id": "submit"');
  });
});
