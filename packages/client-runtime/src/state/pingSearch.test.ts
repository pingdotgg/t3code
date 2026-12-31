// oxlint-disable effecttsgo/global-date -- The expected bounds are local midnights in the test runner’s time zone.
import { expect, it } from "vite-plus/test";
import {
  parsePingSearch,
  pingSuggestions,
  replacePingChips,
  rankPingTargets,
} from "./pingSearch.ts";

const choices = {
  from: [
    { id: "alice", name: "Alice Lee" },
    { id: "alex", name: "Alice Jones" },
  ],
  in: [{ id: "project", name: "release team" }],
};

it("keeps ambiguous names and invalid dates from silently expanding a search", () => {
  const draft = 'deploy from:@Alice in:#"release team" has:file has:link is:thread';
  const parsed = parsePingSearch(draft, choices);
  expect(parsed.input).toBeNull();
  const text = replacePingChips(draft, [parsed.chips[0]!], "from:@Al");
  const suggestions = pingSuggestions(
    text.trim(),
    choices,
    parsePingSearch(text.trim(), choices).chips,
    "2026-01-02",
  );
  const picked = parsePingSearch(suggestions[0]!.text, choices);
  expect(picked.input).toMatchObject({
    query: "deploy",
    authors: ["alice"],
    groupIds: ["project"],
    has: ["file", "link"],
    thread: true,
  });
  expect(
    parsePingSearch(replacePingChips(suggestions[0]!.text, picked.chips), choices).input,
  ).toEqual({ query: "deploy", advanced: true, limit: 50 });
  expect(parsePingSearch("on:2026-02-30 deploy", choices).input).toBeNull();
  expect(parsePingSearch("after:2026-02-15 before:2026-02-16", choices).input).toBeNull();
});

it("maps a local calendar day to inclusive relay seconds even when the clocks change", () => {
  expect(parsePingSearch("on:2026-04-24", choices).input?.until).toBe(
    new Date(2026, 3, 25).getTime() / 1000 - 1,
  );
  const day = parsePingSearch("on:2026-03-08", choices).input;
  expect(day?.since).toBe(new Date(2026, 2, 8).getTime() / 1000);
  expect(day?.until).toBe(new Date(2026, 2, 9).getTime() / 1000 - 1);
  expect(parsePingSearch("after:2026-03-07 before:2026-03-09", choices).input).toEqual(day);
});

it("ranks recent destinations first but exact matches ahead of typos", () => {
  const items = [
    { key: "a", title: "design" },
    { key: "b", title: "designers" },
    { key: "c", title: "releases" },
  ];
  expect(rankPingTargets(items, "", ["b"])[0]?.key).toBe("b");
  expect(rankPingTargets(items, "#design", ["b"])[0]?.key).toBe("a");
  expect(rankPingTargets(items, "desgin", ["b"])).toEqual([items[1], items[0]]);
});

it("keeps quoted words, unfinished modifiers and ordinary colon phrases searchable", () => {
  const text = '"hi from:bob" is: on: in:progress';
  expect(parsePingSearch(text, choices).input?.query).toBe(text);
  expect(parsePingSearch('19" monitor has:file in:#"release team"', choices).input).toMatchObject({
    query: '19" monitor',
    has: ["file"],
    groupIds: ["project"],
  });
  const same = [
    { name: "Alex", id: "11111111" + "a".repeat(56) },
    { name: "Alex", id: "22222222" + "b".repeat(56) },
  ];
  const options = { ...choices, from: same };
  const typed = "from:@Al";
  const suggestion = pingSuggestions(
    typed,
    options,
    parsePingSearch(typed, options).chips,
    "2026-01-01",
  )[1]!;
  expect(suggestion.text).toContain("Alex");
  expect(suggestion.text).not.toContain(same[1]!.id);
  expect(parsePingSearch(suggestion.text, options).input?.authors).toEqual([same[1]!.id]);
});

it("matches typos across words and separators without ignoring unrelated words", () => {
  for (const [title, query] of [
    ["eng-platform", "eng-platfrom"],
    ["Alice Lee", "alcie lee"],
    ["release team", "relase team"],
  ] as const) {
    const items = [{ key: title, title }];
    expect(rankPingTargets(items, query, [])).toEqual(items);
    expect(rankPingTargets(items, query + " extra", [])).toEqual([]);
  }
});
