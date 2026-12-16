#!/usr/bin/env bun
import { agentMain } from "../src/main.ts";
import { diagnostics } from "../src/agents/index.ts";

await agentMain(diagnostics);
