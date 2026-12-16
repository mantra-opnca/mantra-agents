#!/usr/bin/env bun
import { agentMain } from "../src/main.ts";
import { request } from "../src/agents/index.ts";

await agentMain(request);
