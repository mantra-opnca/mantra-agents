// Why a tool call did not give its result. Each kind is said by name in the tool's error text, so
// a host never has to guess whether MANTRA refused, the adapter refused, or the two disagree
// about a contract.
export type ToolErrorKind =
  | "refused" // the adapter will not do this: an unknown project, a path outside a root, a disabled tool group
  | "native_error" // `mantra` ran and reported an error
  | "compatibility" // a native document is not the schema version this adapter reads
  | "malformed_native_output" // `mantra` printed something that is not the JSON it promises
  | "limit" // a time or size limit of the adapter
  | "artifact"; // a payload is missing, altered or otherwise not readable as recorded

export class ToolError extends Error {
  constructor(
    readonly kind: ToolErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}
