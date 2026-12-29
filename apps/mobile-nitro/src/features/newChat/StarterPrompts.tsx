import { useAtomValue } from "@effect/atom-react";
import { offersStarterPrompts, STARTER_PROMPTS } from "@t3tools/client-runtime/starter-prompts";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { setComposerDraftText } from "../../state/composerDrafts.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";

/** Example first messages for people new to agents. A tap fills the composer; nothing is sent. */
export function StarterPrompts(props: { readonly draftKey: string }) {
  const m = useMessages();
  const offered = useAtomValue(environmentThreadShells.threadShellsAtom, offersStarterPrompts);
  if (!offered) return null;
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8 }}>
      {STARTER_PROMPTS.map(({ id, title, prompt }) => (
        <Button
          key={id}
          compact
          label={m(title)}
          onPress={() => setComposerDraftText(props.draftKey, m(prompt))}
        />
      ))}
    </View>
  );
}
