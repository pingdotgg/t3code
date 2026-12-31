import {
  PING_STATE_IMPORTED_AT,
  PingStateUpdate,
  type PingSidebarPrefs,
  type PingStateEntries,
  type PingStateEntry,
} from "@t3tools/contracts/pingState";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_LAYOUT,
  groupPingRows,
  listPingRows,
  moveConversation,
  nextPingRow,
  removeSection,
  reorderSection,
  saveSection,
  toggleSection,
  type PingSidebarItem,
  type PingSidebarSettings,
  type PingSidebarView,
} from "./pingSidebar.ts";
import {
  importChanges,
  layoutChanges,
  mutedChange,
  placeConversation,
  prefsChange,
  readPingSidebar,
  sectionSettingsChange,
  sortChanges,
  type PingSidebarChanges,
} from "./pingSidebarDocument.ts";

type Entries = PingStateEntries<"sidebar">;

const encodeUpdate = Schema.encodeUnknownSync(PingStateUpdate);

const DAY = 86_400;
const NOW_SECONDS = 1_000 * DAY;
const NOW = NOW_SECONDS * 1000;

const row = (key: string, patch: Partial<PingSidebarItem> = {}): PingSidebarItem => ({
  key: `g:${key}`,
  title: key,
  section: "channels",
  muted: false,
  unreadCount: 0,
  mentionCount: 0,
  lastActivityAt: NOW_SECONDS - 100 * DAY,
  ...patch,
});

const settings = (
  prefs: Partial<PingSidebarPrefs>,
  sections: PingSidebarSettings["sections"] = new Map(),
): PingSidebarSettings => ({
  prefs: { hideInactiveDays: "never", unreadOnly: false, showMuted: true, ...prefs },
  sections,
  placed: new Map(),
  muted: new Map(),
});

const group = (
  rows: ReadonlyArray<PingSidebarItem>,
  view: Omit<PingSidebarView, "now" | "activityKnown"> & { readonly activityKnown?: boolean },
  layout = EMPTY_LAYOUT,
  selected: string | null = null,
) =>
  groupPingRows(rows, layout, {
    searching: false,
    selected,
    view: { activityKnown: true, ...view, now: NOW },
  });

const keys = (sections: ReturnType<typeof group>, id = "channels") =>
  sections.find((section) => section.id === id)?.rows.map((entry) => entry.key.slice(2));

/** The server's part: checks the update as it arrives and stamps each entry. */
function apply(entries: Entries, changes: PingSidebarChanges, updatedAt = NOW): Entries {
  encodeUpdate({ doc: "sidebar", changes });
  const next: Record<string, PingStateEntry<"sidebar">> = { ...entries };
  for (const { id, value } of changes)
    next[id] = { id, value, updatedAt } as PingStateEntry<"sidebar">;
  return next;
}

describe("hiding inactive conversations", () => {
  const rows = [
    row("quiet"),
    row("edge", { lastActivityAt: NOW_SECONDS - 30 * DAY }),
    row("unknown", { lastActivityAt: 0 }),
    row("unread", { unreadCount: 1 }),
    row("mention", { mentionCount: 1 }),
    row("live", { fresh: true }),
    row("selected"),
    row("beside"),
    row("draft"),
    row("starred"),
  ];
  const layout = moveConversation(EMPTY_LAYOUT, "g:starred", "pinned");
  const view = {
    settings: settings({ hideInactiveDays: 30 }),
    open: new Set(["g:beside"]),
    drafts: new Set(["g:draft"]),
  };

  it("hides only the quiet ones nobody is waiting on, and says how many", () => {
    const sections = group(rows, view, layout, "g:selected");
    expect(keys(sections)).toEqual([
      "edge",
      "unknown",
      "unread",
      "mention",
      "live",
      "selected",
      "beside",
      "draft",
    ]);
    expect(keys(sections, "pinned")).toEqual(["starred"]);
    expect(sections.find(({ id }) => id === "channels")).toMatchObject({ inactive: 1, count: 9 });
  });

  it("hides nothing while the overview can't say when a quiet one was last busy", () => {
    const sections = group(rows, { ...view, activityKnown: false }, layout);
    expect(keys(sections)).toContain("quiet");
    expect(sections.find(({ id }) => id === "channels")).toMatchObject({ inactive: 0 });
  });

  it("brings them back per section, and lets a section go its own way", () => {
    const shown = group(rows, { ...view, revealed: new Set(["channels"]) }, layout);
    expect(keys(shown)).toContain("quiet");
    expect(shown.find(({ id }) => id === "channels")).toMatchObject({ inactive: 2 });
    const dm = row("dm", { section: "dms" });
    const own = settings(
      { hideInactiveDays: 30 },
      new Map([
        ["channels", { hideInactiveDays: "never" as const }],
        ["dms", { hideInactiveDays: "default" as const }],
      ]),
    );
    const sections = group([row("quiet"), dm], { settings: own });
    expect(keys(sections)).toEqual(["quiet"]);
    expect(sections.find(({ id }) => id === "dms")).toMatchObject({ rows: [], inactive: 1 });
  });
});

