import { describe, expect, it } from "vite-plus/test";

import { messagesFor } from "../../i18n/messages.ts";
import {
  fileTitleMenuAction,
  fileTitleMenuItems,
  pageFileTitleMenuItems,
} from "./fileTitleMenu.ts";

const m = messagesFor("en");
const actions = {
  copyFile: false,
  editors: ["file-manager", "vscode"] as const,
  revealKind: "finder" as const,
};

describe("Workflows file title menu", () => {
  it("offers Copy path, Open, Reveal and Open with, as apps/web (#51940)", () => {
    expect(fileTitleMenuItems(actions, m).map((item) => item.label)).toEqual([
      "Copy path",
      "Open",
      "Reveal in Finder",
      "Open with",
    ]);
    expect(pageFileTitleMenuItems(actions, m).at(-1)).toMatchObject({ value: "editor:vscode" });
    expect(fileTitleMenuAction("reveal-in-folder", actions)).toEqual({
      _tag: "open",
      editor: "file-manager",
      reveal: true,
    });
    expect(fileTitleMenuAction("editor:vscode", actions)).toEqual({
      _tag: "open",
      editor: "vscode",
      reveal: false,
    });
    expect(fileTitleMenuItems({ copyFile: false, editors: [], revealKind: null }, m)).toHaveLength(
      1,
    );
  });

  it("on desktop, offers Copy file after Copy path, as apps/web", () => {
    const desktop = { ...actions, copyFile: true };
    expect(fileTitleMenuItems(desktop, m).map((item) => item.label)).toEqual([
      "Copy path",
      "Copy file",
      "Open",
      "Reveal in Finder",
      "Open with",
    ]);
    expect(fileTitleMenuAction("copy-file", desktop)).toEqual({ _tag: "copy-file" });
    expect(fileTitleMenuAction("copy-file", actions)).toBeNull();
  });
});
