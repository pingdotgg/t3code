import { expect, it } from "vite-plus/test";

import {
  CODE_BLOCK_LANGUAGES,
  codeLanguageEntry,
  filterCodeLanguages,
} from "./composer-code-languages";

it("ranks the language an alias names first when filtering the picker", () => {
  const firstIds = ["ts", "yml", "TXT"].map(
    (query) => filterCodeLanguages(CODE_BLOCK_LANGUAGES, query)[0]?.id,
  );

  expect(firstIds).toEqual(["typescript", "yaml", ""]);
});

it("finds a translated label typed without its accents", () => {
  const polish = [
    { id: "", label: "Zwykły tekst" },
    { id: "asm", label: "Asembler" },
  ];
  const ids = (query: string) => filterCodeLanguages(polish, query).map((entry) => entry.id);

  expect(ids("zwykly")).toEqual([""]);
  expect(ids("zwykły")).toEqual([""]);
});

it("resolves a C# info string to the built-in C# entry", () => {
  expect(codeLanguageEntry("C#")?.id).toBe("csharp");
});
