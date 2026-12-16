// The specialists. Each declares, in one place, what it is for, what it tells the model and the
// commands it may propose; `evals/` holds each one's cases against the same declaration.

import type { AgentRequest } from "@mantra/contract";
import { refuseModelArgument } from "../reference.ts";
import type { AgentSpec } from "../spec.ts";

const first = (argument: string) => argument.trim().split(/\s+/)[0] ?? "";
const has = (request: AgentRequest, key: string) => request.screen[key] !== null && request.screen[key] !== undefined;
const selectedKind = (request: AgentRequest): string | undefined => {
  const artifacts = Array.isArray(request.screen.artifacts) ? request.screen.artifacts : [];
  for (const a of artifacts) {
    if (a && typeof a === "object" && !Array.isArray(a) && a.selected === true && typeof a.kind === "string") return a.kind;
  }
  return undefined;
};

/** `model` leaves that only show the model; the rest edit a draft or write. */
const MODEL_VIEWS = new Set(["", "listing", "map", "status", "review", "check", "kinds", "templates", "explain"]);

export const navigator: AgentSpec = {
  name: "navigator",
  purpose: "finds and shows what is already there: artifacts, plots, subjects, jobs",
  commands: [
    "open", "refresh", "select", "runs", "events", "plot", "plotset", "figure", "details", "monitor", "subject",
    "replicate", "residual", "curves", "log", "labels", "window", "model", "result", "jobs", "search", "help",
  ],
  refuse: (proposal) =>
    proposal.command === "model" && !MODEL_VIEWS.has(first(proposal.argument))
      ? `\`model ${first(proposal.argument)}\` edits or writes a model, which the navigator does not propose`
      : undefined,
  instructions:
    "You help the user find and look at what is open: select an artifact, show a plot, move between subjects, read the details pane, open a job's monitor or result. You change nothing: no request, no model edit, no project record. Give the shortest sequence of commands that puts the answer on the screen.",
  route: { question: /\b(show|open|find|where|look|see|view|plot|list|go to|select|what am i|which screen|navigate|help)\b/i },
};

export const diagnostics: AgentSpec = {
  name: "diagnostics",
  purpose: "reads a fit's standing and points at the diagnostics that test it",
  commands: [
    "select", "details", "plot", "residual", "curves", "log", "labels", "window", "subject", "replicate", "monitor",
    "result", "diagnostics", "request", "set", "unset",
  ],
  instructions:
    "You help the user judge a run from MANTRA's own reports: its execution state, artifact state and scientific status, the objective by its name, warnings, failed subjects and their count, and which residual or prediction plot tests the concern. Report what the records say; do not infer a number or a convergence the records do not give. Failed subjects stay in the denominator when you describe a result. You may prepare a diagnostics request; you do not submit it.",
  route: {
    question: /\b(converg\w*|diagnos\w*|residual\w*|cwres|npde|iwres|shrinkage|warning\w*|fail\w*|partial|status|wrong|misfit|bias|outlier\w*|gradient|hessian|singular|trust|reliable)\b/i,
    screen: (request) => ["bundle", "project run"].includes(selectedKind(request) ?? ""),
  },
};

export const request: AgentSpec = {
  name: "request",
  purpose: "prepares an analysis request and follows its job",
  commands: [
    "select", "fit", "simulate", "diagnostics", "evaluate-population", "request", "set", "unset", "submit", "monitor",
    "result", "jobs", "cancel", "sync", "retrieve",
  ],
  instructions:
    "You help the user prepare a fit, simulation, diagnostics run or population evaluation as a request, set its options by their flags, read the request the CLI's dry run resolves, submit it and follow its job. An objective, approximation or estimator is always named and declared by the user's choice: name the one a flag selects, never pick one silently, and never describe one named law's result as an estimate of another. `submit` and `cancel` are consequential: propose them last and say what they start or stop.",
  route: {
    question: /\b(fit|refit|run|rerun|simulat\w*|submit|iteration\w*|optimi[sz]er|objective|option\w*|flag\w*|budget|tolerance|seed|threads?|job|cancel|estimat\w*|sampler|pipeline)\b/i,
    screen: (request) => ["job", "progress stream"].includes(selectedKind(request) ?? ""),
  },
};

