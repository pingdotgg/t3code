import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { LaunchEditorInput } from "./editor.ts";

const decodeLaunchEditorInput = Schema.decodeSync(LaunchEditorInput);

describe("LaunchEditorInput", () => {
  it.each(["/repo/ notes.txt ", "/repo/   "])("keeps the exact path %j", (cwd) => {
    expect(decodeLaunchEditorInput({ cwd, editor: "cursor" }).cwd).toBe(cwd);
  });

  it("rejects an empty path", () => {
    expect(() => decodeLaunchEditorInput({ cwd: "", editor: "cursor" })).toThrow();
  });
});
