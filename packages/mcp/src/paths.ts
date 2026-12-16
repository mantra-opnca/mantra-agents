import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Config } from "./config.ts";
import { ToolError } from "./errors.ts";

export const PROJECT_SCHEMA = "mantra.project/v1alpha1";

export interface ProjectEntry {
  project_id: string;
  name: string;
  created_at: string;
  /** Canonical directory. Never returned to a host. */
  directory: string;
  /** Which configured root it was found under. */
  root_index: number;
}

/** True when `child` is `parent` or inside it; both must already be canonical. */
export function isInside(parent: string, child: string): boolean {
  if (child === parent) return true;
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes("..");
}

function readProject(directory: string, rootIndex: number): ProjectEntry | undefined {
  const manifest = join(directory, "project.json");
  if (!existsSync(manifest)) return undefined;
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, unknown>;
  } catch {
    throw new ToolError("malformed_native_output", `project.json under configured root ${rootIndex} is not JSON`);
  }
  if (doc.schema_version !== PROJECT_SCHEMA) {
    throw new ToolError(
      "compatibility",
      `a project under configured root ${rootIndex} is '${String(doc.schema_version)}', and this adapter reads '${PROJECT_SCHEMA}'`,
    );
  }
  if (typeof doc.project_id !== "string" || typeof doc.name !== "string") {
    throw new ToolError("malformed_native_output", `project.json under configured root ${rootIndex} has no project id or name`);
  }
  return {
    project_id: doc.project_id,
    name: doc.name,
    created_at: String(doc.created_at ?? ""),
    directory,
    root_index: rootIndex,
  };
}

/**
 * Every project under the configured roots: a root that is a project, or the projects that are
 * its immediate children. Read fresh on every call, so there is no adapter-side registry to go
 * stale. Two directories with one project id are refused by name rather than chosen between.
 */
export function discoverProjects(config: Config): ProjectEntry[] {
  const found: ProjectEntry[] = [];
  config.projectRoots.forEach((root, index) => {
    const own = readProject(root, index);
    if (own) {
      found.push(own);
      return;
    }
    for (const name of readdirSync(root).sort()) {
      const candidate = join(root, name);
      let real: string;
      try {
        real = realpathSync(candidate);
      } catch {
        continue;
      }
      // A child that is a symlink out of the root is not a project of this root.
      if (!isInside(root, real) || !statSync(real).isDirectory()) continue;
      const entry = readProject(real, index);
      if (entry) found.push(entry);
    }
  });
  const seen = new Map<string, ProjectEntry>();
  for (const entry of found) {
    const other = seen.get(entry.project_id);
    if (other && other.directory !== entry.directory) {
      throw new ToolError(
        "refused",
        `project id '${entry.project_id}' is held by two directories under the configured roots (roots ${other.root_index} and ${entry.root_index}); the adapter does not choose between them`,
      );
    }
    seen.set(entry.project_id, entry);
  }
  return [...seen.values()];
}

export function resolveProject(config: Config, projectId: string): ProjectEntry {
  const entry = discoverProjects(config).find((p) => p.project_id === projectId);
  if (!entry) {
    throw new ToolError("refused", `no project with id '${projectId}' under the configured project roots`);
  }
  return entry;
}

/**
 * A path named relative to a base that must stay inside it after every symlink is resolved. The
 * check is made on the canonical path at the point of use.
 */
export function resolveInside(base: string, relativePath: string, what: string): string {
  if (relativePath === "" || isAbsolute(relativePath) || relativePath.includes("\0")) {
    throw new ToolError("refused", `${what} must be a relative path inside its root`);
  }
  if (relativePath.split(/[\\/]/).includes("..")) {
    throw new ToolError("refused", `${what} may not contain '..'`);
  }
  const joined = join(base, relativePath);
  let real: string;
  try {
    real = realpathSync(joined);
  } catch {
    throw new ToolError("refused", `${what} '${relativePath}' does not exist under its root`);
  }
  if (!isInside(base, real)) {
    throw new ToolError("refused", `${what} '${relativePath}' resolves outside its root`);
  }
  return real;
}

/** `<command>-<yyyymmdd>-<hhmmss>-<4 hex>`: the form of a job, attempt and project id. */
export const OCCURRENCE_ID = /^[a-z][a-z0-9-]*-\d{8}-\d{6}-[0-9a-f]{4}$/;
export const STEP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const SHA256_HEX = /^[0-9a-f]{64}$/;
