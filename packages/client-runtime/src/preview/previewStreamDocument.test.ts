import { expect, it } from "vite-plus/test";
import { previewStreamMessage } from "./previewStreamDocument.ts";

it("accepts native messages only from the current preview document", () => {
  const message = { type: "canvasDesign", boardId: "board" };
  const body = JSON.stringify(message);
  expect(previewStreamMessage("current" + body, "current")).toEqual(message);
  for (const input of [body, "previous" + body, "current{", "currentnull", "current[]"])
    expect(previewStreamMessage(input, "current")).toBeNull();
  expect(previewStreamMessage(body, "")).toBeNull();
});
