import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";

import { PreviewImageMessage, PreviewImageNoDeps } from "./PreviewImage.ts";

it("zoom steps from the fitted scale and stops at 800 %", () => {
  const s = Story.start(PreviewImageNoDeps, { src: "/logo.png", name: "logo.png" });
  // A 1000×500 image in a 532×282 pane fits at half size, inside the pane's 32 px padding.
  s.send(PreviewImageMessage.MeasuredViewport({ size: { width: 532, height: 282 } }))
    .send(PreviewImageMessage.LoadedImage({ size: { width: 1000, height: 500 } }))
    .send(PreviewImageMessage.PressedZoomIn());
  assert.strictEqual(s.current.model.zoom, 0.625);
  s.send(PreviewImageMessage.PressedActualSize());
  for (let press = 0; press < 12; press += 1) s.send(PreviewImageMessage.PressedZoomIn());
  assert.strictEqual(s.current.model.zoom, 8);
  s.send(PreviewImageMessage.PressedFit());
  assert.strictEqual(s.current.model.zoom, null);
});
