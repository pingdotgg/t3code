import { offersStarterPrompts, STARTER_PROMPTS } from "@t3tools/client-runtime/starter-prompts";
import { useGT, useMessages } from "gt-react";

import { type DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useQuietThreadShells } from "../../state/entities";
import { Button } from "../ui/button";

/** Example first messages for people new to agents. A click fills the composer; nothing is sent. */
export function StarterPrompts({ draftId }: { readonly draftId: DraftId }) {
  const gt = useGT();
  const m = useMessages();
  // A boolean, so typing in the draft does not re-render the hero.
  const isEmpty = useComposerDraftStore(
    (store) => (store.getComposerDraft(draftId)?.prompt ?? "").trim() === "",
  );
  const offered = offersStarterPrompts(useQuietThreadShells());
  if (!isEmpty || !offered) return null;
  return (
    <div
      role="group"
      aria-label={gt`Starter prompts`}
      className="pointer-events-auto mt-4 flex flex-wrap items-center justify-center gap-2"
    >
      {STARTER_PROMPTS.map(({ id, title, prompt }) => (
        <Button
          key={id}
          size="sm-pill"
          variant="outline"
          onClick={() => useComposerDraftStore.getState().setPrompt(draftId, m(prompt))}
        >
          {m(title)}
        </Button>
      ))}
    </div>
  );
}
