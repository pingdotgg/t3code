import { useEnvironmentSymbol } from "../../components/EnvironmentMachineSymbol";
import { useAtomValue } from "@effect/atom-react";
import {
  pullRequestRoutingConnectionKey,
  pullRequestRoutingPermissionFor,
} from "@t3tools/client-runtime/connection";
import {
  PULL_REQUEST_ROUTING_OPTIONS,
  routingEnvironmentLabel,
} from "@t3tools/client-runtime/pull-request-routing-options";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSelectRow } from "../settings/components/SettingsSelectRow";

export function PullRequestRoutingSettings() {
  const gt = useGT();
  const m = useMessages();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const permissions = useAtomValue(environmentCatalog.pullRequestRoutingPermissionsValueAtom);
  const update = useAtomCommand(environmentCatalog.setPullRequestRoutingPermission);
  const [saving, setSaving] = useState(false);
  const symbolOf = useEnvironmentSymbol();
  if (catalog.entries.size < 2) return null;

  return (
    <View className="mt-6">
      <SettingsSection
        title={gt`Pull request routing`}
        footer={gt`Only turn on environments you trust: they share PRs and source control access.`}
      >
        {[...catalog.entries.values()].map((entry) => {
          const { environmentId } = entry.target;
          const label = routingEnvironmentLabel(entry, catalog.entries.values());
          const selected = pullRequestRoutingPermissionFor(entry, permissions);
          const disabled =
            !catalog.isReady || saving || pullRequestRoutingConnectionKey(entry) === null;
          return (
            <SettingsSelectRow
              key={environmentId}
              icon={symbolOf(environmentId)}
              label={label}
              value={m(
                PULL_REQUEST_ROUTING_OPTIONS.find(({ value }) => value === selected)?.label ?? "",
              )}
              actions={
                disabled
                  ? []
                  : PULL_REQUEST_ROUTING_OPTIONS.map((option) => ({
                      id: option.value,
                      title: m(option.label),
                      subtitle: m(option.description),
                      state: option.value === selected ? ("on" as const) : undefined,
                    }))
              }
              onSelect={(id) => {
                const option = PULL_REQUEST_ROUTING_OPTIONS.find(({ value }) => value === id);
                if (option === undefined) return;
                setSaving(true);
                void update({ environmentId, permission: option.value }).then((result) => {
                  setSaving(false);
                  if (result._tag === "Failure")
                    Dialog.alert(
                      gt`Could not save pull request routing permission`,
                      gt`Try again before leaving this screen.`,
                    );
                });
              }}
            />
          );
        })}
      </SettingsSection>
    </View>
  );
}
