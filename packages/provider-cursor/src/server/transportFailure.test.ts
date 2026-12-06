import { describe, expect, it } from "vite-plus/test";

import { CursorTransportFailure } from "./transportFailure.ts";

const diagnostic = "Error: RetriableError: WritableIterable is closed";

function failureFor(chunks: string[]) {
  const reply = new CursorTransportFailure();
  for (const chunk of chunks) reply.push(chunk);
  return reply.failure;
}

describe("CursorTransportFailure", () => {
  it.each([diagnostic, "Something went wrong communicating with the server. Please try again."])(
    "recognizes a terminal diagnostic: %s",
    (message) => {
      expect(failureFor([message])).toBe(message);
      expect(failureFor([...message])).toBe(message);
    },
  );

  it.each(["The error was " + diagnostic])(
    "preserves prose, code and non-transport errors: %s",
    (message) => {
      expect(failureFor([...message])).toBeUndefined();
    },
  );

  it("does not retain a previous failure after new output", () => {
    const reply = new CursorTransportFailure();
    reply.push(diagnostic);
    expect(reply.failure).toBe(diagnostic);
    reply.push("\nRecovered successfully.");
    expect(reply.failure).toBeUndefined();
  });
});
