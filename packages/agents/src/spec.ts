import type { AgentRequest, Proposal } from "@mantra/contract";
import type { ReadContext } from "./context.ts";

/** One agent: what it is for, and the commands it may propose. Declared together, enforced in code. */
export interface AgentSpec {
  /** Its name in the orchestrator's `--agents` list and in tagged proposals. */
  name: string;
  /** One line a user reads to choose it. */
  purpose: string;
  /** The workspace commands it may propose, by id. Anything else is dropped before the answer leaves. */
  commands: readonly string[];
  /** A finer rule over a proposal of an allowed command: why it is refused, or undefined. */
  refuse?: (proposal: Proposal, request: AgentRequest, context?: ReadContext) => string | undefined;
  /** A reference read from `mantra`'s own help before the model is asked. */
  reference?: "model-operations";
  /** The agent's standing instructions to the model. */
  instructions: string;
  /** How the orchestrator's rules route a question to it. */
  route: {
    /** Words in the question that are this agent's. */
    question: RegExp;
    /** Whether the screen is one this agent works on. */
    screen?: (request: AgentRequest) => boolean;
  };
}
