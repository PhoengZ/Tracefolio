export class TracefolioError extends Error {
  readonly code: string;
  readonly safeMessage: string;
  readonly exitCode: number;

  constructor(
    code: string,
    safeMessage = "Operation could not be completed.",
    exitCode = 2,
  ) {
    super(`${code}: ${safeMessage}`);
    this.name = "TracefolioError";
    this.code = code;
    this.safeMessage = safeMessage;
    this.exitCode = exitCode;
  }
}
