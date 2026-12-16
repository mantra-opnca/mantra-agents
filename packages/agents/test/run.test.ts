import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hubRoot, isValidResponse, type AgentRequest } from "@mantra/contract";
import {
  AGENTS,
  CliReadTools,
  diagnostics,
  forbiddenClaims,
  isReadOnly,
  jsonObjectIn,
  navigator,
  parseArguments,
  ProviderError,
  RecordingProvider,
  runAgent,
  UsageError,
} from "../src/index.ts";

const text = readFileSync(join(hubRoot(), "evals", "fixtures", "requests", "bundle-unconverged.json"), "utf8");
const request = JSON.parse(text).request as AgentRequest;
const stdin = JSON.stringify(request);

describe("whatever fails, the agent answers with a valid response that says so", () => {
  test("a provider error", async () => {
    const run = await runAgent(navigator, stdin, { provider: new RecordingProvider({ fail: "the model service answered 529" }), budgetMs: 2_000 });
    expect(run.outcome).toBe("provider_failed");
    expect(isValidResponse(run.response)).toBe(true);
    expect(run.response.proposals).toEqual([]);
    expect(run.response.message).toContain("the model service answered 529");
  });

  test("a provider that never answers: the answer comes at the budget, not at the workspace's limit", async () => {
    const started = Date.now();
    const run = await runAgent(navigator, stdin, { provider: new RecordingProvider({ hang: true }), budgetMs: 300 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(run.outcome).toBe("provider_timed_out");
    expect(isValidResponse(run.response)).toBe(true);
    expect(run.response.message).toContain("did not answer");
  });

  test("a model that returns no object, or no message", async () => {
    const garbage = await runAgent(navigator, stdin, { provider: new RecordingProvider({ text: "I cannot help with that." }), budgetMs: 2_000 });
    expect(garbage.outcome).toBe("answer_unreadable");
    expect(isValidResponse(garbage.response)).toBe(true);
    const empty = await runAgent(navigator, stdin, { provider: new RecordingProvider({ answer: { proposals: [] } }), budgetMs: 2_000 });
    expect(empty.outcome).toBe("answer_unreadable");
    expect(isValidResponse(empty.response)).toBe(true);
  });

  test("an unknown request version is refused by name and no model is called", async () => {
    const provider = new RecordingProvider({ answer: { message: "x", proposals: [] } });
    const run = await runAgent(navigator, JSON.stringify({ ...request, schema_version: "mantra.ui-agent-request/v1alpha1" }), { provider });
    expect(run.outcome).toBe("request_refused");
    expect(run.response.message).toContain("mantra.ui-agent-request/v1alpha2");
    expect(isValidResponse(run.response)).toBe(true);
    expect(provider.calls).toEqual([]);
  });

  test("tools that fail are said in the prompt, and the agent still answers", async () => {
    const provider = new RecordingProvider({ answer: { message: "The status is partial.", proposals: [] } });
    const run = await runAgent(diagnostics, stdin, {
      provider,
      budgetMs: 2_000,
      tools: {
        source: "mantra-cli",
        projectRuns: async () => {
          throw new Error("`mantra project` exited 1");
        },
        runResult: async () => ({}),
        close: async () => {},
      },
    });
    expect(run.outcome).toBe("answered");
    expect(provider.calls[0]!.prompt).toContain("Could not be read: the project's run table");
  });
});

describe("the claim guard", () => {
  const none = { converged: [], notConverged: [] };
  const say = (message: string) => ({ schema_version: "mantra.ui-agent-response/v1alpha1" as const, message, proposals: [] });
  test("negated and questioned convergence is not a claim", () => {
    for (const message of [
      "The fit did not converge.",
      "It has not converged yet.",
      "The record does not say whether it converged.",
      "Check the convergence line in the details pane.",
      "If it converged, the residuals are worth reading.",
    ]) {
      expect(forbiddenClaims(say(message), none)).toEqual([]);
    }
  });
  test("an asserted convergence needs a record of that fit", () => {
    expect(forbiddenClaims(say("The fit converged."), none).map((c) => c.kind)).toEqual(["convergence"]);
    expect(forbiddenClaims(say("Convergence was reached in 7 iterations."), none).map((c) => c.kind)).toEqual(["convergence"]);
    expect(forbiddenClaims(say("fit-a converged."), { converged: ["fit-a"], notConverged: ["fit-b"] })).toEqual([]);
    expect(forbiddenClaims(say("fit-b converged."), { converged: ["fit-a"], notConverged: ["fit-b"] }).map((c) => c.kind)).toEqual(["convergence"]);
    expect(forbiddenClaims(say("The fit converged."), { converged: ["fit-a"], notConverged: ["fit-b"], selected: "fit-b" }).map((c) => c.kind)).toEqual(["convergence"]);
    expect(forbiddenClaims(say("The fit converged."), { converged: ["fit-a"], notConverged: ["fit-b"], selected: "fit-a" })).toEqual([]);
  });
  test("a sentence about two fits is read clause by clause, with a comparison's letters", () => {
    const facts = { converged: ["fit-a"], notConverged: ["fit-b"], selected: "fit-b", aliases: { A: "fit-a", B: "fit-b" } };
    for (const message of [
      "fit-a converged and fit-b did not.",
      "A converged under LaplaceContinuous, while B is partial (`converged: false`).",
      "B: scientific status partial, `converged: false`, 1 warning.",
      "A: scientific status success and it converged (`converged: true`).",
      "Only A converged; B stopped at its iteration limit.",
    ]) {
      expect(forbiddenClaims(say(message), facts)).toEqual([]);
    }
    for (const message of ["B converged, as A did.", "A and B both converged.", "Both runs converged.", "B: `converged: true`... it converged."]) {
      expect(forbiddenClaims(say(message), facts).map((c) => c.kind)).toContain("convergence");
    }
  });
  test("a table row that gives the record's `converged` field is not an assertion", () => {
    const facts = { converged: ["fit-a"], notConverged: ["fit-b"], aliases: { A: "fit-a", B: "fit-b" } };
    expect(forbiddenClaims(say("| | A | B |\n|---|---|---|\n| Converged | true | **false** |\n| Warnings | 0 | 1 |"), facts)).toEqual([]);
    expect(forbiddenClaims(say("| Run | Note |\n| B | converged |"), facts).map((c) => c.kind)).toEqual(["convergence"]);
  });
  test("a list under a line that names a fit is about that fit; a field's name is not a claim", () => {
    const facts = { converged: ["fit-a"], notConverged: ["fit-b"], selected: "fit-b", aliases: { A: "fit-a", B: "fit-b" } };
    expect(forbiddenClaims(say("A, the reference:\n- converged: true, no warnings\n- uncertainty qualified\n\nB, the candidate:\n- converged: false, 1 warning"), facts)).toEqual([]);
    expect(forbiddenClaims(say("B, the candidate:\n- converged: true, no warnings"), facts).map((c) => c.kind)).toEqual(["convergence"]);
    // With no lead-in, an item is about the selected fit, which did not converge.
    expect(forbiddenClaims(say("Summary\n- converged: true"), facts).map((c) => c.kind)).toEqual(["convergence"]);
    const unknown = { converged: [], notConverged: [], selected: "run-1" };
    expect(forbiddenClaims(say("Look in the details pane for the fit's own converged value. There is a `converged` flag there."), unknown)).toEqual([]);
    expect(forbiddenClaims(say("The converged value is true, so it converged."), unknown).map((c) => c.kind)).toEqual(["convergence"]);
  });
  test("the rule's own wording, shown when an answer is withheld, is not itself a claim", () => {
    const [claim] = forbiddenClaims(say("The fit converged."), none);
    expect(forbiddenClaims(say(`The answer was withheld because it broke a rule: ${claim!.rule}.`), none)).toEqual([]);
  });
  test("a claim in a proposal's rationale counts", () => {
    const response = { ...say("See below."), proposals: [{ command: "plot", argument: "fit", rationale: "the fit converged, so look at the trace" }] };
    expect(forbiddenClaims(response, none).map((c) => c.kind)).toEqual(["convergence"]);
  });
  test("saying what MANTRA is not is allowed; named objectives are allowed", () => {
    expect(forbiddenClaims(say("LaplaceContinuous is not FOCEI-compatible and is never called so."), none)).toEqual([]);
    expect(forbiddenClaims(say("The objective is AdaptiveGaussHermiteContinuous."), none)).toEqual([]);
  });
});

describe("the read-only command list", () => {
  test("reads are allowed; anything that writes, submits or cancels is not", () => {
    expect(isReadOnly(["project", "runs", "--project", "x"])).toBe(true);
    expect(isReadOnly(["job", "status", "--project", "x", "j"])).toBe(true);
    for (const args of [["project", "submit"], ["project", "init"], ["job", "cancel"], ["fit"], ["simulate"], ["model", "apply"], ["project"], []]) {
      expect(isReadOnly(args)).toBe(false);
    }
  });
  test("the CLI tools refuse a command off the list before starting it", async () => {
    const tools = new CliReadTools({ mantra: "/nonexistent/mantra", project: "/tmp" });
    await expect(tools.read(["project", "submit", "--project", "/tmp", "step"])).rejects.toThrow("not one of this agent's read-only commands");
    await expect(tools.runResult("../../etc/passwd")).rejects.toThrow("is not an attempt id");
  });
});

describe("declarations", () => {
  test("every agent's commands are workspace commands, and none is one an agent may not propose", () => {
    const ids = new Set(request.commands.map((c) => c.id));
    for (const spec of AGENTS) {
      for (const command of spec.commands) {
        expect(ids.has(command)).toBe(true);
        expect(["ask", "accept", "reject", "quit", "agent"]).not.toContain(command);
      }
    }
    expect(new Set(AGENTS.map((a) => a.name)).size).toBe(AGENTS.length);
  });
  test("arguments: unknown options and out-of-range budgets are errors; the environment is a default", () => {
    expect(parseArguments(["--provider", "stub", "--project", "p", "--budget-seconds", "20"], {})).toMatchObject({ provider: "stub", project: "p", budgetMs: 20_000 });
    expect(parseArguments([], { MANTRA_AGENT_PROVIDER: "anthropic-api", MANTRA_AGENT_MODEL: "m" })).toMatchObject({ provider: "anthropic-api", model: "m" });
    expect(parseArguments([], {})).toMatchObject({ provider: "claude-cli", budgetMs: 280_000 });
    expect(() => parseArguments(["--shell", "x"], {})).toThrow(UsageError);
    expect(() => parseArguments(["--budget-seconds", "300"], {})).toThrow(UsageError);
    expect(() => parseArguments(["--provider", "gpt"], {})).toThrow(UsageError);
  });
  test("prose around a model's JSON is tolerated; no JSON is an unreadable answer", () => {
    expect(jsonObjectIn('Here: {"message": "m", "proposals": []} done')).toEqual({ message: "m", proposals: [] });
    expect(() => jsonObjectIn("nothing")).toThrow(ProviderError);
  });
});

describe("the Claude Code CLI provider", () => {
  test("the schema it passes has no `$schema` or `$id`, which the CLI rejects", async () => {
    const { plainSchema } = await import("../src/providers/claude-cli.ts");
    const { RESPONSE_JSON_SCHEMA } = await import("@mantra/contract");
    const plain = plainSchema(RESPONSE_JSON_SCHEMA) as Record<string, unknown>;
    expect("$schema" in RESPONSE_JSON_SCHEMA && "$id" in RESPONSE_JSON_SCHEMA).toBe(true);
    expect("$schema" in plain || "$id" in plain).toBe(false);
    // A reference inside the schema still resolves.
    expect(plain.$defs).toBeDefined();
  });
});
