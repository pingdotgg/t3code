import type { LanGroupAttachmentId, LanGroupId, LanGroupMemberId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { EMPTY_COMPOSER_DRAFT, readComposerDraft, writeComposerDraft } from "./composerDraft";

const GROUP = "group-export" as LanGroupId;
const OTHER = "group-other" as LanGroupId;

const storage = () => ({ [Symbol.dispose]: () => localStorage.clear() });

describe("composer drafts", () => {
  it("keeps each group's unsent text, @s and files apart, and forgets an empty one", () => {
    using _storage = storage();
    const draft = {
      text: "@李四 看一下 ",
      picked: [
        {
          start: 0,
          end: 3,
          label: "李四",
          mention: { type: "member" as const, memberId: "li" as LanGroupMemberId },
        },
      ],
      attachments: [
        { id: "a1" as LanGroupAttachmentId, name: "报错.png", mimeType: "image/png", bytes: 10 },
      ],
    };
    writeComposerDraft(GROUP, draft);
    expect(readComposerDraft(GROUP)).toEqual(draft);
    expect(readComposerDraft(OTHER)).toEqual(EMPTY_COMPOSER_DRAFT);
    writeComposerDraft(GROUP, EMPTY_COMPOSER_DRAFT);
    expect(localStorage.length).toBe(0);
  });

  it("starts empty when what is stored cannot be read", () => {
    using _storage = storage();
    localStorage.setItem(`t3.lanGroup.draft.${GROUP}`, "{not json");
    expect(readComposerDraft(GROUP)).toEqual(EMPTY_COMPOSER_DRAFT);
  });
});
