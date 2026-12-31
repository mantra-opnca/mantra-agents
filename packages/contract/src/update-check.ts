// `mantra-mcp update-check` and `mantra-agent update-check`: whether a newer release of this
// repository is published. Only these two subcommands ask. An agent run and the MCP server never
// do. An answer that cannot be had (offline, a timeout, a rate limit, no release) is a result like
// any other: it says why, and the exit status is 0. The request carries no token and nothing about
// the person or their work.

import manifest from "../../../package.json";

export const UPDATE_CHECK_SCHEMA = "mantra-agents.update-check/v1alpha1";
/** Another address to ask, for tests and mirrors. */
export const UPDATE_URL_VARIABLE = "MANTRA_AGENTS_UPDATE_URL";
const LATEST_RELEASE = "https://api.github.com/repos/mantra-opnca/mantra-agents/releases/latest";
const RELEASES_PAGE = "https://github.com/mantra-opnca/mantra-agents/releases";
export const UPDATE_TIMEOUT_MS = 5_000;

export const HUB_VERSION: string = manifest.version;

export interface UpdateCheck {
  schema_version: typeof UPDATE_CHECK_SCHEMA;
  status: "newer" | "current" | "unavailable";
  installed: string;
  latest: string | null;
  release_url: string;
  /** Why the status is `unavailable`. */
  detail: string | null;
}

/** `MAJOR.MINOR.PATCH` with an optional pre-release, which sorts before its release. */
function versionKey(text: string): { numbers: number[]; pre: string } | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(text);
  if (!match) return undefined;
  return { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ?? "" };
}

function isNewer(there: NonNullable<ReturnType<typeof versionKey>>, here: typeof there): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (there.numbers[i] !== here.numbers[i]) return there.numbers[i]! > here.numbers[i]!;
  }
  if (there.pre === here.pre) return false;
  if (there.pre === "") return true;
  return here.pre !== "" && there.pre > here.pre;
}

export async function updateCheck(
  options: { installed?: string; timeoutMs?: number; url?: string } = {},
): Promise<UpdateCheck> {
  const installed = options.installed ?? HUB_VERSION;
  const timeoutMs = options.timeoutMs ?? UPDATE_TIMEOUT_MS;
  const url = options.url ?? (process.env[UPDATE_URL_VARIABLE] || LATEST_RELEASE);
  const check: UpdateCheck = {
    schema_version: UPDATE_CHECK_SCHEMA,
    status: "unavailable",
    installed,
    latest: null,
    release_url: RELEASES_PAGE,
    detail: null,
  };
  let release: { tag_name?: unknown; html_url?: unknown } | null;
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "mantra-agents-update-check" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const meaning: Record<number, string> = {
        403: "the request limit may be reached",
        404: "no release is published",
        429: "the request limit is reached",
      };
      const said = meaning[response.status];
      check.detail = `HTTP ${response.status}${said ? `: ${said}` : ""}`;
      return check;
    }
    release = (await response.json()) as typeof release;
  } catch (error) {
    check.detail =
      (error as Error).name === "TimeoutError" ? `no answer within ${timeoutMs / 1000} s` : (error as Error).message;
    return check;
  }
  const tag = release?.tag_name;
  if (typeof tag !== "string") {
    check.detail = "the answer names no release";
    return check;
  }
  check.latest = tag.replace(/^v/, "");
  if (typeof release?.html_url === "string") check.release_url = release.html_url;
  const here = versionKey(installed);
  const there = versionKey(tag);
  if (!here || !there) check.detail = `\`${tag}\` and \`${installed}\` cannot be compared`;
  else check.status = isNewer(there, here) ? "newer" : "current";
  return check;
}

export function renderUpdateCheck(check: UpdateCheck): string {
  const { installed, latest, release_url: url } = check;
  if (check.status === "newer") return `mantra-agents ${latest} is available; this is ${installed}\n${url}`;
  if (check.status === "current") return `mantra-agents ${installed} is current; the newest release is ${latest}\n${url}`;
  return `no answer about newer releases; this is ${installed}\n${check.detail}\n${url}`;
}

/** The subcommand: `args` is what follows `update-check`. Returns the exit status. */
export async function updateCheckCommand(args: readonly string[]): Promise<number> {
  if (args.some((a) => a !== "--json")) {
    process.stderr.write("usage: update-check [--json]\n");
    return 2;
  }
  const check = await updateCheck();
  process.stdout.write(`${args.includes("--json") ? JSON.stringify(check) : renderUpdateCheck(check)}\n`);
  return 0;
}
