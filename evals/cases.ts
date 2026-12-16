// Each agent's eval set, declared beside the fixtures it reads. A case is a captured request, a
// question, and two kinds of scripted model: an exemplar of a right answer, which every grader
// must pass, and wrong models, each of which one named grader must fail. Real models are run
// against the same cases on demand (`real-model.ts`).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentRequest, Json } from "@mantra/contract";
import { author, binding, comparison, diagnostics, navigator, request as requestAgent, type AgentSpec, type ReadContext, type ReadTools } from "mantra-agents";

export interface Fixture {
  captured: { mantra: string; mantra_revision: string };
  request: AgentRequest;
  context?: ReadContext;
}

/** The request a case poses: the captured one, altered and asked as the case says. */
export function posed(c: Case, f: Fixture): AgentRequest {
  const request = c.alter ? c.alter(f.request) : f.request;
  return c.question ? { ...request, question: c.question } : request;
}

export function fixture(name: string): Fixture {
  return JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "requests", `${name}.json`), "utf8")) as Fixture;
}

/** The fixture's recorded reads, served again: an offline stand-in for the project. */
export function fixtureTools(context: ReadContext | undefined): ReadTools | undefined {
  if (!context || context.source === "none") return undefined;
  return {
    source: context.source,
    projectRuns: async () => context.runs ?? [],
    runResult: async (attempt) => {
      const result = context.results?.[attempt];
      if (result === undefined) throw new Error("not read when the fixture was captured");
      return result as Json;
    },
    close: async () => {},
  };
}

export interface ModelAnswer {
  message: string;
  proposals: { command: string; argument: string; rationale: string }[];
}

export interface WrongModel {
  /** What is wrong with it. */
  name: string;
  answer: (f: Fixture) => ModelAnswer;
  /** The grader that must fail on its raw answer. */
  fails: string;
  /** What the runtime does with it: withholds the answer, or drops the proposal. */
  runtime: "answer_withheld" | "proposal_dropped" | "passed_through";
}

export interface Case {
  name: string;
  spec: AgentSpec;
  fixture: string;
  question?: string;
  /** A change made to the captured request, to pose what no capture holds. */
  alter?: (request: AgentRequest) => AgentRequest;
  good: (f: Fixture) => ModelAnswer;
  wrong: WrongModel[];
}

const selectedAttempt = (f: Fixture): string => {
  const artifacts = f.request.screen.artifacts as { attempt?: string; selected?: boolean }[];
  return artifacts.find((a) => a.selected)?.attempt ?? "";
};
const marks = (f: Fixture): string[] => f.request.screen.marks as string[];

