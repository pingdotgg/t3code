import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";

import { atomCommandFailureMessage, squashAtomCommandFailure } from "../state/runtime.ts";
import { thrownErrorMessage } from "./translatable.ts";

const decodeDefect = Schema.decodeUnknownSync(Schema.Defect());

describe("thrownErrorMessage", () => {
  it("shows the text of a string defect that came back over RPC", () => {
    const defect = decodeDefect(
      "RPC contract is registered but unavailable in the control plane: projectClone.start",
    );
    const error = squashAtomCommandFailure({ cause: Cause.die(defect) });

    expect(thrownErrorMessage(error)).toBe(
      "RPC contract is registered but unavailable in the control plane: projectClone.start",
    );
  });
});

describe("atomCommandFailureMessage", () => {
  class RefusedError extends Schema.TaggedError<RefusedError>()("RefusedError", {
    message: Schema.String,
  }) {}

  it("shows a tagged error's message without its class name", () => {
    const cause = Cause.fail(new RefusedError({ message: "The peer refused." }));

    expect(String(squashAtomCommandFailure({ cause }))).toBe("RefusedError: The peer refused.");
    expect(atomCommandFailureMessage({ cause })).toBe("The peer refused.");
  });

  it("falls back to the error's text when it has no message", () => {
    expect(atomCommandFailureMessage({ cause: Cause.fail(42) })).toBe("42");
  });
});
