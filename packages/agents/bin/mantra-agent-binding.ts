#!/usr/bin/env bun
import { agentMain } from "../src/main.ts";
import { binding } from "../src/agents/index.ts";

await agentMain(binding);
