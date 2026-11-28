import { FilesystemCreateDirectoryError } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { squashAtomCommandFailure } from "../state/runtime.ts";
import { errorDisplayMessage, errorI18nMessage, thrownErrorMessage } from "./translatable.ts";

const decodeDefect = Schema.decodeUnknownSync(Schema.Defect());
const decodeCreateDirectoryError = Schema.decodeSync(FilesystemCreateDirectoryError);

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

it("localizes a directory creation error decoded from RPC", () => {
  const error = decodeCreateDirectoryError({
    _tag: "FilesystemCreateDirectoryError",
    failure: "already_exists",
    message: "Failed to create the folder.",
  });

  expect(errorI18nMessage(error)).toEqual([msg("A file or folder with that name already exists.")]);
  expect(errorDisplayMessage(error)).toBe("A file or folder with that name already exists.");
  expect(thrownErrorMessage(error)).toBe(errorDisplayMessage(error));
});
