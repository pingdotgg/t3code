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
      loadFeatureMap().features.map(({ id, name, web, phone, roles, note }) => ({
        id,
        name,
        web: web ?? [],
        phone: phone ?? [],
        roles,
        note: note ?? "",
      })),
    );
  });

  it.each([
    ["connection-add", "Settings › Connections › Add connection"],
    ["sections-settings", "Settings › Sections"],
    ["company", "Settings › Company details"],
    ["agent-create", "New › New agent"],
  ])("placeWords renders %s", (id, words) => {
    expect(placeWords(KIN_PLACES.find((place) => place.id === id)?.web ?? [])).toBe(words);
  });

  it("a member asking to add an agent gets reach owner", () => {
    expect(findPlaces("add an agent", "member").matches[0]).toMatchObject({
      id: "agent-create",
      say: "New › New agent",
      reach: "owner",
      note: "The owner does this.",
    });
  });
});
