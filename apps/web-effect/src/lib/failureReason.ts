/**
 * What a wrapped failure's underlying error says: the server's or connection's own text, which
 * the UI shows. Error messages stay built from their attributes; only display reads the cause.
 */
export function failureReason(cause: unknown): string {
  if (typeof cause === "string") return cause;
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = cause.message;
    if (typeof message === "string" && message.trim().length > 0) return message;
  }
  return String(cause);
}
