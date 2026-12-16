import type { MantraRunner } from "./runner.ts";

/** `mantra` versions this revision of the hub was written and tested against. */
export const SUPPORTED_MANTRA_VERSIONS = ["0.1.0"] as const;

export class CompatibilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompatibilityError";
  }
}

/** Reads `mantra --version` and refuses a version outside the supported set by name. */
export async function checkMantraVersion(
  runner: MantraRunner,
  supported: readonly string[] = SUPPORTED_MANTRA_VERSIONS,
): Promise<string> {
  const result = await runner.run(["--version"], { timeoutMs: 10_000 });
  if (result.timedOut || result.exitCode !== 0) {
    throw new CompatibilityError(
      `'${runner.executable} --version' did not succeed (exit ${result.exitCode}, timed out ${result.timedOut})`,
    );
  }
  const match = /^mantra (\S+)\s*$/.exec(result.stdout);
  if (!match) {
    throw new CompatibilityError(
      `'${runner.executable} --version' printed '${result.stdout.trim()}', not 'mantra VERSION'`,
    );
  }
  const version = match[1]!;
  if (!supported.includes(version)) {
    throw new CompatibilityError(
      `mantra ${version} is not supported by this adapter (supported: ${supported.join(", ")})`,
    );
  }
  return version;
}
