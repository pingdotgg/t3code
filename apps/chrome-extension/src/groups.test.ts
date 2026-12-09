import { describe, expect, it } from "vite-plus/test";

import {
  ANY_CHAT,
  GROUP_COLORS,
  groupColor,
  groupTitle,
  groupsOf,
  mayUse,
  newGroupRecord,
  recentChats,
  renamed,
  sawChat,
  withGroup,
  withoutGroup,
} from "./groups.ts";

const registry = withGroup(
  withGroup(withGroup({}, 11, newGroupRecord("chat-a", "Fix checkout bug")), 12, {
    ...newGroupRecord("chat-b", "Flights to Goa"),
  }),
  13,
  newGroupRecord(ANY_CHAT, ""),
);

describe("tab group ownership", () => {
  it("lets a chat use its own group and the group shared with every chat", () => {
    expect(mayUse(registry, 11, "chat-a")).toBe(true);
    expect(mayUse(registry, 13, "chat-a")).toBe(true);
    expect(mayUse(registry, 13, "chat-b")).toBe(true);
  });

  it("refuses another chat's group, ungrouped tabs and groups T3 Code did not make", () => {
    expect(mayUse(registry, 12, "chat-a")).toBe(false);
    expect(mayUse(registry, -1, "chat-a")).toBe(false);
    expect(mayUse(registry, 99, "chat-a")).toBe(false);
    expect(mayUse(withoutGroup(registry, 11), 11, "chat-a")).toBe(false);
  });

  it("keys ownership by group id, so a title never grants or removes access", () => {
    const retitled = renamed(registry, "chat-b", "Fix checkout bug");
    expect(retitled[12]?.title).toBe("Fix checkout bug");
    expect(mayUse(retitled, 12, "chat-a")).toBe(false);
    expect(mayUse(retitled, 12, "chat-b")).toBe(true);
    expect(groupsOf(retitled, "chat-b")).toEqual([12]);
  });
});

describe("tab group names", () => {
  it("keeps short titles and cuts long ones at a word", () => {
    expect(groupTitle("  Fix   checkout bug ")).toBe("Fix checkout bug");
    expect(groupTitle("Compare flight prices to Goa for next weekend")).toBe(
      "Compare flight prices to",
    );
    expect(groupTitle("Supercalifragilisticexpialidocious-day")).toHaveLength(24);
    expect(groupTitle("", ANY_CHAT)).toBe("T3 Code");
    expect(newGroupRecord(ANY_CHAT, "ignored").title).toBe("T3 Code");
  });

  it("gives each chat one stable color", () => {
    expect(groupColor("chat-a")).toBe(groupColor("chat-a"));
    expect(GROUP_COLORS).toContain(groupColor("chat-a"));
    expect(new Set(["a", "b", "c", "d", "e", "f"].map(groupColor)).size).toBeGreaterThan(1);
    expect(groupColor(ANY_CHAT)).toBe("blue");
  });

  it("lists the chats that used the profile, most recent first", () => {
    const seen = sawChat(
      sawChat({}, { id: "chat-a", title: "Old" }, 1),
      {
        id: "chat-b",
        title: "New",
      },
      2,
    );
    expect(recentChats(seen).map((chat) => chat.id)).toEqual(["chat-b", "chat-a"]);
  });
});
