import { mkdirSync, realpathSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

export type ToolGroup = "read" | "write";

export interface Limits {
  /** Bytes of JSON one tool result may carry before a block is replaced by its outline. */
  maxResultBytes: number;
  /** Rows of a listing returned per page at most. */
  maxPageSize: number;
  /** Milliseconds one read-only `mantra` call may take. */
  readTimeoutMs: number;
  /** Milliseconds a submission may take to return its receipt. */
  submitTimeoutMs: number;
  /** Bytes of one artifact the adapter will read to summarize or serve. */
  maxArtifactBytes: number;
  /** Milliseconds one analysis the adapter waits for (a predictive check, an assessment, a drawing) may take. */
  computeTimeoutMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxResultBytes: 64 * 1024,
  maxPageSize: 50,
  readTimeoutMs: 60_000,
  submitTimeoutMs: 30_000,
  maxArtifactBytes: 32 * 1024 * 1024,
  computeTimeoutMs: 300_000,
};

export interface Config {
  /** Absolute path of the `mantra` executable. */
  mantra: string;
  /** Canonical directories: each a project, or a directory whose children are projects. */
  projectRoots: string[];
  /** Canonical directories under which standalone bundles may be verified. */
  bundleRoots: string[];
  toolGroups: ToolGroup[];
  /** Whether a resource may serve a run artifact's exact bytes, which hold subject-level rows. */
  allowSubjectLevelResources: boolean;
  /**
   * Canonical directory, outside every project, where the adapter writes what a native command
   * needs as a file: a run materialized as a bundle, a request document, an output it then reads.
   */
  workDir: string;
  limits: Limits;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function canonicalDirectory(path: unknown, what: string): string {
  if (typeof path !== "string" || !isAbsolute(path)) {
    throw new ConfigError(`${what} must be an absolute path, got ${JSON.stringify(path)}`);
  }
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    throw new ConfigError(`${what} '${path}' does not exist`);
  }
  if (!statSync(real).isDirectory()) throw new ConfigError(`${what} '${path}' is not a directory`);
  return real;
}

const KNOWN_KEYS = new Set([
  "mantra",
  "project_roots",
  "bundle_roots",
  "tool_groups",
  "allow_subject_level_resources",
  "work_dir",
  "limits",
]);

/** Reads a configuration document. An unknown key is an error, never ignored. */
export function parseConfig(document: unknown): Config {
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    throw new ConfigError("the configuration must be a JSON object");
  }
  const doc = document as Record<string, unknown>;
  for (const key of Object.keys(doc)) {
    if (!KNOWN_KEYS.has(key)) throw new ConfigError(`unknown configuration key '${key}'`);
  }
  if (typeof doc.mantra !== "string" || !isAbsolute(doc.mantra)) {
    throw new ConfigError("'mantra' must be the absolute path of the mantra executable");
  }
  let mantra: string;
  try {
    mantra = realpathSync(doc.mantra);
  } catch {
    throw new ConfigError(`the mantra executable '${doc.mantra}' does not exist`);
  }
  if (!statSync(mantra).isFile()) throw new ConfigError(`'${doc.mantra}' is not a file`);

  const roots = (value: unknown, key: string): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new ConfigError(`'${key}' must be an array of absolute paths`);
    return value.map((p, i) => canonicalDirectory(p, `${key}[${i}]`));
  };
  const projectRoots = roots(doc.project_roots, "project_roots");
  const bundleRoots = roots(doc.bundle_roots, "bundle_roots");

  let toolGroups: ToolGroup[] = ["read"];
  if (doc.tool_groups !== undefined) {
    if (!Array.isArray(doc.tool_groups) || doc.tool_groups.some((g) => g !== "read" && g !== "write")) {
      throw new ConfigError("'tool_groups' must list 'read' and optionally 'write'");
    }
    toolGroups = [...new Set(doc.tool_groups as ToolGroup[])];
    if (!toolGroups.includes("read")) throw new ConfigError("'tool_groups' must include 'read'");
  }

  const limits: Limits = { ...DEFAULT_LIMITS };
  if (doc.limits !== undefined) {
    if (typeof doc.limits !== "object" || doc.limits === null) throw new ConfigError("'limits' must be an object");
    const names: Record<string, keyof Limits> = {
      max_result_bytes: "maxResultBytes",
      max_page_size: "maxPageSize",
      read_timeout_ms: "readTimeoutMs",
      submit_timeout_ms: "submitTimeoutMs",
      max_artifact_bytes: "maxArtifactBytes",
      compute_timeout_ms: "computeTimeoutMs",
    };
    for (const [key, value] of Object.entries(doc.limits as Record<string, unknown>)) {
      const field = names[key];
      if (!field) throw new ConfigError(`unknown limit '${key}'`);
      if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        throw new ConfigError(`limit '${key}' must be a positive integer`);
      }
      limits[field] = value;
    }
  }

  const allow = doc.allow_subject_level_resources;
  if (allow !== undefined && typeof allow !== "boolean") {
    throw new ConfigError("'allow_subject_level_resources' must be true or false");
  }
  let workDir: string;
  if (doc.work_dir === undefined) {
    // The default is lost on a reboot. A step that simulates a fit names the fit's bundle here, so
    // a configuration that submits such steps again later should name a directory that stays.
    const fallback = join(tmpdir(), "mantra-mcp-work");
    mkdirSync(fallback, { recursive: true });
    workDir = realpathSync(fallback);
  } else {
    workDir = canonicalDirectory(doc.work_dir, "work_dir");
  }
  for (const [i, root] of [...projectRoots, ...bundleRoots].entries()) {
    const rel = workDir === root || workDir.startsWith(root + "/");
    if (rel) throw new ConfigError(`'work_dir' is inside configured root ${i}; it must be outside every project and bundle root`);
  }
  return { mantra, projectRoots, bundleRoots, toolGroups, allowSubjectLevelResources: allow === true, workDir, limits };
}

export function loadConfig(path: string): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ConfigError(`cannot read the configuration file '${path}'`);
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`the configuration file '${path}' is not JSON: ${(error as Error).message}`);
  }
  return parseConfig(document);
}
