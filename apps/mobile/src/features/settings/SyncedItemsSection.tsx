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
import { msg, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { SettingsSection } from "./components/SettingsSection";

export function SyncedItemsSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  const section = syncedItemSection(environmentId, environments);
  if (!section) return null;
  return (
    <SettingsSection title={m(section.title)}>
      {section.rows.map((item) => (
        <ItemRow
          key={JSON.stringify([environmentId, item.key, item.actions[0].action])}
          item={item}
        />
      ))}
    </SettingsSection>
  );
}

function ItemRow({ item }: { readonly item: SyncedItemRow }) {
  const m = useMessages();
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
      <ListRow
        label={item.label}
        description={reason ?? syncedItemDescription(item, m)}
        disabled={busy || reason !== undefined}
        onPress={() => setStatus(expanded ? "closed" : "open")}
      />
      {expanded ? (
        <>
          {!item.shared ? (
            <AppText textRole="footnote" className="px-4 text-foreground-muted">
              {m(ITEM_SHARING_WARNING)}{" "}
              {m(msg("New items arrive disabled. Automatic actions stay off."))}
            </AppText>
          ) : null}
          {item.actions.map(({ action, label }) => (
            <ListActionRow
              key={action}
              label={m(label)}
              disabled={busy}
              tone={action === "stop" ? "danger" : "default"}
              onPress={() => void save(action)}
            />
          ))}
          {status === "failed" ? (
            <AppText textRole="footnote" className="px-4 pb-3 text-danger-foreground">
              {m(msg("Could not save settings"))}
            </AppText>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
