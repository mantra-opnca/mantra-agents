// The one way either package starts `mantra`: an explicitly configured executable, an argument
// array (never a shell string), a small environment, a time limit and an output cap. Nothing
// here interprets what the command printed.

export interface RunnerOptions {
  /** Absolute path of the `mantra` executable. Never taken from a tool call or a request. */
  executable: string;
  /** Milliseconds one call may take. */
  timeoutMs?: number;
  /** Bytes of stdout (and, separately, stderr) kept; more is a failure, never a silent cut. */
  maxOutputBytes?: number;
  /** Names of environment variables passed through. */
  envAllowlist?: readonly string[];
}

export interface RunResult {
  argv: readonly string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when stdout or stderr passed the cap; the text is then incomplete and must not be parsed. */
  overflowed: boolean;
}

export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_ENV_ALLOWLIST = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER"] as const;

interface Drain {
  done: Promise<{ text: string; overflowed: boolean }>;
  /** Stops reading. A descendant that still holds the pipe open no longer holds the caller. */
  cancel(): void;
}

function drain(stream: ReadableStream<Uint8Array>, cap: number): Drain {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let overflowed = false;
  const done = (async () => {
    // Read to the end even past the cap, so the child never blocks on a full pipe.
    for (;;) {
      const { value, done: ended } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (ended || value === undefined) break;
      if (kept < cap) {
        const room = cap - kept;
        const part = value.byteLength <= room ? value : value.subarray(0, room);
        chunks.push(part);
        kept += part.byteLength;
        if (value.byteLength > room) overflowed = true;
      } else if (value.byteLength > 0) {
        overflowed = true;
      }
    }
    return { text: Buffer.concat(chunks).toString("utf8"), overflowed };
  })();
  return { done, cancel: () => void reader.cancel().catch(() => {}) };
}

export class MantraRunner {
  readonly executable: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly envAllowlist: readonly string[];

  constructor(options: RunnerOptions) {
    if (!options.executable.startsWith("/")) {
      throw new Error(`the mantra executable must be an absolute path, got '${options.executable}'`);
    }
    this.executable = options.executable;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.envAllowlist = options.envAllowlist ?? DEFAULT_ENV_ALLOWLIST;
  }

  private environment(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const name of this.envAllowlist) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    return env;
  }

  async run(args: readonly string[], options: { cwd?: string; timeoutMs?: number } = {}): Promise<RunResult> {
    const argv = [this.executable, ...args];
    const child = Bun.spawn(argv, {
      cwd: options.cwd,
      env: this.environment(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const stdout = drain(child.stdout, this.maxOutputBytes);
    const stderr = drain(child.stderr, this.maxOutputBytes);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      stdout.cancel();
      stderr.cancel();
    }, options.timeoutMs ?? this.timeoutMs);
    try {
      const [out, err, exitCode] = await Promise.all([stdout.done, stderr.done, child.exited]);
      return {
        argv,
        exitCode: timedOut ? null : exitCode,
        stdout: out.text,
        stderr: err.text,
        timedOut,
        overflowed: out.overflowed || err.overflowed,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
