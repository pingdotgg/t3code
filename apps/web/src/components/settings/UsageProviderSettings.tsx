import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { T, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useServerConfigs } from "../../state/entities";
import { textDirection } from "../../textDirection";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const CLI_PROXY_NAME = "CLI Proxy";
const NEXUS_CLI_NAME = "Nexus CLI";
// A fixed id keeps two clients that add Nexus at once from saving it twice.
const NEXUS_SOURCE_ID = UsageLimitSourceId.make("nexus");
const NEXUS_SOURCE = {
  kind: "nexus",
  // oxlint-disable-next-line t3code/no-untranslated-copy -- product name, saved as the source's label
  label: "Fireworks Nexus",
  url: "https://nexus.fireworks.ai",
  managementKey: "",
  enabled: true,
} as const;

export function UsageProviderSettings({
  environmentId,
  environmentLabel,
  sources,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const acceptsNexus =
    useServerConfigs().get(environmentId)?.environment.capabilities.nexusUsageLimitSources === true;
  const [adding, setAdding] = useState<"cliproxy" | "http" | null>(null);
  const entries = Object.entries(sources);

  return (
    <>
      <SettingsSection
        {...searchableSetting("usage-providers")}
        headerAction={
          !readOnly ? (
            <div className="flex flex-wrap justify-end gap-2">
              <Button size="xs" variant="outline" onClick={() => setAdding("cliproxy")}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add hub</T>
              </Button>
              <Button size="xs" variant="outline" onClick={() => setAdding("http")}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add HTTP source</T>
              </Button>
              {!acceptsNexus || entries.some(([, source]) => source.kind === "nexus") ? null : (
                <AddNexusButton
                  environmentLabel={environmentLabel}
                  onConfirm={() =>
                    updateSettings({ usageLimitSources: { [NEXUS_SOURCE_ID]: NEXUS_SOURCE } })
                  }
                />
              )}
            </div>
          ) : null
        }
      >
        {entries.length === 0 ? (
          <SettingsRow title={gt`No usage sources configured.`} />
        ) : (
          entries.map(([id, source]) => {
            const nexus = source.kind === "nexus";
            const kindLabel = nexus
              ? NEXUS_CLI_NAME
              : source.kind === "http"
                ? gt`HTTP quota source`
                : CLI_PROXY_NAME;
            const label = source.label?.trim() || source.url;
            return (
              <SettingsRow
                key={id}
                title={
                  <span dir={label === source.url ? undefined : textDirection(label)}>{label}</span>
                }
                description={
                  <span className="break-all">
                    {source.enabled ? kindLabel : gt`${{ name: kindLabel }} · Disabled`}
                    {label !== source.url && !nexus ? ` · ${source.url}` : ""}
                  </span>
                }
                control={
                  !readOnly ? (
                    <RemoveUsageProviderButton
                      label={label}
                      nexus={nexus}
                      onConfirm={() => updateSettings({ usageLimitSources: { [id]: null } })}
                    />
                  ) : null
                }
              />
            );
          })
        )}
      </SettingsSection>
      {adding && !readOnly ? (
        <AddUsageLimitSourceDialog
          open
          kind={adding}
          onOpenChange={(open) => {
            if (!open) setAdding(null);
          }}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
        />
      ) : null}
    </>
  );
}

function AddNexusButton({
  environmentLabel,
  onConfirm,
}: {
  readonly environmentLabel: string;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
        <PlusIcon className="size-3" aria-hidden />
        <T>Add Nexus</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Add Fireworks Nexus?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Show the plan limits of the account signed in to the Nexus CLI on{" "}
                <Var>{environmentLabel}</Var>. T3 Code does not store a key.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Add Nexus</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function RemoveUsageProviderButton({
  label,
  nexus,
  onConfirm,
}: {
  readonly label: string;
  readonly nexus: boolean;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{label}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {nexus ? (
                <T>
                  T3 Code stops reading Nexus usage on this environment. Your Nexus sign-in is not
                  affected.
                </T>
              ) : (
                <T>The saved connection and its credentials are removed from this environment.</T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Remove</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
