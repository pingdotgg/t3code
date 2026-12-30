/** The huddle's mini window. It is a view of this page's huddle, which goes on without it. */
import { create } from "zustand";

import { trackPenPresses } from "~/lib/pressPointer";
import {
  createPopoutContainer,
  makeNodesWithThisDocument,
  mirrorDocumentStyles,
  stylesLoaded,
} from "~/threadPopoutStore";
import { huddleCall } from "./pingHuddleClient";

interface HuddleWindow {
  /** Null where it is a browser's picture-in-picture window. */
  readonly name: string | null;
  readonly window: Window;
  readonly content: HTMLElement;
  readonly popups: HTMLElement;
}

interface DocumentPictureInPicture {
  requestWindow(options: { width: number; height: number }): Promise<Window>;
}

export const useHuddleWindow = create<{ readonly open: HuddleWindow | null }>(() => ({
  open: null,
}));

const pictureInPicture = (): DocumentPictureInPicture | undefined =>
  (window as Window & { documentPictureInPicture?: DocumentPictureInPicture })
    .documentPictureInPicture;

export const canOpenHuddleWindow = () =>
  window.desktopBridge !== undefined || pictureInPicture() !== undefined;

let opened = 0;
let isOpening = false;

async function createWindow(): Promise<Pick<HuddleWindow, "name" | "window"> | null> {
  const desktop = window.desktopBridge;
  if (!desktop) {
    const child = await pictureInPicture()?.requestWindow({ width: 340, height: 420 });
    return child ? { name: null, window: child } : null;
  }
  // A name that was used before could find the window that is just closing.
  const name = `t3-huddle:${(opened += 1)}`;
  await desktop.allowThreadPopout(name);
  const child = window.open("about:blank", name, "popup");
  return child && { name, window: child };
}

/** False when the window couldn't be made. */
export async function openHuddleWindow(): Promise<boolean> {
  if (isOpening || useHuddleWindow.getState().open) return true;
  isOpening = true;
  const created = await createWindow().catch(() => null);
  if (!created) {
    isOpening = false;
    return false;
  }
  const { document: child } = created.window;
  makeNodesWithThisDocument(child);
  trackPenPresses(child);
  const stopMirroringStyles = mirrorDocumentStyles(child);
  created.window.addEventListener("pagehide", () => {
    isOpening = false;
    stopMirroringStyles();
    useHuddleWindow.setState((state) =>
      state.open?.window === created.window ? { open: null } : state,
    );
  });
  await stylesLoaded(child);
  isOpening = false;
  if (created.window.closed || !huddleCall.getState().call) {
    created.window.close();
    return true;
  }
  useHuddleWindow.setState({
    open: {
      ...created,
      content: createPopoutContainer(child),
      popups: createPopoutContainer(child),
    },
  });
  return true;
}

export function closeHuddleWindow(): void {
  useHuddleWindow.getState().open?.window.close();
}

huddleCall.subscribe(() => {
  if (!huddleCall.getState().call) closeHuddleWindow();
});

/** Shows the app's main window, for what the small one has no room for. */
export function revealMainWindow(): void {
  window.focus();
  void window.desktopBridge?.revealWindow().catch(() => undefined);
}
