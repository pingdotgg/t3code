import { describe, expect, it } from "@effect/vitest";

import { loadFeatureMap } from "./featureMap.ts";
import { findPlaces, placeWords } from "./placeTool.ts";
import { KIN_PLACES } from "./places.ts";

describe("Kin places", () => {
  it("the places module matches the map", () => {
    expect(
      KIN_PLACES,
      "Regenerate with: node apps/server/scripts/kin-feature-map.ts --places src/kin/featureMap/places.ts",
    ).toEqual(
      loadFeatureMap().features.map(({ id, name, web, phone, roles, note, form, synonyms }) => ({
        id,
        name,
        ...(synonyms === undefined ? {} : { synonyms }),
        web: web ?? [],
        phone: phone ?? [],
        roles,
        note: note ?? "",
        form: form === true,
      })),
    );
  });

  it.each([
    ["connection-add", "Settings › Connections › Company mail and calendar › Add company account"],
    ["sections-settings", "Settings › Sections"],
    ["company", "Settings › Company details"],
    ["agent-create", "New › New agent"],
  ])("placeWords renders %s", (id, words) => {
    expect(placeWords(KIN_PLACES.find((place) => place.id === id)?.web ?? [])).toBe(words);
  });

  it.each([
    [["home"], "Chats"],
    [["home", "chat", "button:Attach files"], "a chat › Attach files"],
    [["clients", "?client"], "Clients › a client"],
    [["tasks", "?task"], "Tasks › a task"],
    [["money", "?list"], "Money › a list"],
    [["docs", "?doc"], "Docs › a doc"],
  ] as const)("renders route placeholders as instructions (%j)", (steps, words) => {
    expect(placeWords(steps)).toBe(words);
  });

  it("a member asking to add an agent gets reach owner", () => {
    expect(findPlaces("add an agent", "member").matches[0]).toMatchObject({
      id: "agent-create",
      say: "New › New agent",
      reach: "owner",
      note: "The owner or a co-owner does this.",
    });
  });
});
