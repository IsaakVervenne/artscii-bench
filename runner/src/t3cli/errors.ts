// What can go wrong when the runner talks to T3, sorted by what the job should do about it. The run-job driver
// releases a job on a thrown error, fails it at once on one marked `permanent` (T3CliError), and fails it when
// `find` returns null for a reported thread, so the adapter must never turn "T3 is not answering" into "the
// thread is gone", nor into a T3CliError.

/** T3 is closed, starting, or the CLI could not run: try again later, never fail the job for good. */
export class T3NotReadyError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'T3NotReadyError';
  }
}

/** T3 answered and says the thread does not exist (`is no longer available`). */
export class ThreadGoneError extends Error {
  readonly threadId: string;
  constructor(threadId: string, message: string) {
    super(message);
    this.name = 'ThreadGoneError';
    this.threadId = threadId;
  }
}

/**
 * The CLI ran and refused the command, or printed something this version of ArtSCII cannot read. The same
 * command fails the same way next time, so the driver fails the job instead of retrying it.
 */
export class T3CliError extends Error {
  readonly permanent = true;
  readonly exitCode: number | null;
  readonly stderr: string;
  constructor(message: string, exitCode: number | null, stderr: string) {
    super(message);
    this.name = 'T3CliError';
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}
