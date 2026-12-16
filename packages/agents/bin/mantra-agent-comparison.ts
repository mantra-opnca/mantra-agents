#!/usr/bin/env bun
import { agentMain } from "../src/main.ts";
import { comparison } from "../src/agents/index.ts";

await agentMain(comparison);
