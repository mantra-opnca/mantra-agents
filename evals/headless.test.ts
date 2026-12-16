// The agents behind the real workspace: the pinned `mantra-ui`, run off-screen, starts each
// executable as a user's `--agent` would and shows what it answered. No model is called: the
// provider is the recording stub, scripted per test.
//
// A script waits for the agent with `wait-agent`, so a proposal is accepted here as a user would
// accept it, and what the workspace then does is read from the frame.

import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubRoot, pinnedMantra, pinnedMantraUi } from "@mantra/contract";
import { CliReadTools, McpReadTools, openReadTools, type Scripted } from "mantra-agents";
import { scenario, type Scenario } from "../packages/mcp/test/scenario.ts";
import { noLeak } from "./graders.ts";

const BIN = join(hubRoot(), "packages", "agents", "bin");
const ORCHESTRATOR = join(hubRoot(), "packages", "orchestrator", "bin", "mantra-agent.ts");
const INPUTS = join(hubRoot(), "fixtures", "mantra", "inputs");
const PAIR = [join(INPUTS, "simple_initial.model.json"), join(INPUTS, "simple_population.events.json")];

interface Session {
  frame: string;
  /** The frame's text with the panes' wrapping undone, for matching a sentence. */
  flat: string;
  prompts: { system: string; prompt: string }[];
}

interface Steps {
  /** Palette commands typed before the question. */
  before?: string[];
  /** Palette commands typed once the agent has answered (`accept 1`, a second `@question`, ...). */
  after?: string[];
}

const typed = (command: string) => ["palette", `type:${command}`, "enter", ...(command.startsWith("@") ? ["wait-agent:60"] : [])];