describe("sorting and filtering", () => {
  const rows = [
    row("b", { lastActivityAt: 30 }),
    row("c", { lastActivityAt: 10, unreadCount: 2 }),
    row("a", { lastActivityAt: 20 }),
    row("d", { lastActivityAt: 5, mentionCount: 1 }),
  ];
  it("sorts by the sidebar's choice unless the section has one", () => {
    expect(keys(group(rows, { settings: settings({}) }))).toEqual(["b", "c", "a", "d"]);
    expect(keys(group(rows, { settings: settings({ sort: "recent" }) }))).toEqual([
      "b",
      "a",
      "c",
      "d",
    ]);
    const own = new Map([["channels", { sort: "priority" as const }]]);
    expect(keys(group(rows, { settings: settings({ sort: "name" }, own) }))).toEqual([
      "d",
      "c",
      "b",
      "a",
    ]);
  });

  it("keeps a filtered section's heading only where the filter is its own", () => {
    const all = [...rows, row("dm", { section: "dms" }), row("muted", { muted: true })];
    const everywhere = group(all, { settings: settings({ unreadOnly: true }) }, undefined, "g:a");
    expect(everywhere.map(({ id }) => id)).toEqual(["channels"]);
    expect(keys(everywhere)).toEqual(["c", "a", "d"]);
    const own = new Map([["dms", { filter: "unread" as const }]]);
    expect(keys(group(all, { settings: settings({}, own) }), "dms")).toEqual([]);
    expect(keys(group(all, { settings: settings({ showMuted: false }) }), "muted")).toBeUndefined();
  });

  it("lists a muted conversation as unread only for its mentions, where those count", () => {
    const muted = { muted: true, unreadCount: 3 };
    const all = [
      row("quiet", { ...muted, mutedMentions: true }),
      row("named", { ...muted, mentionCount: 1, mutedMentions: true }),
      row("off", { ...muted, mentionCount: 1 }),
    ];
    const listed = (only: "unread" | "mentions") =>
      listPingRows(all, EMPTY_LAYOUT, { query: "", only }).flatMap(({ rows: found }) =>
        found.map((entry) => entry.key),
      );
    expect(listed("unread")).toEqual(["g:named"]);
    expect(listed("mentions")).toEqual(["g:named"]);
  });

  it("walks the rows as listed, and the unread ones round and round", () => {
    const sections = group(rows, { settings: settings({ sort: "name" }) });
    expect(nextPingRow(sections, "g:a", 1)?.key).toBe("g:b");
    expect(nextPingRow(sections, "g:d", 1)).toBeNull();
    expect(nextPingRow(sections, null, -1)?.key).toBe("g:d");
    expect(nextPingRow(sections, "g:d", 1, true)?.key).toBe("g:c");
    expect(nextPingRow(sections, "g:c", -1, true)?.key).toBe("g:d");
    expect(nextPingRow([{ rows: [row("a")] }], "g:a", 1, true)).toBeNull();
  });

  it("walks only what a search, Unreads or Mentions leaves on screen", () => {
    const all = [
      row("alpha", { title: "alpha" }),
      row("beta", { title: "beta", unreadCount: 1 }),
      row("gamma", { title: "gamma" }),
      row("alps", { title: "alps", mentionCount: 1, unreadCount: 1 }),
    ];
    const walk = (query: string, only: "unread" | "mentions" | null) => {
      const sections = listPingRows(all, EMPTY_LAYOUT, { query, only, selected: "g:alpha" });
      const next = nextPingRow(sections, "g:alpha", 1)?.key;
      return [next, next && nextPingRow(sections, next, 1)?.key];
    };
    expect(walk("", null)).toEqual(["g:beta", "g:gamma"]);
    expect(walk("", "unread")).toEqual(["g:beta", "g:alps"]);
    expect(walk("", "mentions")).toEqual(["g:alps", undefined]);
    expect(walk("#alp", "unread")).toEqual(["g:alps", undefined]);
    expect(walk("nothing", null)).toEqual([undefined, undefined]);
  });
});