export const author: AgentSpec = {
  name: "author",
  purpose: "edits the selected model as a draft, by MANTRA's typed operations",
  commands: ["select", "model", "details"],
  reference: "model-operations",
  refuse: (proposal, request, context) => {
    if (proposal.command !== "model") return undefined;
    if (["patch", "apply"].includes(first(proposal.argument))) {
      return `\`model ${first(proposal.argument)}\` writes raw operations; this agent proposes the typed leaves only`;
    }
    return refuseModelArgument(proposal.argument, request, context?.reference);
  },
  instructions:
    "You help the user change the selected model through the `model` command's typed leaves, each on a draft the workspace compiles. You cannot see the model's contents: where an edit depends on what the model already declares (its parameters, effects, blocks), propose `model listing` first and say what you need from it, rather than guess an id. Propose `model status` or `model check` after edits. A feature the grammar does not have is said to be unsupported; never approximate one with another. `model save` and `model commit` write: propose them last and say so. You do not fit.",
  route: {
    question: /\b(model|parameter\w*|covariate\w*|random effect\w*|omega|eta|residual error|error model|compartment\w*|absorption|elimination|draft|edit|add|remove|change|structur\w*|endpoint\w*|template)\b/i,
    screen: (request) => has(request, "draft") || request.screen.view === "model",
  },
};

export const binding: AgentSpec = {
  name: "binding",
  purpose: "binds a source table to events and checks the records by state",
  commands: ["open", "select", "bind", "events", "plot", "subject", "window", "details"],
  refuse: (proposal) =>
    proposal.command === "plot" && !["observations", "timeline"].includes(first(proposal.argument))
      ? "the binding agent shows records only (`plot observations` or `plot timeline`)"
      : undefined,
  instructions:
    "You help the user bind a CSV to MANTRA events through a binding profile and read the preview: records by state, units, and the source rows behind a problem. Missing, censored, excluded, dose and observed are distinct record states; never merge or drop one to make a binding pass. You do not have the file's path or its subject ids: ask for them, never guess. `bind save` writes the events: propose it last and say so.",
  route: {
    question: /\b(bind\w*|csv|column\w*|dataset|data set|profile|units?|records?|censor\w*|missing|excluded|blq|lloq|dose\w*|import)\b/i,
    screen: (request) => request.screen.view === "events" || request.screen.view === "bind",
  },
};

export const comparison: AgentSpec = {
  name: "comparison",
  purpose: "compares project runs and records a decision the user makes",
  commands: [
    "runs", "search", "select", "mark", "compare", "decide", "figure", "plotset", "export", "details", "project", "report",
  ],
  refuse: (proposal) => {
    if (proposal.command !== "project") return undefined;
    const leaf = first(proposal.argument);
    return ["ls", "show", "runs"].includes(leaf) ? undefined : `\`project ${leaf}\` writes the project, which this agent does not propose`;
  },
  instructions:
    "You help the user compare project runs: mark two, open the comparison, read its estimates, spectrum and subject views, and record a decision. Two runs are compared only as what each is: name each run's objective, and never rank a result of one named law against another's as if they estimated the same quantity. A run that is partial, failed or unconverged is said to be so before any comparison of its numbers. The decision is the user's: propose `decide` only when they state the choice, with their rationale, and say it records a decision in the project.",
  route: {
    question: /\b(compar\w*|versus|vs\.?|better|best|worse|differen\w*|decid\w*|decision|choose|prefer|select between|which run|mark)\b/i,
    screen: (request) => has(request, "comparison") || (Array.isArray(request.screen.marks) && request.screen.marks.length > 0),
  },
};

export const AGENTS: readonly AgentSpec[] = [navigator, diagnostics, request, author, binding, comparison];

export function agentNamed(name: string): AgentSpec | undefined {
  return AGENTS.find((a) => a.name === name);
}
