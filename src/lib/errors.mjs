// The error the application answers with: an HTTP status, a code and a message for the person. Kept apart from the
// database module so that the calculation code using it also runs in a browser (the public interest calculator).
export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status; this.code = code; this.details = details;
  }
}
