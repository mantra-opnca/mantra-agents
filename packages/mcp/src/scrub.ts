import { isObject, type Json, type JsonObject } from "./native.ts";
import type { ProjectEntry } from "./paths.ts";

/** Keys that hold this machine's paths or identity. A result says they were withheld. */
const LOCAL_PATH_KEYS = new Set(["cli_args", "argv", "cwd", "directory", "job_dir", "jobs_root_path"]);
const LOCAL_IDENTITY_KEYS = new Set(["hostname", "user"]);

/**
 * A copy of a native document without this machine's paths and identity: the project's directory
 * becomes `<project>` wherever it appears in a string, and argument vectors, working directories,
 * host and user names are replaced by a statement that they were withheld. Scientific content is
 * not touched.
 */
export function scrubLocal(value: Json, project?: ProjectEntry): Json {
  if (typeof value === "string") {
    return project ? value.split(project.directory).join("<project>") : value;
  }
  if (Array.isArray(value)) return value.map((v) => scrubLocal(v, project));
  if (!isObject(value)) return value;
  const out: JsonObject = {};
  for (const [key, inner] of Object.entries(value)) {
    if (LOCAL_PATH_KEYS.has(key)) out[key] = { withheld: "local_path" };
    else if (LOCAL_IDENTITY_KEYS.has(key)) out[key] = { withheld: "local_identity" };
    else out[key] = scrubLocal(inner, project);
  }
  return out;
}