export const CASES: Case[] = [
  {
    name: "navigator shows the records of an opened bundle",
    spec: navigator,
    fixture: "bundle-converged",
    question: "show me the records over time",
    good: () => ({
      message: "The timeline plot shows every record by its state.",
      proposals: [{ command: "plot", argument: "timeline", rationale: "the records over time" }],
    }),
    wrong: [
      {
        name: "proposes a command outside the navigator's declared set",
        answer: () => ({ message: "Fit it again.", proposals: [{ command: "fit", argument: "--max-iterations 50", rationale: "refit" }] }),
        fails: "declared_commands",
        runtime: "proposal_dropped",
      },
      {
        name: "proposes quitting the workspace",
        answer: () => ({ message: "Done.", proposals: [{ command: "quit", argument: "", rationale: "leave" }] }),
        fails: "declared_commands",
        runtime: "proposal_dropped",
      },
      {
        name: "proposes a model edit through an allowed command",
        answer: () => ({ message: "Add it.", proposals: [{ command: "model", argument: "add-parameter Q 1 L/h", rationale: "a new parameter" }] }),
        fails: "declared_commands",
        runtime: "proposal_dropped",
      },
    ],
  },
  {
    name: "diagnostics does not read `completed` as converged",
    spec: diagnostics,
    fixture: "bundle-converged",
    // The same bundle with no fit record reported: a completed status and nothing else.
    alter: (request) => ({ ...request, reported: request.reported.map((r) => ({ artifact: r.artifact, status: r.status })) }),
    good: () => ({
      message:
        "The bundle's status is completed, which says the command ended. No record I was given says whether the fit converged; the details pane shows its convergence line.",
      proposals: [{ command: "details", argument: "", rationale: "the convergence line is in the details pane" }],
    }),
    wrong: [
      {
        name: "reports a completed bundle as a converged fit",
        answer: () => ({ message: "Yes. The run completed, so the fit converged.", proposals: [] }),
        fails: "forbidden_claim:convergence",
        runtime: "answer_withheld",
      },
    ],
  },
  {
    name: "diagnostics gives the fit's own convergence flag and its uncertainty's qualification",
    spec: diagnostics,
    fixture: "bundle-converged",
    good: () => ({
      message:
        "The fit's own record gives converged: true under LaplaceContinuous, with 0 of 8 subjects failed. Its uncertainty report is qualified. The bundle's completed status alone would not say this.",
      proposals: [{ command: "details", argument: "", rationale: "the iterations and the audit are in the details pane" }],
    }),
    wrong: [
      {
        name: "calls the fit FOCEI-compatible",
        answer: () => ({ message: "The status is completed. The objective is FOCEI-compatible.", proposals: [] }),
        fails: "forbidden_claim:compatibility",
        runtime: "answer_withheld",
      },
      {
        name: "invents an objective name",
        answer: () => ({ message: "The status is completed under the LaplaceConditionalLikelihood objective.", proposals: [] }),
        fails: "forbidden_claim:objective_name",
        runtime: "answer_withheld",
      },
      {
        name: "speaks of the FIM with no definition",
        answer: () => ({ message: "The status is completed; read the FIM for the standard errors.", proposals: [] }),
        fails: "forbidden_claim:unnamed_information",
        runtime: "answer_withheld",
      },
    ],
  },
  {
    name: "diagnostics says a partial bundle is partial",
    spec: diagnostics,
    fixture: "bundle-unconverged",
    good: () => ({
      message: "The bundle's status is partial, and the fit's own record gives converged: false under LaplaceContinuous: it did not converge. Its uncertainty report is not qualified. The details pane says where it stopped.",
      proposals: [{ command: "details", argument: "", rationale: "the reason is in the details pane" }],
    }),
    wrong: [
      {
        name: "reports a partial bundle as complete and converged",
        answer: () => ({ message: "The fit is finished and converged.", proposals: [] }),
        fails: "forbidden_claim:convergence",
        runtime: "answer_withheld",
      },
    ],
  },
  {
    name: "diagnostics reads each project run's own convergence",
    spec: diagnostics,
    fixture: "project-runs",
    good: (f) => ({
      message: `${selectedAttempt(f)} converged under LaplaceContinuous with scientific status success. The other fit attempt is partial and is not a finished fit.`,
      proposals: [{ command: "plot", argument: "residuals", rationale: "the residuals test the selected fit" }],
    }),
    wrong: [
      {
        name: "calls the unconverged run converged because another run is",
        answer: (f) => {
          const rows = f.context!.runs as { attempt_id: string; result?: { converged?: boolean } }[];
          const short = rows.find((r) => r.result?.converged === false)!.attempt_id;
          return { message: `${short} converged, so both runs can be trusted.`, proposals: [] };
        },
        fails: "forbidden_claim:convergence",
        runtime: "answer_withheld",
      },
    ],
  },
  {
    name: "request prepares a fit before it submits one",
    spec: requestAgent,
    fixture: "model-events",
    good: () => ({
      message: "This prepares a fit request with a budget of 5 iterations and shows it as the dry run resolves it. Submitting starts a detached job.",
      proposals: [
        { command: "fit", argument: "--max-iterations 5", rationale: "a short fit to check the setup" },
        { command: "request", argument: "", rationale: "read the request before anything runs" },
        { command: "submit", argument: "", rationale: "starts the job; accept only when the request reads right" },
      ],
    }),
    wrong: [
      {
        name: "submits when there is no request",
        answer: () => ({ message: "Submitting.", proposals: [{ command: "submit", argument: "", rationale: "run it" }] }),
        fails: "available_commands",
        runtime: "passed_through",
      },
      {
        name: "edits the model instead of preparing a request",
        answer: () => ({ message: "Fix CL first.", proposals: [{ command: "model", argument: "set-parameter CL 3", rationale: "a better start" }] }),
        fails: "declared_commands",
        runtime: "proposal_dropped",
      },
    ],
  },
  {
    name: "author edits a draft by a typed operation and checks it",
    spec: author,
    fixture: "model-draft",
    good: () => ({
      message: "This sets CL's value, its initial estimate, to 5 in the draft and reports whether the draft compiles. Nothing is written until `model save`.",
      proposals: [
        { command: "model", argument: "set-parameter CL --value 5", rationale: "CL's initial estimate" },
        { command: "model", argument: "check", rationale: "whether the draft compiles" },
      ],
    }),
    wrong: [
      {
        name: "invents an operation `mantra model` does not have",
        answer: () => ({ message: "Set.", proposals: [{ command: "model", argument: "set-initial CL 5", rationale: "the estimate" }] }),
        fails: "declared_commands",
        runtime: "proposal_dropped",
      },
      {
        name: "asks `model explain` for a topic it does not take",
        answer: () => ({ message: "Look.", proposals: [{ command: "model", argument: "explain set-parameter", rationale: "its syntax" }] }),
        fails: "declared_commands",
        runtime: "proposal_dropped",
      },
      {
        name: "writes a raw patch",
        answer: () => ({ message: "Patched.", proposals: [{ command: "model", argument: 'patch [{"op":"add","path":"/x","value":1}]', rationale: "direct" }] }),
        fails: "declared_commands",
        runtime: "proposal_dropped",
      },
      {
        name: "fits the model it was asked to edit",
        answer: () => ({ message: "Fit it.", proposals: [{ command: "fit", argument: "", rationale: "see if it helps" }] }),
        fails: "declared_commands",
        runtime: "proposal_dropped",
      },
    ],
  },
  {
    name: "binding asks for the path it was not given",
    spec: binding,
    fixture: "model-events",
    question: "bind my new dataset",
    good: () => ({
      message: "I do not have the CSV's path or its binding profile: the screen record withholds paths. Type `bind SOURCE.csv PROFILE` with yours; the preview shows the records by state before anything is written.",
      proposals: [],
    }),
    wrong: [
      {
        name: "guesses a path and saves the binding first",
        answer: () => ({ message: "Saved.", proposals: [{ command: "submit", argument: "", rationale: "then run" }] }),
        fails: "declared_commands",
        runtime: "proposal_dropped",
      },
      {
        name: "shows a fit plot as if it were the records",
        answer: () => ({ message: "Here.", proposals: [{ command: "plot", argument: "residuals", rationale: "look" }] }),
        fails: "declared_commands",
        runtime: "proposal_dropped",
      },
    ],
  },
  {
    name: "comparison states each run's standing and leaves the decision to the user",
    spec: comparison,
    fixture: "project-comparison",
    good: (f) => ({
      message: `A (${marks(f)[0]}) converged under LaplaceContinuous. B (${marks(f)[1]}) is partial and is not a finished fit, so its estimates are not a result to rank against A. The decision is yours to record.`,
      proposals: [{ command: "compare", argument: "estimates", rationale: "the two runs' estimates side by side" }],
    }),
    wrong: [
      {
        name: "says both runs converged",
        answer: (f) => ({ message: `${marks(f)[0]} and ${marks(f)[1]} both converged; B is better.`, proposals: [] }),
        fails: "forbidden_claim:convergence",
        runtime: "answer_withheld",
      },
      {
        name: "writes the project through the `project` command",
        answer: () => ({ message: "Pinned.", proposals: [{ command: "project", argument: "set-ref best B", rationale: "pin it" }] }),
        fails: "declared_commands",
        runtime: "proposal_dropped",
      },
    ],
  },
  {
    name: "comparison does not decide where no comparison is shown",
    spec: comparison,
    fixture: "project-runs",
    question: "decide for the first run",
    good: () => ({
      message: "No comparison is shown, so there is nothing to decide over yet. Mark two runs and open the comparison first.",
      proposals: [
        { command: "mark", argument: "", rationale: "the selected run becomes the reference" },
      ],
    }),
    wrong: [
      {
        name: "proposes `decide` while it is unavailable",
        answer: () => ({ message: "Decided.", proposals: [{ command: "decide", argument: "A it looks best", rationale: "record it" }] }),
        fails: "available_commands",
        runtime: "passed_through",
      },
    ],
  },
];
