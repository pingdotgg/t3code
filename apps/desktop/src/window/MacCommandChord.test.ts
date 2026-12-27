import type { Input, WebContents } from "electron";
import { expect, it } from "vite-plus/test";

import { takeMacCommandChord, trackMacCommandChord } from "./MacCommandChord.ts";

it("hands out the key pressed under Command once Command is released, and only once", () => {
  let send = (_input: Partial<Input>): void => undefined;
  trackMacCommandChord({
    on: (_: string, listener: (event: unknown, input: Partial<Input>) => void) => {
      send = (input) => listener(undefined, input);
    },
  } as unknown as WebContents);
  const down = (key: string, code: string, meta: boolean) =>
    send({ type: "keyDown", key, code, meta, shift: false, control: false, alt: false });
  const commandUp = (meta = false) => send({ type: "keyUp", key: "Meta", code: "MetaLeft", meta });

  down("Meta", "MetaLeft", true);
  down("e", "KeyE", true);
  expect(takeMacCommandChord()).toBeNull();
  // The other Command key is still held.
  commandUp(true);
  expect(takeMacCommandChord()).toBeNull();
  commandUp();
  expect(takeMacCommandChord()).toMatchObject({ key: "e", code: "KeyE" });
  expect(takeMacCommandChord()).toBeNull();

  // A chord from an earlier Command press is not this one's.
  down("Meta", "MetaLeft", true);
  down("c", "KeyC", true);
  commandUp();
  down("Meta", "MetaLeft", true);
  commandUp();
  expect(takeMacCommandChord()).toBeNull();
});
