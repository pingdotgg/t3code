import { assert, it } from "@effect/vitest";
import { Story } from "effect/ui/testing";

import { StoredSidebarWidth } from "../sidebar/sidebarStored.ts";
import { SidebarRowLayoutMessage, SidebarRowLayoutSettings } from "./SidebarRowLayoutSettings.ts";

const props = { stored: {}, environmentLabel: "Laptop", driver: "codex", dark: false };

it("a click on a sample thread selects it, a second clears it, and reopening starts clear", () => {
  const s = Story.start(SidebarRowLayoutSettings, props).shared(StoredSidebarWidth, 256);
  s.send(SidebarRowLayoutMessage.PressedCustomize());
  s.send(SidebarRowLayoutMessage.PressedSample({ id: "preview-thread-1" }));
  assert.strictEqual(s.model.selected, "preview-thread-1");
  s.send(SidebarRowLayoutMessage.PressedSample({ id: "preview-thread-2" }));
  assert.strictEqual(s.model.selected, "preview-thread-2");
  s.send(SidebarRowLayoutMessage.PressedSample({ id: "preview-thread-2" }));
  assert.strictEqual(s.model.selected, null);
  s.send(SidebarRowLayoutMessage.PressedSample({ id: "preview-thread-0" }))
    .send(SidebarRowLayoutMessage.PressedDone())
    .send(SidebarRowLayoutMessage.PressedCustomize());
  assert.strictEqual(s.model.selected, null);
});
