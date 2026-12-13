import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { GitRunStackedActionInput } from "./git.ts";

const decodeInput = Schema.decodeSync(GitRunStackedActionInput);
const encodeInput = Schema.encodeSync(GitRunStackedActionInput);

describe("GitRunStackedActionInput", () => {
  it("keeps a push remote name exactly as Git lists it", () => {
    // Git accepts a remote ending in a non-breaking space; trimming it names another remote.
    const pushRemote = "fork\u00a0";
    const input = decodeInput({
      actionId: "action-1",
      cwd: "/repo",
      action: "commit_push",
      pushRemote,
    });

    expect(input.pushRemote).toBe(pushRemote);
    expect(encodeInput(input).pushRemote).toBe(pushRemote);
  });
});
