/**
 * A domain error carries a stable machine-readable `code` in addition to a
 * human-readable message.  Callers may use the code for routing / tests while
 * the message remains safe to show to an operator.
 */
export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
}

export function fail(code, message, details = {}) {
  throw new DomainError(code, message, details);
}