/** Two computers edit the same sidebar before they hear from each other; then both have all of it. */
const onTwoComputers = (
  start: Entries,
  first: (entries: Entries) => PingSidebarChanges,
  second: (entries: Entries) => PingSidebarChanges,
) => apply(apply(start, first(start)), second(start));

/** An import as the server takes it: what is held, or once was, stays as it is. */
const applyImport = (entries: Entries, changes: PingSidebarChanges) =>
  apply(
    entries,
    changes.filter(({ id }) => !Object.hasOwn(entries, id)),
    PING_STATE_IMPORTED_AT,
  );

describe("the synced sidebar", () => {
  const edit = (
    entries: Entries,
    change: (layout: typeof EMPTY_LAYOUT) => typeof EMPTY_LAYOUT,
  ): Entries => {
    const { layout } = readPingSidebar(entries);
    return apply(entries, layoutChanges(entries, layout, change(layout)));
  };

  it("holds every edit a layout can take", () => {
    let entries: Entries = {};
    expect(readPingSidebar(entries).layout).toEqual(EMPTY_LAYOUT);
    entries = edit(entries, (layout) => saveSection(layout, "work", "Work", "g:eng", "🚀"));
    entries = edit(entries, (layout) => saveSection(layout, "home", "Home", "g:pets"));
    entries = edit(entries, (layout) => saveSection(layout, "misc", "Misc"));
    entries = edit(entries, (layout) => moveConversation(layout, "g:ops", "pinned"));
    entries = edit(entries, (layout) => reorderSection(layout, "misc", -1));
    entries = edit(entries, (layout) => toggleSection(toggleSection(layout, "muted"), "work"));
    expect(readPingSidebar(entries).layout).toEqual({
      custom: [
        { id: "work", name: "Work", emoji: "🚀", keys: ["g:eng"] },
        { id: "misc", name: "Misc", keys: [] },
        { id: "home", name: "Home", keys: ["g:pets"] },
      ],
      collapsed: ["work"],
      pinnedConversations: ["g:ops"],
    });
    entries = edit(entries, (layout) => removeSection(layout, "work"));
    expect(readPingSidebar(entries).layout.custom.map(({ id }) => id)).toEqual(["misc", "home"]);
    // Its conversations show in their own list, and nothing was written about them.
    expect(entries["place:g:eng"]?.value).toEqual({ sectionId: "work" });
  });

  it("changes only what the edit touched, so another computer's change to the rest stays", () => {
    const start = edit({}, (layout) => saveSection(layout, "work", "Work", "g:eng"));
    const shown = readPingSidebar(start).layout;
    const renamed = edit(start, (layout) => saveSection(layout, "work", "Team"));
    const entries = apply(renamed, layoutChanges(renamed, shown, toggleSection(shown, "work")));
    expect(readPingSidebar(entries).layout).toMatchObject({
      custom: [{ name: "Team", keys: ["g:eng"] }],
      collapsed: ["work", "muted"],
    });
  });

  it("keeps a dragged order until a sort is chosen", () => {
    const rows = ["a", "b", "c", "d"].map((key) => row(key));
    const listed = (entries: Entries) =>
      keys(group(rows, { settings: readPingSidebar(entries).settings }));
    const place = (entries: Entries, key: string, above: string | null) =>
      apply(
        entries,
        placeConversation(
          entries,
          `g:${key}`,
          null,
          (listed(entries) ?? []).map((entry) => `g:${entry}`),
          above && `g:${above}`,
        ),
      );
    let entries = place({}, "c", "a");
    expect(listed(entries)).toEqual(["c", "a", "b", "d"]);
    entries = place(entries, "d", "a");
    entries = place(entries, "c", "b");
    expect(listed(entries)).toEqual(["d", "a", "c", "b"]);
    // Halving the gap runs out of numbers in the end; the order must still hold.
    for (let turn = 0; turn < 80; turn += 1) {
      const [, second, third] = listed(entries) ?? [];
      const before = entries;
      entries = place(entries, third!, second!);
      // It writes the one that moved, and at most those in its way.
      const written = Object.keys(entries).filter((id) => entries[id] !== before[id]);
      expect(written.length).toBeLessThanOrEqual(2);
      expect(listed(entries)?.slice(1, 3)).toEqual([third, second]);
    }
    expect(listed(apply(entries, sortChanges(entries, rows, null, "name")))).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });

  it("keeps a star and a mute another computer set while this one reordered or removed", () => {
    const move =
      (change: (layout: typeof EMPTY_LAYOUT) => typeof EMPTY_LAYOUT) => (entries: Entries) => {
        const { layout } = readPingSidebar(entries);
        return layoutChanges(entries, layout, change(layout));
      };
    const listed = ["g:a", "g:b", "g:c"];
    const reordered = onTwoComputers(
      {},
      move((layout) => moveConversation(layout, "g:a", "pinned")),
      (entries) => placeConversation(entries, "g:c", null, listed, null),
    );
    expect(readPingSidebar(reordered).layout.pinnedConversations).toEqual(["g:a"]);

    const removed = onTwoComputers(
      edit({}, (layout) => saveSection(layout, "work", "Work", "g:eng")),
      () => mutedChange("g:eng", true),
      move((layout) => removeSection(layout, "work")),
    );
    const { layout, settings: read } = readPingSidebar(removed);
    expect(layout.custom).toEqual([]);
    expect(read.muted.get("g:eng")).toBe(true);
  });

  it("keeps a conversation's mute and a section's settings through other edits", () => {
    let entries = apply({}, mutedChange("g:eng", true));
    entries = apply(entries, prefsChange(entries, { hideInactiveDays: 14 }));
    entries = apply(entries, sectionSettingsChange(entries, "channels", { hideInactiveDays: 7 }));
    entries = edit(entries, (layout) => moveConversation(layout, "g:eng", "pinned"));
    entries = edit(entries, (layout) => toggleSection(layout, "channels"));
    const { settings: read } = readPingSidebar(entries);
    expect(read.muted.get("g:eng")).toBe(true);
    expect(read.prefs.hideInactiveDays).toBe(14);
    expect(read.sections.get("channels")).toMatchObject({ hideInactiveDays: 7, collapsed: true });
  });

  it("imports a device's layout without touching what is already there", () => {
    const sections = [
      ["mine", "🎨 Design", "g:studio"],
      ["gone", "Old", "g:old"],
      ["work-here", "work", "g:eng"],
    ] as const;
    const device = toggleSection(
      moveConversation(
        sections.reduce(
          (layout, [id, name, key]) => saveSection(layout, id, name, key),
          EMPTY_LAYOUT,
        ),
        "g:star",
        "pinned",
      ),
      "channels",
    );
    let entries = edit({}, (layout) => saveSection(layout, "work", "Work", "g:pets"));
    entries = edit(entries, (layout) => moveConversation(layout, "g:star", "pinned"));
    entries = edit(entries, (layout) => moveConversation(layout, "g:star", null));
    const [old] = importChanges(entries, saveSection(EMPTY_LAYOUT, "gone", "Old"), []).filter(
      ({ id }) => id.startsWith("section:"),
    );
    entries = applyImport(entries, [old!]);
    entries = edit(entries, (layout) => removeSection(layout, layout.custom[1]!.id));

    const imported = applyImport(entries, importChanges(entries, device, ["g:loud"]));
    const { layout, settings: read } = readPingSidebar(imported);
    expect(layout).toEqual({
      custom: [
        { id: "work", name: "Work", keys: ["g:pets", "g:eng"] },
        { id: expect.any(String), name: "Design", emoji: "🎨", keys: ["g:studio"] },
      ],
      collapsed: ["channels", "muted"],
      pinnedConversations: [],
    });
    expect(read.muted.get("g:loud")).toBe(true);
    expect(applyImport(imported, importChanges(imported, device, ["g:loud"]))).toEqual(imported);
  });

  it("makes one section of what two devices call the same, and keeps the rest apart", () => {
    const device = (...sections: ReadonlyArray<readonly [name: string, key: string]>) =>
      sections.reduce(
        (layout, [name, key]) => saveSection(layout, `local-${key.slice(2)}`, name, key),
        EMPTY_LAYOUT,
      );
    const start: Entries = {};
    const first = importChanges(start, device(["🚀 Work", "g:a"], ["🎨 Work", "g:b"]), []);
    const second = importChanges(start, device(["Work", "g:d"], ["🚀 Work", "g:c"]), []);
    const { layout } = readPingSidebar(applyImport(applyImport(start, first), second));
    expect(
      layout.custom.map(({ name, emoji, keys: members }) => [emoji, name, [...members].sort()]),
    ).toEqual(
      expect.arrayContaining([
        ["🚀", "Work", ["g:a", "g:c"]],
        ["🎨", "Work", ["g:b"]],
        [undefined, "Work", ["g:d"]],
      ]),
    );
    expect(layout.custom).toHaveLength(3);
  });

  it("keeps a conversation where it was put when another device imports where it had it", () => {
    const work = edit({}, (layout) => saveSection(layout, "work", "Work"));
    const imports = (entries: Entries, section: string) =>
      applyImport(
        entries,
        importChanges(
          entries,
          moveConversation(readPingSidebar(entries).layout, "g:eng", section),
          [],
        ),
      );
    const home = (entries: Entries) => {
      const { layout } = readPingSidebar(entries);
      if (layout.pinnedConversations.includes("g:eng")) return "pinned";
      return layout.custom.find((section) => section.keys.includes("g:eng"))?.id ?? null;
    };
    const move = (entries: Entries, section: string | null) =>
      edit(entries, (layout) => moveConversation(layout, "g:eng", section));

    const placed = imports(move(work, "work"), "pinned");
    expect(home(placed)).toBe("work");
    expect(home(move(placed, "pinned"))).toBe("pinned");
    const unstarred = imports(move(move(work, "pinned"), null), "work");
    expect(home(unstarred)).toBeNull();
    expect(home(move(unstarred, "work"))).toBe("work");

    // Nobody placed it by hand: imports only. Putting it where one of them had it still counts.
    const both = imports(imports(work, "work"), "pinned");
    expect(home(both)).toBe("pinned");
    expect(home(move(both, "work"))).toBe("work");
    expect(home(move(both, null))).toBeNull();
  });

  it("writes a section only when that section changes, so one removed elsewhere stays away", () => {
    const layoutEdit =
      (change: (layout: typeof EMPTY_LAYOUT) => typeof EMPTY_LAYOUT) => (entries: Entries) => {
        const { layout } = readPingSidebar(entries);
        return layoutChanges(entries, layout, change(layout));
      };
    // Devices that never met each number their first section 1.
    const start = ["Home", "Work", "Misc"].reduce(
      (entries, name) =>
        applyImport(entries, importChanges({}, saveSection(EMPTY_LAYOUT, "here", name), [])),
      {} as Entries,
    );
    const [first, second, third] = readPingSidebar(start).layout.custom.map(({ id }) => id);
    const names = (entries: Entries) =>
      readPingSidebar(entries).layout.custom.map(({ id, name }) => (name === "New" ? name : id));
    expect(names(start)).toHaveLength(3);
    for (const change of [
      (layout: typeof EMPTY_LAYOUT) => saveSection(layout, third!, "Team"),
      (layout: typeof EMPTY_LAYOUT) => saveSection(layout, third!, "Team", undefined, "🚀"),
      (layout: typeof EMPTY_LAYOUT) => toggleSection(layout, third!),
      (layout: typeof EMPTY_LAYOUT) => saveSection(layout, "new", "New"),
    ]) {
      const after = onTwoComputers(
        start,
        layoutEdit((layout) => removeSection(layout, second!)),
        layoutEdit(change),
      );
      expect(names(after).slice(0, 2)).toEqual([first, third]);
    }
    const added = apply(start, layoutEdit((layout) => saveSection(layout, "new", "New"))(start));
    expect(names(added)).toEqual([first, second, third, "New"]);
    const swapped = layoutEdit((layout) => reorderSection(layout, "new", -1))(added);
    expect(swapped).toHaveLength(1);
    expect(names(apply(added, swapped))).toEqual([first, second, "New", third]);
    const up = layoutEdit((layout) => reorderSection(layout, second!, -1))(added);
    expect(names(apply(added, up))).toEqual([second, first, third, "New"]);
  });
});
