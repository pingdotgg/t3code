import type { ClientSettings } from "@t3tools/contracts";
import { lazy, Suspense } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import "~/index.css";
import {
  __resetClientSettingsPersistenceForTests,
  updateClientSettings,
} from "~/hooks/useSettings";
import { I18nProvider } from "~/i18n/I18nProvider";
import { initializeI18n } from "~/i18n/initializeI18n";
import { startI18n, whenLocaleReady } from "~/i18n/runtime";
import { ensureLocalApi } from "~/localApi";
import PreviewImageContent from "./PreviewImageContent";

function png(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas.toDataURL("image/png");
}

it("fits the image inside a pane with a fractional width", async () => {
  const host = document.createElement("div");
  host.style.cssText = "display:flex;flex-direction:column;width:500.5px;height:600px";
  await using _screen = await render(
    <PreviewImageContent src={png(1600, 900)} name="wide.png" mimeType="image/png" />,
    { container: host },
  );
  const image = host.querySelector("img")!;
  const padding = 32;

  await vi.waitFor(() => {
    const width = image.getBoundingClientRect().width + padding;
    expect(width).toBeGreaterThan(499.5);
    expect(width).toBeLessThanOrEqual(500.5);
  });
});

it("keeps every zoom control inside a narrow pane", async () => {
  const host = document.createElement("div");
  host.style.cssText =
    "display:flex;flex-direction:column;width:150px;height:400px;overflow:hidden";
  await using _screen = await render(
    <PreviewImageContent src={png(640, 400)} name="photo.png" mimeType="image/png" />,
    { container: host },
  );
  const edge = host.getBoundingClientRect().right;

  await vi.waitFor(() => {
    const buttons = [...host.querySelectorAll("button[aria-label]")].filter(
      (button) => !button.getAttribute("aria-label")!.startsWith("Zoom photo"),
    );
    expect(buttons.length).toBe(4);
    for (const button of buttons) {
      expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(edge);
    }
  });
});

it("cancels the pending image request when the preview closes", async () => {
  const session = cdp();
  const paused = vi.fn<(event: { networkId?: string }) => void>();
  const failed = vi.fn();
  session.on("Fetch.requestPaused", paused);
  session.on("Network.loadingFailed", failed);
  await session.send("Network.enable");
  await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/pending-preview.png" }] });
  try {
    const preview = () => (
      <PreviewImageContent src="/pending-preview.png" name="pending-preview.png" />
    );
    // A render discarded before commit must not keep the same request alive.
    const Pending = lazy(() => Promise.withResolvers<never>().promise);
    await using screen = await render(
      <Suspense fallback={null}>
        {preview()}
        <Pending />
      </Suspense>,
    );
    await screen.rerender(preview());
    await vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(1));
    const requestId = paused.mock.calls[0]![0].networkId;
    expect(requestId).toBeDefined();
    expect(screen.container.querySelector("img")?.complete).toBe(false);
    await screen.unmount();
    await vi.waitFor(() =>
      expect(failed).toHaveBeenCalledWith(expect.objectContaining({ requestId, canceled: true })),
    );
  } finally {
    session.off("Fetch.requestPaused", paused);
    session.off("Network.loadingFailed", failed);
    await session.send("Fetch.disable");
    await session.send("Network.disable");
  }
});

it("keeps a cached image out of view until it is fitted", async () => {
  const src = png(1600, 900);
  const host = document.createElement("div");
  host.style.cssText = "display:flex;flex-direction:column;width:500px;height:600px";
  const image = () => host.querySelector("img");
  await using screen = await render(
    <PreviewImageContent key="first" src={src} name="wide.png" mimeType="image/png" />,
    { container: host },
  );
  await vi.waitFor(() => expect(image()?.getBoundingClientRect().width).toBeGreaterThan(400));

  // A new key remounts the preview, as a new file revision does. The cached image has its natural
  // size on insertion, and the observer measures it before the load event can fit it.
  let insertedWidth: number | undefined;
  const mounts = new MutationObserver(() => {
    insertedWidth ??= image()?.getBoundingClientRect().width;
  });
  mounts.observe(host, { childList: true, subtree: true });
  await screen.rerender(
    <PreviewImageContent key="second" src={src} name="wide.png" mimeType="image/png" />,
  );
  mounts.disconnect();

  expect(insertedWidth).toBeLessThanOrEqual(500);
  await vi.waitFor(() => expect(image()?.getBoundingClientRect().width).toBeGreaterThan(400));
});

