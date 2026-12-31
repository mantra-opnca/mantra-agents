// `update-check` against a stub release service. No test here reaches the network.

import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { HUB_VERSION, hubRoot, updateCheck, UPDATE_URL_VARIABLE } from "../src/index.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) void server.stop(true);
});

function stub(answer: () => Response | Promise<Response>): { url: string; seen: Headers[] } {
  const seen: Headers[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      seen.push(request.headers);
      return answer();
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/latest`, seen };
}

const release = (tag: string) => () => Response.json({ tag_name: tag, html_url: `https://example.invalid/${tag}` });

describe("update-check", () => {
  test("a later release is newer, and the request carries no credential", async () => {
    const { url, seen } = stub(release("v99.0.0"));
    const check = await updateCheck({ url });
    expect(check).toMatchObject({ status: "newer", latest: "99.0.0", installed: HUB_VERSION });
    expect(check.release_url).toBe("https://example.invalid/v99.0.0");
    expect(seen[0]!.has("authorization")).toBe(false);
  });

  test("an equal or earlier release is current; versions compare as numbers", async () => {
    for (const tag of [`v${HUB_VERSION}`, "v0.0.1", `v${HUB_VERSION}-rc.1`]) {
      expect((await updateCheck({ url: stub(release(tag)).url })).status).toBe("current");
    }
    expect((await updateCheck({ url: stub(release("v0.10.0")).url, installed: "0.9.0" })).status).toBe("newer");
  });

  test("offline is unavailable", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const url = `http://127.0.0.1:${server.port}/latest`;
    await server.stop(true);
    const check = await updateCheck({ url });
    expect(check.status).toBe("unavailable");
    expect(check.detail).toBeTruthy();
  });

  test("a service that never answers times out", async () => {
    const { url } = stub(() => new Promise<Response>(() => {}));
    const check = await updateCheck({ url, timeoutMs: 200 });
    expect(check).toMatchObject({ status: "unavailable", detail: "no answer within 0.2 s" });
  });

  test("a rate limit, no release and an unreadable answer are unavailable with a reason", async () => {
    const answers = [
      () => new Response("{}", { status: 403 }),
      () => new Response("{}", { status: 429 }),
      () => new Response("{}", { status: 404 }),
      () => new Response("<html>"),
      () => Response.json({}),
      () => Response.json(null),
      release("nightly"),
    ];
    for (const answer of answers) {
      const check = await updateCheck({ url: stub(answer).url });
      expect(check.status).toBe("unavailable");
      expect(check.detail).toBeTruthy();
    }
  });

  const commands = [
    join("packages", "mcp", "src", "main.ts"),
    join("packages", "orchestrator", "bin", "mantra-agent.ts"),
  ];
  for (const command of commands) {
    test(`${command} update-check prints one JSON document and exits 0`, async () => {
      for (const answer of [release("v99.0.0"), () => new Response("{}", { status: 429 })]) {
        const child = Bun.spawn([process.execPath, join(hubRoot(), command), "update-check", "--json"], {
          env: { ...process.env, [UPDATE_URL_VARIABLE]: stub(answer).url, NO_PROXY: "127.0.0.1" },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exit] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect(exit).toBe(0);
        expect(stderr).toBe("");
        expect(JSON.parse(stdout).installed).toBe(HUB_VERSION);
      }
    });
  }

  test("an agent run asks nothing", async () => {
    const { url, seen } = stub(release("v99.0.0"));
    const child = Bun.spawn(
      [process.execPath, join(hubRoot(), "packages", "orchestrator", "bin", "mantra-agent.ts"), "--provider", "stub"],
      { env: { ...process.env, [UPDATE_URL_VARIABLE]: url }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const stdout = await new Response(child.stdout).text();
    await child.exited;
    expect(JSON.parse(stdout).schema_version).toBe("mantra.ui-agent-response/v1alpha1");
    expect(seen).toHaveLength(0);
  });
});
