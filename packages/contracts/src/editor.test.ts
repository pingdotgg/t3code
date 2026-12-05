import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { LaunchEditorInput } from "./editor.ts";

const decodeLaunchEditorInput = Schema.decodeSync(LaunchEditorInput);

describe("LaunchEditorInput", () => {
  it("keeps spaces at the ends of the path", () => {
    const cwd = "/repo/ notes.txt ";
    expect(decodeLaunchEditorInput({ cwd, editor: "cursor" }).cwd).toBe(cwd);
  });
});
