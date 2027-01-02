import type { PasteEventPayload } from "expo-paste-input";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { useNativePaste } from "./useNativePaste";

function setup() {
  const root = createRoot(document.createElement("div"));
  const log: string[] = [];
  let pending = 0;
  let paste: (payload: PasteEventPayload) => void;
  function Probe() {
    paste = useNativePaste(
      (uris) => log.push(`images ${uris.length} while ${pending} pending`),
      (count) => {
        pending += count;
        return () => {
          pending -= count;
        };
      },
    );
    return null;
  }
  act(() => root.render(<Probe />));
  return { log, paste: paste!, pending: () => pending, unmount: () => act(() => root.unmount()) };
}

it("keeps a paste pending from the moment Android accepts it until its images arrive", () => {
  const state = setup();
  state.paste({ type: "pending", delta: 2 });
  // A send tapped here, while the images are still being staged, must see the paste.
  expect(state.pending()).toBe(2);
  state.paste({ type: "images", uris: ["file:///a.png", "file:///b.png"] });
  state.paste({ type: "pending", delta: -2 });
  expect(state.log).toEqual(["images 2 while 2 pending"]);
  expect(state.pending()).toBe(0);
  state.unmount();
});

it("settles a paste whose view went away before staging ended, and one that failed", () => {
  const state = setup();
  state.paste({ type: "pending", delta: 1 });
  state.paste({ type: "unsupported" });
  state.paste({ type: "pending", delta: -1 });
  expect(state.pending()).toBe(0);
  state.paste({ type: "pending", delta: 3 });
  state.unmount();
  expect(state.pending()).toBe(0);
});
