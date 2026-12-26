import { useAtomValue } from "@effect/atom-react";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import {
  pullRequestRoutingConnectionKey,
  pullRequestRoutingPermissionFor,
  type PullRequestRoutingPermission,
} from "@t3tools/client-runtime/connection";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import type { MessageResolver } from "~/i18n/messages";
import type { EnvironmentPresentation } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const options: ReadonlyArray<{ value: PullRequestRoutingPermission; label: string | Msg }> = [
  { value: "off", label: msg({ context: "pull request routing permission" })`Off` },
  { value: "read", label: msg("Read PRs") },
  { value: "read-write", label: msg("Read and act") },
];

const summaryLabels = {
  "read-write": ({ machines }: { machines: string }) => msg`${{ machines }} read and act`,
  read: ({ machines }: { machines: string }) => msg`${{ machines }} read PRs`,
} as const;

function summarizePullRequestRouting(
  entries: ReadonlyArray<{
    readonly label: string;
    readonly permission: PullRequestRoutingPermission;
  }>,
  resolve: MessageResolver,
): string | null {
  const groups = (["read-write", "read"] as const).flatMap((permission) => {
    const labels = entries.filter((entry) => entry.permission === permission);
    return labels.length === 0
      ? []
      : [
          resolve(
            summaryLabels[permission]({
              machines: labels.map((entry) => entry.label).join(", "),
            }),
          ),
        ];
  });
  return groups.length === 0 ? null : groups.join(", ");
}

export function PullRequestRoutingSettings({
  environments,
}: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const searchableSetting = useSearchableSetting();
  const permissions = useAtomValue(environmentCatalog.pullRequestRoutingPermissionsValueAtom);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const update = useAtomCommand(environmentCatalog.setPullRequestRoutingPermission);
  const [saving, setSaving] = useState(false);
  const gt = useGT();
  const m = useMessages();
  const items = options.map((option) => ({ ...option, label: m(option.label) }));

  if (environments.length < 2) return null;

  const { id, title } = searchableSetting("pull-request-routing");
  return (
    <SettingsSection
      id={id}
      title={title}
      collapsible
      description={gt`Machines you trust here can read pull requests through each other's code host accounts, which may allow more than their own. Turn it on for both machines. This applies only to this device.`}
      summary={
        summarizePullRequestRouting(
          environments.map((environment) => ({
            label: environment.label,
            permission: pullRequestRoutingPermissionFor(environment.entry, permissions),
          })),
          m,
        ) ?? gt({ context: "pull request routing permission" })`Off`
      }
    >
      {environments.map((environment) => (
        <SettingsRow
          key={environment.environmentId}
          title={
            <span className="flex min-w-0 items-center gap-2">
              <EnvironmentMachineIcon
                aria-hidden
                kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                className="size-4 shrink-0 text-muted-foreground"
              />
              <span dir="auto">{environment.label}</span>
            </span>
          }
          control={
            <Select
              items={items}
              value={pullRequestRoutingPermissionFor(environment.entry, permissions)}
              disabled={
                !catalog.isReady ||
                saving ||
                pullRequestRoutingConnectionKey(environment.entry) === null
              }
              onValueChange={(permission) => {
                if (permission === null) return;
                setSaving(true);
                void update({ environmentId: environment.environmentId, permission }).then(
                  (result) => {
                    setSaving(false);
                    if (result._tag === "Failure")
                      toastManager.add({
                        type: "error",
                        title: gt`Could not save pull request routing permission`,
                      });
                  },
                );
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={gt`${{ environment: environment.label }} pull request routing`}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {items.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      ))}
    </SettingsSection>
  );
}
