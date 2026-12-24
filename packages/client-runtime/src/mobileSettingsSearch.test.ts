import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  hasSettingTitle,
  type MobileSettingsPage,
  searchMobileSettings,
} from "./mobileSettingsSearch.ts";

interface Row {
  readonly title: string;
  readonly page?: MobileSettingsPage;
  readonly terms?: ReadonlyArray<string>;
}

const SECTIONS: ReadonlyArray<{ readonly title?: string; readonly rows: ReadonlyArray<Row> }> = [
  { title: "Connections", rows: [{ title: "Environments", terms: ["tailscale"] }] },
  {
    rows: [
      { title: "Chat", page: "chat", terms: ["vibration"] },
      { title: "Voice", page: "voice", terms: ["read aloud"] },
    ],
  },
  { title: "Agents", rows: [{ title: "Threads", page: "threads" }] },
];

const search = (query: string, client: "react-native" | "nitro" = "nitro") => {
  const found = searchMobileSettings<Row, (typeof SECTIONS)[number]>(
    SECTIONS,
    (row) => row,
    query,
    client,
    mSource,
  );
  return {
    pages: found.sections.flatMap(({ rows }) => rows.map(({ title }) => title)),
    settings: found.settings.map(({ title, row }) => `${row.title} > ${title}`),
  };
};

describe("searchMobileSettings", () => {
  it.each([
    { query: "", pages: ["Environments", "Chat", "Voice", "Threads"], settings: [] },
    // The setting stands in for the page that only mentions it.
    { query: "vibration", pages: [], settings: ["Chat > Streaming haptics"] },
    { query: "response stream", pages: [], settings: ["Threads > Response streaming"] },
    // What is no setting of its own still finds its page, and so do titles.
    { query: "tailscale", pages: ["Environments"], settings: [] },
    { query: "connections", pages: ["Environments"], settings: [] },
    // Pages the app has no row for stay out.
    { query: "dark mode", pages: [], settings: [] },
  ])("$query", ({ query, pages, settings }) => {
    expect(search(query)).toEqual({ pages, settings });
  });

  it("offers a setting only in the app that has it", () => {
    expect(search("read aloud", "react-native").settings).toEqual(["Voice > Read aloud"]);
    expect(search("read aloud", "nitro")).toEqual({ pages: ["Voice"], settings: [] });
  });
});

it("finds the block that holds a setting by its title, label or text", () => {
  const row = { props: { label: "Raw audio" } };
  const section = { props: { title: "Voice", children: [null, [row]] } };

  expect(hasSettingTitle(section, "Voice")).toBe(true);
  expect(hasSettingTitle(section, "Raw audio")).toBe(true);
  expect(hasSettingTitle({ props: { children: "Themes" } }, "Themes")).toBe(true);
  expect(hasSettingTitle(section, "Raw")).toBe(false);
});
