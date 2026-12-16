#!/usr/bin/env bun
import { agentMain } from "../src/main.ts";
import { navigator } from "../src/agents/index.ts";

await agentMain(navigator);
