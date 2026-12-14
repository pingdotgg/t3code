import { expect, it } from "vite-plus/test";

import { mergeRecordingSourceOrder } from "./recordingSourceOrder";

it("keeps the chosen source when its window closes, so the next recording cannot capture another window", () => {
  expect(mergeRecordingSourceOrder(["closed", "a", "also-closed"], ["a", "b"])).toEqual([
    "closed",
    "a",
    "b",
  ]);
});
