// Amego business error (non-zero code or HTTP failure). Never carries secrets.

/** Amego business error: thrown on non-zero `code` or an HTTP failure. */
export class AmegoError extends Error {
  readonly code: number;
  readonly msg: string;
  readonly rawJson: unknown;
  constructor(code: number, msg: string, rawJson: unknown) {
    super(`Amego error ${code}: ${msg}`);
    this.name = "AmegoError";
    this.code = code;
    this.msg = msg;
    this.rawJson = rawJson;
  }
}
