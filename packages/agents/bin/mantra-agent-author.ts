#!/usr/bin/env bun
import { agentMain } from "../src/main.ts";
import { author } from "../src/agents/index.ts";

await agentMain(author);
