import { describe, expect, it } from "vite-plus/test";

import { messagesFor } from "../../i18n/messages.ts";
import {
  fileTitleMenuAction,
  fileTitleMenuItems,
  pageFileTitleMenuItems,
} from "./fileTitleMenu.ts";

const m = messagesFor("en");
const actions = { editors: ["file-manager", "vscode"] as const, revealKind: "finder" as const };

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
    expect(fileTitleMenuItems({ editors: [], revealKind: null }, m)).toHaveLength(1);
  });
});
