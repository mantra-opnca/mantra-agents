// A provider is the one place a model is called. An agent gives it a prompt and the response's
// JSON schema and gets back whatever the model returned as a value; the agent's runtime, not the
// provider, decides whether that value is an answer.

export interface ProviderCall {
  /** The agent's standing instructions. */
  system: string;
  /** The request as text: rules, commands, the redacted screen, read context and the question. */
  prompt: string;
  /** The JSON schema of the object to return. */
  schema: object;
  /** Milliseconds the call may take. */
  timeoutMs: number;
  /** Aborted when the caller stops waiting; a provider ends its model call then. */
  signal?: AbortSignal;
}

export interface Provider {
  /** How the provider is named in messages and reports: backend and model. */
  readonly name: string;
  /** The model's answer as a parsed value. Throws `ProviderError` when there is none. */
  complete(call: ProviderCall): Promise<unknown>;
}

export type ProviderFailure = "unavailable" | "failed" | "timed_out" | "refused" | "unreadable";

export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderFailure,
    message: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/** The first JSON object in a text, where a model wrote prose around it. */
export function jsonObjectIn(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new ProviderError("unreadable", "the model's answer holds no JSON object");
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch (error) {
    throw new ProviderError("unreadable", `the model's answer is not JSON: ${(error as Error).message}`);
  }
}
