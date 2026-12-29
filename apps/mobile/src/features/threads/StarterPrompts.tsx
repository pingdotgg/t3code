import { offersStarterPrompts, STARTER_PROMPTS } from "@t3tools/client-runtime/starter-prompts";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { Chip } from "../../components/ui/Chip";
import { useThreadShells } from "../../state/entities";

/** Example first messages for people new to agents. A tap fills the composer; nothing is sent. */
export function StarterPrompts(props: { readonly onSelect: (prompt: string) => void }) {
  const m = useMessages();
  const offered = offersStarterPrompts(useThreadShells());
  if (!offered) return null;
  return (
    <View className="flex-row flex-wrap items-center justify-center gap-2">
      {STARTER_PROMPTS.map(({ id, title, prompt }) => (
        <Chip key={id} label={m(title)} onPress={() => props.onSelect(m(prompt))} />
      ))}
    </View>
  );
}
