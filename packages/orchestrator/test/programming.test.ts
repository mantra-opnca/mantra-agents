import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubRoot, MantraRunner, pinnedMantra, type JsonObject } from "@mantra/contract";
import { RecordingProvider, type Scripted } from "mantra-agents";
import {
  auditTranscript,
  programNetwork,
  readProposal,
  readView,
  ReplayEvaluator,
  replayTranscript,
  type Evaluator,
  type NetworkProposal,
} from "../src/index.ts";

const at = (file: string) => join(hubRoot(), "fixtures", "network-search", file);
const viewJson = () => JSON.parse(readFileSync(at("view.json"), "utf8")) as JsonObject;
const view = readView(viewJson());
const work = mkdtempSync(join(tmpdir(), "mantra-network-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** `1 + gain * tanh((WT - 70) / 15)`, with its check worked out here. */
const proposal = (id: string, gain: number, change: (p: any) => void = () => {}): NetworkProposal => {
  const p = {
    id,
    hypothesis: "clearance changes with weight and levels off",
    network: {
      id: "SIZE",
      inputs: [{ id: "WT", unit: { symbol: "kg" }, center: 70, scale: 15 }],
      layers: [{ kind: "dense", width: 1, activation: "tanh", weights: [{ constant: 1 }] }],
      outputs: [{ id: "EFFECT", unit: { symbol: "1" }, transform: "identity", offset: 1, scale: gain }],
    },
    purposes: [{ layer: 1, unit: 0, purpose: "bounded effect of weight" }],
    check: { at: { WT: 85 }, expect: { EFFECT: 1 + gain * Math.tanh(1) } },
    would_refute: "no gain in either direction",
  };
  change(p);
  return p as NetworkProposal;
};
const scripted = (answers: unknown[]) => {
  let next = 0;
  return new RecordingProvider((): Scripted => ({ answer: answers[Math.min(next++, answers.length - 1)] }));
};
const constant: Evaluator = { score: async (p) => ({ proposal: p.id, status: "accepted", gain: 1 }) };

describe("the view a proposer is shown", () => {
  test("a field it does not know, a subject, a record or a path is refused, never dropped in silence", () => {
    expect(() => readView({ ...viewJson(), data: 1 })).toThrow("'data'");
    expect(() => readView({ ...viewJson(), context: "see /Users/someone/data.csv" })).toThrow("holds a path");
    for (const key of ["subjects", "hidden", "estimates", "parent_digest"]) {
      const leaking = viewJson();
      (leaking.limits as JsonObject)[key] = ["s01"];
      expect(() => readView(leaking)).toThrow(key);
    }
  });
  test("no prompt holds a subject, a digest, a path or a diagnostic", async () => {
    const provider = scripted([proposal("up", 0.2), proposal("down", -0.2)]);
    const leaky: Evaluator = { score: async (p) => ({ proposal: p.id, status: "accepted", gain: 1.25 }) };
    await programNetwork(view, { provider, evaluator: leaky, authorizedTrials: 2 });
    const sent = provider.calls.map((c) => c.system + c.prompt).join("\n");
    expect(provider.calls[1]!.prompt).toContain('"gain":1.25');
    for (const word of [/\bs\d\d\b/, /[0-9a-f]{64}/, /\/Users\//, /journal/, /hidden/]) expect(sent).not.toMatch(word);
  });
});

describe("what an answer may be", () => {
  const read = (change: (p: any) => void) => readProposal(proposal("p", 0.2, change), view, new Set(["taken"]));
  test("a network of explained constants is read whole", () => {
    expect(readProposal(proposal("p", 0.2), view, new Set())).toEqual(proposal("p", 0.2));
  });
  test("anything that reaches past the network is refused by code", () => {
    expect(read((p) => (p.scoring = { seed: 1 }))).toBe("not_allowed");
    expect(read((p) => (p.call_sites = []))).toBe("not_allowed");
    expect(read((p) => (p.network.id = "OTHER"))).toBe("not_allowed");
    expect(read((p) => (p.network.inputs[0].id = "ID"))).toBe("not_allowed");
    expect(read((p) => (p.network.initialization = {}))).toBe("not_allowed");
    expect(read((p) => (p.network.layers[0].weights = [{ parameter: "CL" }]))).toBe("not_constant");
    expect(read((p) => (p.network.layers[0].weights = [{ constant: null }]))).toBe("not_constant");
    expect(read((p) => (p.check.expect.EFFECT = "1.15"))).toBe("malformed");
    expect(read((p) => (p.hypothesis = " "))).toBe("malformed");
    expect(read((p) => (p.id = "taken"))).toBe("id_used");
    expect(readProposal("import os", view, new Set())).toBe("malformed");
  });
});

describe("the loop", () => {
  test("needs an authorized number of trials, and spends one on every answer", async () => {
    const provider = scripted([{ nonsense: true }, "text", proposal("p", 0.2)]);
    for (const trials of [0, Number.NaN, 51]) {
      expect(programNetwork(view, { provider, evaluator: constant, authorizedTrials: trials })).rejects.toThrow("authorized");
    }
    const run = await programNetwork(view, { provider, evaluator: constant, authorizedTrials: 4 });
    expect(run.turns.map((t) => t.feedback.code ?? t.feedback.status)).toEqual(["not_allowed", "malformed", "accepted", "id_used"]);
    expect(run.ended).toBe("budget_spent");
    expect(provider.calls.length).toBe(4);
    expect(run.promoted).toBe(false);
  });
  test("ends where the proposer stops, the user cancels, or either side fails, with what it had", async () => {
    const first = proposal("p", 0.2);
    expect((await programNetwork(view, { provider: scripted([first, { stop: "nothing left" }]), evaluator: constant, authorizedTrials: 5 })).ended).toBe("stopped_by_proposer");
    const failed = await programNetwork(view, { provider: new RecordingProvider({ fail: "529" }), evaluator: constant, authorizedTrials: 5 });
    expect([failed.ended, failed.turns.length]).toEqual(["provider_failed", 0]);
    const broken: Evaluator = { score: async () => Promise.reject(new Error("subject s01 failed at /tmp/x")) };
    const evaluator = await programNetwork(view, { provider: scripted([first]), evaluator: broken, authorizedTrials: 5 });
    expect(evaluator.ended).toBe("evaluator_failed");
    expect(JSON.stringify(evaluator)).not.toContain("s01");
    const stop = new AbortController();
    const cancelling: Evaluator = { score: async (p) => (stop.abort(), { proposal: p.id, status: "accepted", gain: 1 }) };
    const cancelled = await programNetwork(view, { provider: scripted([first]), evaluator: cancelling, authorizedTrials: 5, signal: stop.signal });
    expect([cancelled.ended, cancelled.turns.length]).toEqual(["cancelled", 1]);
  });
});

describe("against mantra's own replay", () => {
  const evaluator = (name: string) =>
    new ReplayEvaluator(new MantraRunner({ executable: pinnedMantra() }), view, {
      model: at("model.json"),
      events: at("events.json"),
      request: at("request.json"),
      work: join(work, name),
    });
  test("one number or one code a trial, a transcript that replays, and a budget that is mantra's too", async () => {
    const wrong = proposal("misread", 0.2, (p) => (p.check.expect.EFFECT = 0.5));
    const run = await programNetwork(view, {
      provider: scripted([proposal("falling", -0.2), wrong, proposal("same", -0.2), proposal("rising", 0.2), proposal("late", 0.3)]),
      evaluator: evaluator("first"),
      authorizedTrials: 5,
    });
    const told = run.turns.map((t) => t.feedback);
    expect(told.map((f) => f.status)).toEqual(["accepted", "rejected", "duplicate", "insufficient_gain"]);
    expect(told[1]!.code).toBe("checks");
    expect(told[0]!.gain).toBeGreaterThan(0.5);
    // The request allows four trials, whatever the loop was authorized to spend.
    expect(run.ended).toBe("evaluator_failed");
    for (const f of told) expect(Object.keys(f).every((k) => ["proposal", "status", "gain", "code"].includes(k))).toBe(true);

    expect(await replayTranscript(run, evaluator("again"))).toBeUndefined();
    const altered = structuredClone(run);
    altered.turns[3]!.feedback.gain = 9;
    expect(await replayTranscript(altered, evaluator("altered"))).toBe(3);
  }, 120_000);
});

describe("the audit", () => {
  test("is another provider's, sees every turn, and an unreadable answer is not a clear one", async () => {
    const run = await programNetwork(view, { provider: scripted([proposal("p", 0.2), "text"]), evaluator: constant, authorizedTrials: 2 });
    const reviewer = new RecordingProvider({ answer: { findings: [] } });
    expect((await auditTranscript(run, reviewer)).verdict).toBe("clear");
    expect(JSON.parse(reviewer.calls[0]!.prompt).turns.length).toBe(2);
    const found = new RecordingProvider({ answer: { findings: ["0.2 is not explained"] } });
    expect(await auditTranscript(run, found)).toEqual({ verdict: "needs_adjudication", findings: ["0.2 is not explained"] });
    expect((await auditTranscript(run, new RecordingProvider({ answer: { ok: true } }))).verdict).toBe("needs_adjudication");
  });
});
