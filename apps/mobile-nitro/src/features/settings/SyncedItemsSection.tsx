import { useAtomValue } from "@effect/atom-react";
import {
  ITEM_SHARING_WARNING,
  type SyncedItemAction,
  type SyncedItemRow,
  saveSyncedItem,
  syncedItemDescription,
  syncedItemDisabledReason,
  syncedItemSection,
} from "@t3tools/client-runtime/state/synced-items";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Note } from "./controls.tsx";

export function SyncedItemsSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  const section = syncedItemSection(environmentId, environments);
  if (!section) return null;
  return (
    <GroupedSection title={m(section.title)}>
      {section.rows.map((item) => (
        <ItemRow
          key={JSON.stringify([environmentId, item.key, item.actions[0].action])}
          item={item}
        />
      ))}
    </GroupedSection>
  );
}

function ItemRow({ item }: { readonly item: SyncedItemRow }) {
  const m = useMessages();
  const theme = useTheme();
  const permitted = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(item.environmentId, {
      patch: item.actions[0].patch,
    }),
  );
  const reason = syncedItemDisabledReason(item, permitted, m);
  const [status, setStatus] = useState<"closed" | "open" | "saving" | "failed">("closed");
  const busy = status === "saving";
  const expanded = status !== "closed" && reason === undefined;
  const save = async (action: SyncedItemAction) => {
    if (busy) return;
    setStatus("saving");
    const saved = await saveSyncedItem(
      item,
      action,
      appAtomRegistry,
      serverEnvironment.updateSettings,
      readEnvironmentScope,
    );
    setStatus(saved ? "closed" : "failed");
  };
  return (
    <View>
      <GroupedRow
        title={item.label}
        subtitle={reason ?? syncedItemDescription(item, m)}
        disabled={busy || reason !== undefined}
        chevron={!expanded}
        onPress={() => setStatus(expanded ? "closed" : "open")}
      />
      {expanded ? (
        <>
          {!item.shared ? (
            <View layout={{ paddingLeft: 14, paddingRight: 14 }}>
              <Note>{`${m(ITEM_SHARING_WARNING)} ${m(msg("New items arrive disabled. Automatic actions stay off."))}`}</Note>
            </View>
          ) : null}
          {item.actions.map(({ action, label }) => (
            <GroupedRow
              key={action}
              title={m(label)}
              disabled={busy}
              tint={action === "stop" ? theme.danger : theme.primaryText}
              onPress={() => void save(action)}
            />
          ))}
          {status === "failed" ? (
            <View layout={{ paddingLeft: 14, paddingRight: 14, paddingBottom: 10 }}>
              <Note tone="danger">{m(msg("Could not save settings"))}</Note>
            </View>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
