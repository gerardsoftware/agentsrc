// oxlint-disable max-classes-per-file -- The error classes are one concept: how a command fails.

/** Invalid usage or an invalid manifest. The CLI exits with code 2. */
export class UsageError extends Error {
  override name = "UsageError";
  readonly exitCode = 2;
}

/** Crust skips error reporting for AbortError. A cancelled prompt still needs a message. */
export class PromptCancelledError extends Error {
  override name = "PromptCancelledError";
  readonly exitCode = 130;
}

/** A valid request that could not be completed. The CLI exits with code 1. */
export class OperationError extends Error {
  override name = "OperationError";
}

/** The command already printed its failure, or returned it as structured output. */
export class ReportedError extends OperationError {
  override name = "ReportedError";
}
