import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const HUB_ROOT = resolve(import.meta.dir, "..", "..", "..");

function locate(envName: string, file: string): string {
  const fromEnv = process.env[envName];
  const path = fromEnv ?? join(HUB_ROOT, ".mantra-bin", file);
  if (!existsSync(path)) {
    throw new Error(
      `${file} was not found at '${path}'. Set ${envName} to a built executable, or copy one to .mantra-bin/ (see docs/pinned-mantra.md).`,
    );
  }
  return resolve(path);
}

/** The `mantra` executable the hub's tests and scripts run: `MANTRA_CLI`, else `.mantra-bin/mantra`. */
export function pinnedMantra(): string {
  return locate("MANTRA_CLI", "mantra");
}

/** The `mantra-ui` executable: `MANTRA_UI`, else `.mantra-bin/mantra-ui`. */
export function pinnedMantraUi(): string {
  return locate("MANTRA_UI", "mantra-ui");
}

export function hubRoot(): string {
  return HUB_ROOT;
}
