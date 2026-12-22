import { assert, it } from "@effect/vitest";

import { filteredRepositories } from "./WorktreeRepositoriesControl.ts";

it("the repository filter finds names typed without their accents, as apps/web (#52027)", () => {
  const choices = [
    { repositoryPath: "/work/café", name: "Café" },
    { repositoryPath: "/work/api", name: "api", relativePath: "services/résumé" },
    { repositoryPath: "/work/docs", name: "docs" },
  ];
  const names = (filter: string) =>
    filteredRepositories(choices, filter).map((choice) => choice.name);
  assert.deepStrictEqual(names(" cafe "), ["Café"]);
  assert.deepStrictEqual(names("RESUME"), ["api"]);
  assert.strictEqual(names("").length, 3);
});
