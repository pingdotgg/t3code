import type { PasteEventPayload } from "expo-paste-input";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import {
  type PastedImages,
  pastedImageCount,
  pastedImageUris,
  useNativePaste,
} from "./useNativePaste";

function setup() {
  const root = createRoot(document.createElement("div"));
  const pastes: PastedImages[] = [];
  let paste: (payload: PasteEventPayload) => void;
  function Probe() {
    paste = useNativePaste((pasted) => pastes.push(pasted));
    return null;
  }
  act(() => root.render(<Probe />));
  return { pastes, paste: paste!, unmount: () => act(() => root.unmount()) };
}

it("reports an Android paste when it is accepted and delivers its images to that paste", async () => {
  const state = setup();
  state.paste({ type: "pending", delta: 2 });
  // Whatever the user does from here on, the paste already belongs to its draft and selection.
  expect(state.pastes.map(pastedImageCount)).toEqual([2]);
  state.paste({ type: "images", uris: ["file:///a.png", "file:///b.png"] });
  state.paste({ type: "pending", delta: -2 });
  expect(state.pastes).toHaveLength(1);
  expect(await pastedImageUris(state.pastes[0]!)).toEqual(["file:///a.png", "file:///b.png"]);
  state.unmount();
});

it("settles a paste that failed and one whose view went away, with no images", async () => {
  const state = setup();
  state.paste({ type: "pending", delta: 1 });
  state.paste({ type: "unsupported" });
  state.paste({ type: "pending", delta: -1 });
  state.paste({ type: "pending", delta: 3 });
  state.unmount();
  expect(await Promise.all(state.pastes.map(pastedImageUris))).toEqual([[], []]);
});

it("passes through images that were never staged", () => {
  const state = setup();
  state.paste({ type: "images", uris: ["file:///a.png"] });
  expect(state.pastes).toEqual([["file:///a.png"]]);
  state.unmount();
});
