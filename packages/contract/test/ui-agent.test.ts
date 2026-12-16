import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT_REQUEST_SCHEMA,
  AGENT_RESPONSE_SCHEMA,
  cannotAnswer,
  checkProposal,
  coerceResponse,
  hubRoot,
  isValidResponse,
  parseRequest,
  serializeResponse,
  type AgentRequest,
} from "../src/index.ts";

const FIXTURES = join(hubRoot(), "evals", "fixtures", "requests");
const captured = readdirSync(FIXTURES).filter((f) => f.endsWith(".json"));

describe("the provisional schemas against what the pinned workspace sends", () => {
  test("there are captured requests to hold them to", () => {
    expect(captured.length).toBeGreaterThanOrEqual(6);
  });
  for (const file of captured) {
    test(`${file} is read as a request`, () => {
      const { request } = JSON.parse(readFileSync(join(FIXTURES, file), "utf8"));
      const parsed = parseRequest(JSON.stringify(request));
      expect(parsed).toMatchObject({ ok: true });
      expect(request.rules).toHaveLength(6);
      expect(request.screen.schema_version).toBe("mantra.ui-diagnostic/v1alpha1");
    });
  }
});

const request = JSON.parse(readFileSync(join(FIXTURES, "model-events.json"), "utf8")).request as AgentRequest;

describe("a request this module was not taught is refused by name", () => {
  test("another version", () => {
    const parsed = parseRequest(JSON.stringify({ ...request, schema_version: "mantra.ui-agent-request/v1alpha2" }));
    expect(parsed).toMatchObject({ ok: false, reason: "unknown_version" });
    expect(!parsed.ok && parsed.detail).toContain("v1alpha2");
  });
  test("not JSON, not an object, a missing field", () => {
    expect(parseRequest("hello")).toMatchObject({ ok: false, reason: "not_json" });
    expect(parseRequest("[]")).toMatchObject({ ok: false, reason: "invalid" });
    const { question: _question, ...rest } = request;
    expect(parseRequest(JSON.stringify(rest))).toMatchObject({ ok: false, reason: "invalid" });
    expect(parseRequest(JSON.stringify({ ...request, commands: [{ id: 1 }] }))).toMatchObject({ ok: false, reason: "invalid" });
  });
});

describe("responses", () => {
  test("a cannot-answer response is valid and proposes nothing", () => {
    const response = cannotAnswer("no");
    expect(isValidResponse(response)).toBe(true);
    expect(JSON.parse(serializeResponse(response))).toEqual({ schema_version: AGENT_RESPONSE_SCHEMA, message: "no", proposals: [] });
    expect(serializeResponse(response)).not.toContain("\n");
  });
  test("a response with an unknown field or another version is not valid", () => {
    expect(isValidResponse({ message: "x", proposals: [], extra: 1 })).toBe(false);
    expect(isValidResponse({ schema_version: "mantra.ui-agent-response/v9", message: "x", proposals: [] })).toBe(false);
    expect(isValidResponse({ message: "x", proposals: [{ command: "fit", argument: "", rationale: "", run: true }] })).toBe(false);
  });
  test("a model's value is coerced to the contract's fields and nothing else", () => {
    expect(coerceResponse({ message: "m", proposals: [{ command: "plot", argument: 3, run: true }, { argument: "x" }, "no"], note: 1 })).toEqual({
      schema_version: AGENT_RESPONSE_SCHEMA,
      message: "m",
      proposals: [{ command: "plot", argument: "", rationale: "" }],
    });
    expect(coerceResponse({ proposals: [] })).toBeUndefined();
    expect(coerceResponse("text")).toBeUndefined();
  });
});

describe("proposals", () => {
  const p = (command: string) => ({ command, argument: "", rationale: "" });
  test("the four commands no agent may propose", () => {
    for (const command of ["ask", "accept", "reject", "quit"]) {
      expect(checkProposal(p(command), request)).toMatchObject({ ok: false, reason: "not_proposable" });
    }
  });
  test("not a workspace command; outside the declared set; inside it", () => {
    expect(checkProposal(p("rm"), request)).toMatchObject({ ok: false, reason: "not_a_command" });
    expect(checkProposal(p("submit"), request, new Set(["plot"]))).toMatchObject({ ok: false, reason: "outside_declared_set" });
    expect(checkProposal(p("plot"), request, new Set(["plot"]))).toEqual({ ok: true });
    expect(checkProposal(p("submit"), request)).toEqual({ ok: true });
  });
  test("the request's own schema id is the one this module reads", () => {
    expect(request.schema_version).toBe(AGENT_REQUEST_SCHEMA);
  });
});
