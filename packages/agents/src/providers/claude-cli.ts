// The Claude Code CLI as a provider, ported from MANTRA's `crates/mantra-tui/agents/claude-sonnet`:
// one print-mode call, no tools, no session kept. The model has no way to act.

import { jsonObjectIn, ProviderError, type Provider, type ProviderCall } from "../provider.ts";

/** The schema without `$schema` and `$id`, which the CLI rejects: it validates against its own dialect. */
export function plainSchema(schema: object): object {
  return Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "$schema" && key !== "$id"));
}

export interface ClaudeCliOptions {
  /** The `claude` executable; found on PATH by default. */
  executable?: string;
  /** A Claude Code model alias or id. The wrapper this replaces used `sonnet`. */
  model?: string;
}

export class ClaudeCliProvider implements Provider {
  readonly executable: string;
  readonly model: string;

  constructor(options: ClaudeCliOptions = {}) {
    this.executable = options.executable ?? "claude";
    this.model = options.model ?? "sonnet";
  }

  get name(): string {
    return `claude-cli:${this.model}`;
  }

  async complete(call: ProviderCall): Promise<unknown> {
    const argv = [
      this.executable,
      "-p",
      "--model",
      this.model,
      "--tools",
      "",
      "--no-session-persistence",
      "--output-format",
      "json",
      "--json-schema",
      JSON.stringify(plainSchema(call.schema)),
    ];
    let child: Bun.Subprocess<"pipe", "pipe", "pipe">;
    try {
      child = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    } catch (error) {
      throw new ProviderError("unavailable", `\`${this.executable}\` could not be started: ${(error as Error).message}`);
    }
    let timedOut = false;
    const stop = () => child.kill("SIGKILL");
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, call.timeoutMs);
    call.signal?.addEventListener("abort", stop, { once: true });
    try {
      child.stdin.write(`${call.system}\n\n${call.prompt}`);
      await child.stdin.end();
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (timedOut) throw new ProviderError("timed_out", `${this.name} did not answer in ${Math.round(call.timeoutMs / 1000)} s`);
      if (call.signal?.aborted) throw new ProviderError("timed_out", `${this.name} was stopped before it answered`);
      if (exitCode !== 0) {
        const said = stderr.trim().split("\n").at(-1) ?? "";
        throw new ProviderError("failed", `${this.name} exited ${exitCode}${said ? `: ${said}` : ""}`);
      }
      let envelope: unknown;
      try {
        envelope = JSON.parse(stdout);
      } catch {
        throw new ProviderError("unreadable", `${this.name} did not print its JSON envelope`);
      }
      const record = envelope as { structured_output?: unknown; result?: unknown };
      const answer = record.structured_output ?? record.result;
      return typeof answer === "string" ? jsonObjectIn(answer) : answer;
    } finally {
      clearTimeout(timer);
      call.signal?.removeEventListener("abort", stop);
    }
  }
}
