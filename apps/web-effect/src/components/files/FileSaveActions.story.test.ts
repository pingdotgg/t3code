import * as Story from "effect/ui/testing/Story";
import { assert, it } from "@effect/vitest";

import {
  FileActionError,
  FileSaveActionsMessage,
  FileSaveActionsNoDeps,
  SaveFile,
} from "./FileSaveActions.ts";

const file = { threadId: null, cwd: "/repo", relativePath: "docs/guide.pdf" };

it("Save file downloads the file once, and a failure ends the wait", () => {
  const s = Story.start(FileSaveActionsNoDeps, { ...file, copyUrl: null });
  s.send(FileSaveActionsMessage.PressedSave())
    .expectExact(SaveFile)
    // A second press while the file is being prepared starts nothing.
    .send(FileSaveActionsMessage.PressedSave())
    .fail(SaveFile, new FileActionError({ reason: null }));
  assert.strictEqual(s.current.model.saving, false);
});
