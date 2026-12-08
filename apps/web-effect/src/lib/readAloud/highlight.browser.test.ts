import { createReadAloudController } from "@t3tools/client-runtime/read-aloud";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { createReadAloudHighlight } from "./highlight.ts";

it("read-aloud highlight styles apply only while a reply is read, as apps/web (#50489)", async () => {
  const controller = createReadAloudController(() => new Promise(() => {}));
  const highlight = createReadAloudHighlight(controller);
  const element = document.createElement("div");
  element.textContent = "A reply to read.";
  document.body.append(element);
  const unregister = highlight.root("reply", element);
  const marked = () => document.documentElement.hasAttribute("data-read-aloud-highlights");

  expect(marked()).toBe(false);
  void controller.start("reply", "A reply to read.", {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "system",
  });
  await expect.poll(marked).toBe(true);
  controller.stop();
  expect(marked()).toBe(false);

  unregister();
  element.remove();
});
