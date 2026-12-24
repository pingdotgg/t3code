import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import { useAtomValue } from "@effect/atom-react";
import {
  pullRequestRoutingConnectionKey,
  pullRequestRoutingPermissionFor,
} from "@t3tools/client-runtime/connection";
import {
  PULL_REQUEST_ROUTING_OPTIONS,
  routingEnvironmentLabel,
} from "@t3tools/client-runtime/pull-request-routing-options";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";

/** Which machines this device lets share pull request data and source control access. */
export function PullRequestRoutingSection() {
  const theme = useTheme();
  const m = useMessages();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const permissions = useAtomValue(environmentCatalog.pullRequestRoutingPermissionsValueAtom);
  const [saving, setSaving] = useState(false);
  const symbolOf = useEnvironmentSymbol();
  if (catalog.entries.size < 2) return null;
  return (
    <View layout={{ paddingTop: 24 }}>
      <GroupedSection
        title={m(msg("Pull request routing"))}
        footer={m(
          msg("Only turn on environments you trust: they share PRs and source control access."),
        )}
      >
        {[...catalog.entries.values()].map((entry) => {
          const { environmentId } = entry.target;
          const label = routingEnvironmentLabel(entry, catalog.entries.values());
          const selected = pullRequestRoutingPermissionFor(entry, permissions);
          const disabled =
            !catalog.isReady || saving || pullRequestRoutingConnectionKey(entry) === null;
          const option = PULL_REQUEST_ROUTING_OPTIONS.find(({ value }) => value === selected);
          return (
            <View key={environmentId}>
              <GroupedRow
                icon={symbolOf(environmentId)}
                title={label}
                disabled={disabled}
                detail={option === undefined ? "" : m(option.label)}
                accessory={<Icon name="chevron.down" size={14} color={theme.chevron} />}
              />
              {disabled ? null : (
                <MenuOverlay
                  accessibilityTitle={m(msg`${{ environment: label }} pull request routing`)}
                  items={PULL_REQUEST_ROUTING_OPTIONS.map((choice) => ({
                    id: choice.value,
                    title: m(choice.label),
                    subtitle: m(choice.description),
                    group: "permission",
                    on: choice.value === selected,
                  }))}
                  onSelect={(id) => {
                    const choice = PULL_REQUEST_ROUTING_OPTIONS.find(({ value }) => value === id);
                    if (choice === undefined) return;
                    setSaving(true);
                    void runAtomCommand(
                      appAtomRegistry,
                      environmentCatalog.setPullRequestRoutingPermission,
                      { environmentId, permission: choice.value },
                    ).then((result) => {
                      setSaving(false);
                      if (result._tag === "Failure")
                        alert(
                          m(msg("Could not save pull request routing permission")),
                          m(msg("Try again before leaving this screen.")),
                        );
                    });
                  }}
                />
              )}
            </View>
          );
        })}
      </GroupedSection>
    </View>
  );
}
