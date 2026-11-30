import { Atom } from "effect/reactivity";

type EditDraft = {
  base: string;
  baseSha256: string;
  text: string;
  status?: "saving" | "conflict";
};

export const tvWorkbenchDrafts = Atom.family((_checkoutKey: string) =>
  Atom.make<Record<string, EditDraft>>({}).pipe(Atom.keepAlive),
);
