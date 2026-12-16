// A provider that calls no model: it keeps every prompt it was given and answers from a script.
// The offline tests and evals run on it, so what an agent would send a model is always on record.

import { appendFileSync, readFileSync } from "node:fs";
import { ProviderError, type Provider, type ProviderCall } from "../provider.ts";

/** What a scripted provider does when asked. */
export type Scripted =
  | { answer: unknown }
  | { text: string }
  | { fail: string }
  | { hang: true };

export interface Recorded {
  system: string;
  prompt: string;
}

export type Script = Scripted | ((call: ProviderCall) => Scripted | Promise<Scripted>);

export class RecordingProvider implements Provider {
  readonly name = "recording-stub";
  readonly calls: Recorded[] = [];

  constructor(
    private readonly script: Script,
    /** A JSON-lines file each prompt is appended to, for a provider running in another process. */
    private readonly recordPath?: string,
  ) {}

  async complete(call: ProviderCall): Promise<unknown> {
    const recorded = { system: call.system, prompt: call.prompt };
    this.calls.push(recorded);
    if (this.recordPath) appendFileSync(this.recordPath, `${JSON.stringify(recorded)}\n`);
    const step = typeof this.script === "function" ? await this.script(call) : this.script;
    if ("answer" in step) return step.answer;
    if ("text" in step) {
      try {
        return JSON.parse(step.text);
      } catch {
        throw new ProviderError("unreadable", "the model's answer is not JSON");
      }
    }
    if ("fail" in step) throw new ProviderError("failed", step.fail);
    // A model that never answers: ends only when the caller stops waiting.
    return new Promise((_, reject) => {
      const stopped = () => reject(new ProviderError("timed_out", "recording-stub was stopped before it answered"));
      if (call.signal?.aborted) stopped();
      call.signal?.addEventListener("abort", stopped, { once: true });
    });
  }
}

/**
 * The scripted provider a separate process is given: `MANTRA_AGENT_STUB` names a JSON file holding
 * one `Scripted`, or an object of them keyed by agent name (`*` for the rest).
 */
export function recordingFromFile(path: string, agent: string, recordPath?: string): RecordingProvider {
  const document = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const isStep = (v: unknown): v is Scripted =>
    typeof v === "object" && v !== null && ["answer", "text", "fail", "hang"].some((k) => k in v);
  const step = isStep(document) ? document : (document[agent] ?? document["*"]);
  if (!isStep(step)) throw new Error(`'${path}' scripts no answer for the agent '${agent}'`);
  return new RecordingProvider(step, recordPath);
}