it("groups the image size in the app language, not the browser's", async () => {
  const { persistence } = ensureLocalApi();
  let savedSettings: ClientSettings | null = null;
  using _readSettings = vi
    .spyOn(persistence, "getClientSettings")
    .mockImplementation(async () => savedSettings);
  using _writeSettings = vi
    .spyOn(persistence, "setClientSettings")
    .mockImplementation(async (settings) => {
      savedSettings = settings;
    });
  __resetClientSettingsPersistenceForTests();
  const setLanguage = async (language: string) => {
    await act(async () => {
      await updateClientSettings({ language });
      await whenLocaleReady();
    });
  };
  try {
    startI18n();
    await setLanguage("de");
    const host = document.createElement("div");
    host.style.cssText = "display:flex;flex-direction:column;width:500px;height:600px";
    await using _screen = await render(
      <I18nProvider>
        <PreviewImageContent src={png(1600, 900)} name="wide.png" mimeType="image/png" />
      </I18nProvider>,
      { container: host },
    );
    await vi.waitFor(() => expect(host.textContent).toContain("1.600 × 900"));
  } finally {
    await setLanguage("en");
    __resetClientSettingsPersistenceForTests();
    // Restore the GT fallback locale for tests that render without an I18nProvider.
    initializeI18n(() => {});
  }
});

it("zooms the image on a trackpad pinch instead of the whole app", async () => {
  const host = document.createElement("div");
  host.style.cssText = "display:flex;flex-direction:column;width:500px;height:600px";
  await using screen = await render(
    <PreviewImageContent src={png(1600, 900)} name="wide.png" mimeType="image/png" />,
    { container: host },
  );
  const image = host.querySelector("img")!;
  await vi.waitFor(() => expect(image.getBoundingClientRect().width).toBeCloseTo(468));
  await expect.element(screen.getByText("29%")).toBeVisible();

  // A desktop thread pop-out creates wheel events in its own window, not this one.
  const popOut = document.createElement("iframe");
  document.body.append(popOut);
  const PopOutWheelEvent = (popOut.contentWindow as Window & typeof globalThis).WheelEvent;
  const scroll = new PopOutWheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true });
  image.dispatchEvent(scroll);
  expect(scroll.defaultPrevented).toBe(false);

  // Chromium and Electron send a pinch as a ctrl wheel; events before a render must compound.
  for (let step = 0; step < 2; step++) {
    const pinch = new PopOutWheelEvent("wheel", {
      deltaY: -25,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    image.dispatchEvent(pinch);
    expect(pinch.defaultPrevented).toBe(true);
  }
  await vi.waitFor(() =>
    expect(image.getBoundingClientRect().width).toBeCloseTo(468 * Math.E ** 0.5, 0),
  );
  popOut.remove();

  // Safari sends gesture events with a cumulative scale.
  const before = image.getBoundingClientRect().width;
  for (const [type, scale] of [
    ["gesturestart", 1],
    ["gesturechange", 0.5],
  ] as const) {
    const gesture = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(gesture, { scale });
    image.dispatchEvent(gesture);
    expect(gesture.defaultPrevented).toBe(true);
  }
  await vi.waitFor(() => expect(image.getBoundingClientRect().width).toBeLessThan(before));
});

it("keeps a fit below the manual minimum when pinching out", async () => {
  const host = document.createElement("div");
  host.style.cssText = "display:flex;flex-direction:column;width:500px;height:600px";
  await using screen = await render(
    <PreviewImageContent src={png(20000, 100)} name="strip.png" mimeType="image/png" />,
    { container: host },
  );
  const image = host.querySelector("img")!;
  await vi.waitFor(() => expect(image.getBoundingClientRect().width).toBeCloseTo(468));

  await expect.element(screen.getByText("2%")).toBeVisible();

  // Pinching out must leave the 2% fit alone, so pinching back in lands on 5%, not on 5% × e^0.25.
  for (const deltaY of [25, -25]) {
    image.dispatchEvent(
      new WheelEvent("wheel", { deltaY, ctrlKey: true, bubbles: true, cancelable: true }),
    );
  }
  await expect.element(screen.getByText("5%")).toBeVisible();
  expect(image.getBoundingClientRect().width).toBeCloseTo(1000);
});
