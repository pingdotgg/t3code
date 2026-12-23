import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { PreviewAnnotationPayload, ProjectScript, ScopedThreadRef } from "@t3tools/contracts";
import { useLayoutEffect } from "react";
import { create } from "zustand";

import type { ComposerImageAttachment } from "~/composerDraftStore";
import type { ComposerHandleRef } from "~/composerHandleContext";
import { createPopoutContainer, preparePopoutDocument } from "~/threadPopoutStore";

interface BrowserPopoutSource {
  readonly key: string;
  readonly threadRef: ScopedThreadRef;
  readonly tabId: string;
  readonly floatHost: ScopedThreadRef;
}

export interface BrowserPopout extends BrowserPopoutSource {
  readonly name: string;
  readonly window: Window;
  readonly content: HTMLElement;
  readonly popups: HTMLElement;
  readonly close: () => void;
  readonly reveal: () => void;
  readonly mirror: ReturnType<typeof createMirror>;
  readonly watchVideo?: () => Promise<void>;
}

// Draw only when the interactive viewer paints. A second stream would compete for control.
function createMirror() {
  let frame: HTMLCanvasElement | null = null;
  let stopVideo: (() => void) | null = null;
  const canvases = new Set<HTMLCanvasElement>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const draw = (canvas: HTMLCanvasElement) => {
    if (!frame || canvas.ownerDocument.hidden) return;
    if (canvas.width !== frame.width) canvas.width = frame.width;
    if (canvas.height !== frame.height) canvas.height = frame.height;
    canvas.getContext("2d")?.drawImage(frame, 0, 0);
  };
  return {
    paint(source: HTMLCanvasElement) {
      frame = source;
      for (const canvas of canvases) draw(canvas);
    },
    attach(canvas: HTMLCanvasElement) {
      const doc = canvas.ownerDocument;
      const changed = () => {
        draw(canvas);
        notify();
      };
      canvases.add(canvas);
      doc.addEventListener("visibilitychange", changed);
      changed();
      return () => {
        doc.removeEventListener("visibilitychange", changed);
        canvases.delete(canvas);
        notify();
      };
    },
    visible: () =>
      stopVideo !== null || [...canvases].some((canvas) => !canvas.ownerDocument.hidden),
    // Browsers with video-only PiP can still pin the page above the interactive window.
    async watchVideo() {
      if (stopVideo) return;
      if (!frame) throw new Error("The preview has no frame to show.");
      const element = frame.ownerDocument.createElement("video");
      element.className = "sr-only";
      element.muted = true;
      element.playsInline = true;
      frame.ownerDocument.body.append(element);
      const stream = frame.captureStream();
      element.srcObject = stream;
      const stop = () => {
        if (stopVideo !== stop) return;
        stopVideo = null;
        for (const track of stream.getTracks()) track.stop();
        element.srcObject = null;
        element.remove();
        notify();
      };
      stopVideo = stop;
      notify();
      element.addEventListener("leavepictureinpicture", stop, { once: true });
      element.addEventListener("webkitpresentationmodechanged", () => {
        if ((element as WebKitVideo).webkitPresentationMode !== "picture-in-picture") stop();
      });
      try {
        // Static pages won't otherwise produce a frame after capture starts.
        frame.getContext("2d")?.drawImage(frame, 0, 0);
        await element.play();
        if (element.ownerDocument.pictureInPictureEnabled && element.requestPictureInPicture) {
          await element.requestPictureInPicture();
        } else {
          (element as WebKitVideo).webkitSetPresentationMode?.("picture-in-picture");
        }
      } catch (error) {
        stop();
        throw error;
      }
    },
    dispose() {
      stopVideo?.();
      frame = null;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

interface WebKitVideo extends HTMLVideoElement {
  webkitPresentationMode?: string;
  webkitSetPresentationMode?: (mode: string) => void;
}

interface DocumentPiP {
  readonly window: Window | null;
  readonly requestWindow: (options: {
    width: number;
    height: number;
    preferInitialWindowPlacement: boolean;
  }) => Promise<Window>;
}

export const useBrowserPopouts = create<readonly BrowserPopout[]>(() => []);

interface BrowserChat {
  readonly composer: ComposerHandleRef;
  readonly scripts: ReadonlyArray<ProjectScript>;
  readonly onSendAnnotation: (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => void;
}

export const useBrowserPopoutChats = create<ReadonlyMap<string, BrowserChat>>(() => new Map());

export function useBindBrowserPopoutChat(threadRef: ScopedThreadRef | null, chat: BrowserChat) {
  const key = threadRef && scopedThreadKey(threadRef);
  const open = useBrowserPopouts((windows) =>
    windows.some((popout) => scopedThreadKey(popout.threadRef) === key),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register this chat's composer only while its thread is mounted, since the pop-out can outlive it
  useLayoutEffect(() => {
    if (!open || !key) return;
    useBrowserPopoutChats.setState((chats) => new Map(chats).set(key, chat), true);
    return () => {
      useBrowserPopoutChats.setState((chats) => {
        if (chats.get(key) !== chat) return chats;
        const next = new Map(chats);
        next.delete(key);
        return next;
      }, true);
    };
  }, [chat, key, open]);
}

const opening = new Map<string, string>();
let nextWindow = 0;

export function useBrowserPopout(runtimeTabId: string | null) {
  return useBrowserPopouts((windows) => windows.find((entry) => entry.key === runtimeTabId));
}

export function closeAllBrowserPopouts() {
  opening.clear();
  for (const popout of useBrowserPopouts.getState()) popout.close();
}

export async function openBrowserPopout(source: BrowserPopoutSource, owner: Window) {
  const { key } = source;
  const existing = useBrowserPopouts.getState().find((entry) => entry.key === key);
  if (existing) return existing.reveal();
  if (opening.has(key)) return;
  const name = `t3-browser-popout:${++nextWindow}`;
  opening.set(key, name);
  try {
    const bridge = window.desktopBridge;
    const opener = bridge ? window : owner;
    const width = Math.min(1200, Math.round(opener.screen.availWidth * 0.9));
    const height = Math.min(800, Math.round(opener.screen.availHeight * 0.9));
    const pip = (opener as Window & { documentPictureInPicture?: DocumentPiP })
      .documentPictureInPicture;
    let child: Window | null = null;
    if (bridge) {
      await bridge.allowThreadPopout(name);
    } else if (pip && !pip.window && opener === opener.top) {
      // Only one Document PiP can be open. Leave an existing one alone.
      child = await pip
        .requestWindow({ width, height, preferInitialWindowPlacement: true })
        .catch(() => null);
    }
    if (opening.get(key) !== name) {
      child?.close();
      return;
    }
    const view =
      child ??
      opener.open("about:blank", bridge ? name : "_blank", `popup,width=${width},height=${height}`);
    if (!view || view.closed) throw new Error("Could not open the browser window.");
    const stopMirroring = preparePopoutDocument(view.document);
    const mirror = createMirror();
    const videoOnly =
      !bridge &&
      !child &&
      !pip &&
      typeof HTMLCanvasElement.prototype.captureStream === "function" &&
      (view.document.pictureInPictureEnabled ||
        typeof (HTMLVideoElement.prototype as WebKitVideo).webkitSetPresentationMode ===
          "function");
    const close = () => {
      view.removeEventListener("pagehide", close);
      window.removeEventListener("pagehide", close);
      mirror.dispose();
      stopMirroring();
      useBrowserPopouts.setState(
        (windows) => windows.filter((entry) => entry.window !== view),
        true,
      );
      view.close();
    };
    view.addEventListener("pagehide", close);
    window.addEventListener("pagehide", close);
    const popout: BrowserPopout = {
      ...source,
      name,
      window: view,
      content: createPopoutContainer(view.document),
      popups: createPopoutContainer(view.document),
      mirror,
      ...(videoOnly ? { watchVideo: mirror.watchVideo } : {}),
      close,
      reveal: () => {
        if (bridge) void bridge.revealThreadPopout(name);
        else view.focus();
      },
    };
    useBrowserPopouts.setState((windows) => [...windows, popout], true);
  } finally {
    if (opening.get(key) === name) opening.delete(key);
  }
}
