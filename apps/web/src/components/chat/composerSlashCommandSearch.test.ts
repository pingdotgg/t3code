import { ProviderDriverKind } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { searchSlashCommandItems } from "./composerSlashCommandSearch";

const providerCommand = (name: string, description: string) => ({
  id: name,
  type: "provider-slash-command" as const,
  provider: ProviderDriverKind.make("claudeAgent"),
  command: { name },
  label: `/${name}`,
  description,
});

it("matches names and descriptions typed without accents, and ranks the exact name first", () => {
  const items = [
    providerCommand("resume", "Reprendre une session"),
    providerCommand("résumé", "Écrire un résumé"),
    providerCommand("clear", "Démarrer une nouvelle conversation"),
  ];
  const names = (query: string) => searchSlashCommandItems(items, query).map((item) => item.label);

  expect(names("demarrer")).toEqual(["/clear"]);
  expect(names("ecrire")).toEqual(["/résumé"]);
  expect(names("résumé")).toEqual(["/résumé", "/resume"]);
});