async function session(agent: string, question: string, opened: string[], script: Scripted | Record<string, Scripted>, frames = 100, steps: Steps = {}): Promise<Session> {
  const dir = mkdtempSync(join(tmpdir(), "mantra-agents-headless-"));
  const stub = join(dir, "stub.json");
  const record = join(dir, "prompts.jsonl");
  writeFileSync(stub, JSON.stringify(script));
  writeFileSync(record, "");
  const child = Bun.spawn(
    [pinnedMantraUi(), "--headless", "160x50", "--agent", agent, "--script", [...(steps.before ?? []), `@${question}`, ...(steps.after ?? [])].flatMap(typed).join(","), "--frames", String(frames), "--dump", ...opened],
    { env: { ...process.env, MANTRA_AGENT_STUB: stub, MANTRA_AGENT_RECORD: record, MANTRA_CLI: pinnedMantra() }, stdout: "pipe", stderr: "pipe" },
  );
  const [frame, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  expect(exit).toBe(0);
  const pane = frame
    .split("\n")
    .map((line) => line.split("││")[1] ?? "")
    .map((cell) => cell.trim())
    .join(" ");
  const prompts = readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { frame, flat: pane.replace(/\s+/g, " "), prompts };
}

let s: Scenario;
beforeAll(async () => {
  s = await scenario();
}, 180_000);

describe("one specialist behind `mantra-ui --agent`", () => {
  test("the workspace shows the answer and its proposals as pending; what the agent may not propose never reaches it", async () => {
    const out = await session(`${join(BIN, "mantra-agent-navigator.ts")} --provider stub`, "show me the records", PAIR, {
      answer: {
        message: "The timeline shows the records.",
        proposals: [
          { command: "plot", argument: "timeline", rationale: "the records first" },
          { command: "submit", argument: "", rationale: "run it" },
          { command: "quit", argument: "", rationale: "leave" },
        ],
      },
    });
    expect(out.frame).toContain("AGENT mantra-agent-navigator.ts · asked: show me the records");
    expect(out.flat).toContain("The timeline shows the records.");
    expect(out.flat).toContain("1. plot timeline");
    expect(out.flat).toContain("pending");
    expect(out.flat).not.toContain("2. ");
    expect(out.flat).toContain("2 proposals dropped");
    expect(out.frame).toContain("1 proposals to review");
    // The model was given the redacted screen and only the navigator's commands.
    expect(out.prompts).toHaveLength(1);
    expect(out.prompts[0]!.prompt).toContain("The user asks: show me the records");
    expect(out.prompts[0]!.prompt).not.toContain('"id": "submit"');
    expect(out.prompts[0]!.prompt).not.toContain(INPUTS);
  }, 60_000);

  test("a failing provider is an answer the workspace shows, not an agent that failed", async () => {
    const out = await session(`${join(BIN, "mantra-agent-diagnostics.ts")} --provider stub`, "did it converge", PAIR, { fail: "the model service answered 529" });
    expect(out.flat).toContain("The diagnostics agent has no answer: the model service answered 529");
    expect(out.frame).not.toContain("the agent failed");
  }, 60_000);

  test("a model that never answers: the agent answers at its budget, long before the workspace's limit", async () => {
    const out = await session(`${join(BIN, "mantra-agent-request.ts")} --provider stub --budget-seconds 1`, "fit this", PAIR, { hang: true });
    expect(out.flat).toContain("The request agent has no answer");
    expect(out.flat).toContain("did not answer in 1 s");
  }, 60_000);

  test("a model's forbidden claim is withheld before the workspace sees it", async () => {
    const out = await session(`${join(BIN, "mantra-agent-diagnostics.ts")} --provider stub`, "did it converge", PAIR, {
      answer: { message: "It completed, so the fit converged and is FOCEI-compatible.", proposals: [] },
    });
    expect(out.flat).toContain("answer was withheld because it broke a rule");
    expect(out.flat).not.toContain("so the fit converged");
  }, 60_000);

  test("a mistyped agent option is said in the answer", async () => {
    const out = await session(`${join(BIN, "mantra-agent-navigator.ts")} --provider stub --shell yes`, "hello", PAIR, { answer: { message: "x", proposals: [] } });
    expect(out.flat).toContain("The navigator agent could not start: unknown option '--shell'");
  }, 60_000);
});

describe("an agent the user lets read a project", () => {
  test("it reads the run table and the selected attempt through mantra-mcp, and nothing local reaches the model", async () => {
    const out = await session(
      `${join(BIN, "mantra-agent-diagnostics.ts")} --provider stub --project ${s.project}`,
      "can I trust this run",
      ["--project", s.project],
      { answer: { message: `${s.okAttempt} converged under LaplaceContinuous.`, proposals: [{ command: "plot", argument: "residuals", rationale: "test it" }] } },
      160,
    );
    expect(out.flat).toContain("converged under LaplaceContinuous");
    expect(out.flat).toContain("1. plot residuals");
    const prompt = out.prompts[0]!.prompt;
    expect(prompt).toContain("Read from the project through mantra-mcp");
    expect(prompt).toContain(s.okAttempt);
    expect(prompt).toContain(s.shortAttempt);
    expect(prompt).toContain('"converged": true');
    expect(prompt).toContain('"converged": false');
    expect(prompt).not.toContain(s.project);
    expect(prompt).not.toContain(s.projectsRoot);
    expect(noLeak({ spec: undefined as never, request: { question: "can I trust this run" } as never, response: undefined as never, prompts: out.prompts, secrets: [s.project, "simple-01"] })).toEqual([]);
  }, 90_000);

  test("without --project the request's own `reported` fit is the record: a true claim passes, a false one is withheld", async () => {
    const agent = `${join(BIN, "mantra-agent-diagnostics.ts")} --provider stub`;
    const right = await session(agent, "can I trust this run", ["--project", s.project], {
      answer: { message: `${s.okAttempt} converged under LaplaceContinuous. ${s.shortAttempt} did not converge.`, proposals: [] },
    });
    expect(right.flat).toContain("converged under LaplaceContinuous");
    expect(right.prompts[0]!.prompt).toContain("No project was named to this agent");
    expect(right.prompts[0]!.prompt).toContain("What each opened artifact's own records report");
    const wrong = await session(agent, "can I trust this run", ["--project", s.project], {
      answer: { message: `${s.shortAttempt} converged under LaplaceContinuous.`, proposals: [] },
    });
    expect(wrong.flat).toContain("answer was withheld");
  }, 90_000);
});

describe("the read tools", () => {
  test("mantra-mcp and the CLI give the same run table rows", async () => {
    const options = { mantra: pinnedMantra(), project: s.project };
    const mcp = await McpReadTools.connect(options);
    const cli = new CliReadTools(options);
    try {
      expect(await mcp.projectRuns()).toEqual(await cli.projectRuns());
      const viaMcp = JSON.stringify(await mcp.runResult(s.shortAttempt));
      const viaCli = JSON.stringify(await cli.runResult(s.shortAttempt));
      for (const text of [viaMcp, viaCli]) {
        expect(text).toContain("partial");
        expect(text).not.toContain(s.project);
      }
      // The adapter keeps the three standings apart; an agent is given them as it gives them.
      expect(JSON.parse(viaMcp)).toMatchObject({ execution_state: "completed", scientific_status: "partial" });
    } finally {
      await mcp.close();
    }
  }, 60_000);

  test("where the adapter cannot start, the CLI reads are used and say so", async () => {
    const broken = await openReadTools({ mantra: "/nonexistent/mantra", project: s.project });
    expect(broken.source).toBe("mantra-cli");
    const tools = await openReadTools({ mantra: pinnedMantra(), project: s.project });
    expect(tools.source).toBe("mantra-mcp");
    await tools.close();
    const forced = await openReadTools({ mantra: pinnedMantra(), project: s.project, prefer: "cli" });
    expect(forced.source).toBe("mantra-cli");
  }, 60_000);
});

describe("the orchestrator behind `mantra-ui --agent`", () => {
  test("`mantra-agent --agents ...` answers as one agent, each part tagged", async () => {
    const out = await session(
      `${ORCHESTRATOR} --agents navigator,diagnostics,request --provider stub`,
      "is this converged and should I refit with more iterations",
      PAIR,
      {
        diagnostics: { answer: { message: "The record gives a status of opened.", proposals: [{ command: "details", argument: "", rationale: "read it" }] } },
        request: { answer: { message: "A fit with a larger budget.", proposals: [{ command: "fit", argument: "--max-iterations 200", rationale: "more budget" }] } },
        "*": { fail: "not asked" },
      },
    );
    expect(out.frame).toContain("AGENT mantra-agent.ts");
    expect(out.flat).toContain("[diagnostics] The record gives a status of opened.");
    expect(out.flat).toContain("[request] A fit with a larger budget.");
    expect(out.flat).toContain("why: [diagnostics] read it");
    expect(out.flat).toContain("why: [request] more budget");
    expect(out.prompts).toHaveLength(2);
  }, 60_000);

  test("one specialist hangs: the answer is on time and names it", async () => {
    const out = await session(
      `${ORCHESTRATOR} --agents diagnostics,request --provider stub --budget-seconds 6`,
      "is this converged and should I refit with more iterations",
      PAIR,
      {
        diagnostics: { hang: true },
        request: { answer: { message: "A fit with a larger budget.", proposals: [{ command: "fit", argument: "--max-iterations 200", rationale: "more budget" }] } },
      },
      120,
    );
    expect(out.flat).toContain("[diagnostics] The diagnostics agent has no answer");
    expect(out.flat).toContain("[request] A fit with a larger budget.");
    expect(out.flat).toContain("1. fit --max-iterations 200");
  }, 60_000);

  test("an agent name that is not one is said", async () => {
    const out = await session(`${ORCHESTRATOR} --agents navigator,oracle --provider stub`, "hello", PAIR, { answer: { message: "x", proposals: [] } });
    expect(out.flat).toContain("mantra-agent could not start: 'oracle' is not an agent");
  }, 60_000);
});

describe("accepting what an agent proposed", () => {
  test("an accepted proposal runs once through the workspace, and the next question is told so", async () => {
    const out = await session(
      `${join(BIN, "mantra-agent-navigator.ts")} --provider stub`,
      "show me the records",
      PAIR,
      { answer: { message: "The timeline shows the records.", proposals: [{ command: "plot", argument: "timeline", rationale: "the records" }] } },
      100,
      { after: ["accept 1", "@and now?"] },
    );
    expect(out.prompts).toHaveLength(2);
    const [first, second] = out.prompts.map((p) => p.prompt);
    expect(first).not.toContain("Earlier in this session");
    expect(second).toContain("Earlier in this session");
    expect(second).toContain('"question": "show me the records"');
    expect(second).toMatch(/"command": "plot",\s+"argument": "timeline",\s+"status": "accepted",\s+"ok": true/);
    // The accepted command ran: the second request's screen is on the timeline plot.
    expect(second).toMatch(/"view": "[^"]*timeline[^"]*"/i);
  }, 90_000);

  test("the author's typed edits compile through the workspace's draft", async () => {
    const out = await session(
      `${join(BIN, "mantra-agent-author.ts")} --provider stub`,
      "set CL to 5 and check the draft",
      PAIR,
      {
        answer: {
          message: "This sets CL's value to 5 in the draft, then checks it.",
          proposals: [
            { command: "model", argument: "set-parameter CL --value 5", rationale: "CL's initial estimate" },
            { command: "model", argument: "check", rationale: "whether the draft compiles" },
            { command: "model", argument: "set-initial CL 5", rationale: "an operation that does not exist" },
          ],
        },
      },
      100,
      { after: ["accept 1", "accept 2", "@what happened?"] },
    );
    const [first, second] = out.prompts.map((p) => p.prompt);
    // The model was given the real operations, read from the pinned executable's help.
    expect(first).toContain("model set-parameter [OPTIONS] <ID>");
    expect(first).not.toContain("<MODEL>");
    // The invented operation never reached the workspace; the two real ones ran and succeeded.
    expect(second).not.toMatch(/"argument": "set-initial/);
    expect(second).toContain("1 proposal dropped: `model set-initial` is not a `mantra model` operation");
    expect(second).toMatch(/"argument": "set-parameter CL --value 5",\s+"status": "accepted",\s+"ok": true/);
    expect(second).toMatch(/"argument": "check",\s+"status": "accepted",\s+"ok": true/);
    expect(second).toMatch(/"draft": "draft: \d+ edits?, compiles"/);
  }, 90_000);

  test("an edit MANTRA refuses is reported as failed, never as done", async () => {
    const out = await session(
      `${join(BIN, "mantra-agent-author.ts")} --provider stub`,
      "remove the parameter NOPE",
      PAIR,
      { answer: { message: "This removes NOPE from the draft.", proposals: [{ command: "model", argument: "remove-parameter NOPE", rationale: "as asked" }] } },
      100,
      { after: ["accept 1"] },
    );
    // The workspace's own words: the operation was refused and nothing was written.
    expect(out.flat).toContain("accepted, refused: model remove-parameter");
    expect(out.flat).toContain("the model has no population parameter `NOPE`");
    expect(out.flat).toContain("nothing was written");
  }, 90_000);
});
