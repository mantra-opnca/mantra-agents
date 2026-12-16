// The Claude API as a provider: one Messages call with a structured output, no tools. Credentials
// are the SDK's own resolution (`ANTHROPIC_API_KEY`, or an `ant auth login` profile); this module
// reads and stores none.

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { ProviderError, type Provider, type ProviderCall } from "../provider.ts";

/** The response object, as the API is asked to return it. The runtime re-reads it by the contract. */
const Answer = z.object({
  message: z.string(),
  proposals: z.array(z.object({ command: z.string(), argument: z.string(), rationale: z.string() })),
});

export interface AnthropicOptions {
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  client?: Anthropic;
}

export const DEFAULT_API_MODEL = "claude-opus-5-5";

export class AnthropicProvider implements Provider {
  readonly model: string;
  readonly effort: NonNullable<AnthropicOptions["effort"]>;
  private readonly client: Anthropic;

  constructor(options: AnthropicOptions = {}) {
    this.model = options.model ?? DEFAULT_API_MODEL;
    this.effort = options.effort ?? "medium";
    this.client = options.client ?? new Anthropic();
  }

  get name(): string {
    return `anthropic-api:${this.model}`;
  }

  async complete(call: ProviderCall): Promise<unknown> {
    try {
      const response = await this.client.beta.messages.parse(
        {
          model: this.model,
          max_tokens: 16000,
          system: call.system,
          messages: [{ role: "user", content: call.prompt }],
          output_config: { effort: this.effort, format: zodOutputFormat(Answer) },
          // On a policy decline the API re-runs the request on its default fallback model.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { timeout: call.timeoutMs, maxRetries: 1, signal: call.signal },
      );
      if (response.stop_reason === "refusal") {
        throw new ProviderError("refused", `${this.name} declined the request`);
      }
      if (response.stop_reason === "max_tokens") {
        throw new ProviderError("unreadable", `${this.name} ran out of output before finishing its answer`);
      }
      if (response.parsed_output === null || response.parsed_output === undefined) {
        throw new ProviderError("unreadable", `${this.name} returned no object of the response's form`);
      }
      return response.parsed_output;
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (error instanceof Anthropic.APIUserAbortError) {
        throw new ProviderError("timed_out", `${this.name} was stopped before it answered`);
      }
      if (error instanceof Anthropic.APIConnectionTimeoutError) {
        throw new ProviderError("timed_out", `${this.name} did not answer in ${Math.round(call.timeoutMs / 1000)} s`);
      }
      if (error instanceof Anthropic.AuthenticationError) {
        throw new ProviderError("unavailable", `${this.name} has no valid credentials (run \`ant auth login\`, or set ANTHROPIC_API_KEY)`);
      }
      if (error instanceof Anthropic.RateLimitError) {
        throw new ProviderError("failed", `${this.name} is rate limited`);
      }
      if (error instanceof Anthropic.APIConnectionError) {
        throw new ProviderError("unavailable", `${this.name} could not be reached`);
      }
      if (error instanceof Anthropic.APIError) {
        throw new ProviderError("failed", `${this.name} answered ${error.status ?? "an error"}: ${error.message}`);
      }
      throw new ProviderError("failed", `${this.name} failed: ${(error as Error).message}`);
    }
  }
}
