#!/usr/bin/env bun
// `mantra-program-network`: the bounded loop of `programming.ts` as a command the user starts.
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { MantraRunner } from "@mantra/contract";
import { findMantra, makeProvider, parseArguments } from "mantra-agents";
import { programNetwork, readView, ReplayEvaluator } from "../src/index.ts";

const USAGE =
  "mantra-program-network --view FILE --model-package FILE --events FILE --request FILE --work DIR --authorize-trials N --transcript FILE [--provider ... --model NAME --mantra PATH]";
const own = new Map<string, string>();
const rest: string[] = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  const [flag, value] = [argv[i]!, argv[i + 1]];
  if (value === undefined) throw new Error(`${flag} needs a value; ${USAGE}`);
  if (["--view", "--model-package", "--events", "--request", "--work", "--authorize-trials", "--transcript"].includes(flag)) own.set(flag, value);
  else rest.push(flag, value);
}
const need = (flag: string): string => {
  const value = own.get(flag);
  if (value === undefined) throw new Error(`${flag} is required; ${USAGE}`);
  return value;
};
const args = parseArguments(rest);
const mantra = findMantra(args);
if (!mantra) throw new Error("no `mantra` executable was found (--mantra PATH or MANTRA_CLI)");
const view = readView(JSON.parse(await Bun.file(need("--view")).text()));
const files = { model: need("--model-package"), events: need("--events"), request: need("--request"), work: need("--work") };
const stop = new AbortController();
process.on("SIGINT", () => stop.abort());
const transcript = await programNetwork(view, {
  provider: makeProvider(args, "network-programmer"),
  evaluator: new ReplayEvaluator(new MantraRunner({ executable: mantra }), view, {
    model: resolve(files.model),
    events: resolve(files.events),
    request: resolve(files.request),
    work: resolve(files.work),
  }),
  authorizedTrials: Number(need("--authorize-trials")),
  signal: stop.signal,
});
writeFileSync(need("--transcript"), `${JSON.stringify(transcript, null, 1)}\n`);
process.stderr.write(`mantra-program-network: ${transcript.ended} after ${transcript.turns.length} trials; nothing was promoted\n`);
