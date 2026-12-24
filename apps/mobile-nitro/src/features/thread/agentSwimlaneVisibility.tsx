import { useAtomValue } from "@effect/atom-react";
import {
  hiddenAgentSwimlanesAtom,
  withAgentSwimlaneHidden,
} from "@t3tools/client-runtime/state/agent-swimlane";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";

export function useSwimlaneSetting(threadRef: ScopedThreadRef) {
  const enabled = useAtomValue(preferencesAtom, (prefs) => prefs.agentSwimlaneCardEnabled);
  const hidden = useAtomValue(hiddenAgentSwimlanesAtom).has(threadKey(threadRef));
  return { enabled, hidden };
}

export function setSwimlaneHidden(threadRef: ScopedThreadRef, hide: boolean) {
  appAtomRegistry.update(hiddenAgentSwimlanesAtom, (hidden) =>
    withAgentSwimlaneHidden(hidden, threadKey(threadRef), hide),
  );
}

/** Brings a hidden card back. Renders nothing while the card shows or the experiment is off. */
export function ShowAgentSwimlaneButton({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const { enabled, hidden } = useSwimlaneSetting(threadRef);
  if (!enabled || !hidden) return null;
  return (
    <View layout={{ alignItems: "center", paddingTop: 16 }}>
      <Button
        compact
        icon="eye"
        label={m(msg("Show swimlane card"))}
        onPress={() => setSwimlaneHidden(threadRef, false)}
      />
    </View>
  );
}
