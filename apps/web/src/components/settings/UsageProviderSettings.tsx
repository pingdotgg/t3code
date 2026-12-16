import { useUiTranslation } from "~/hooks/useUiTranslation";
import {
  UsageLimitSourceId,
  type EnvironmentId,
  type UnifiedSettings,
  type UsageLimitSourceConfig,
} from "@t3tools/contracts";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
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
  const t = useUiTranslation();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [adding, setAdding] = useState<"cliproxy" | "http" | null>(null);
  const [editing, setEditing] = useState<{
    readonly id: UsageLimitSourceId;
    readonly source: UsageLimitSourceConfig;
  } | null>(null);
  const entries = Object.entries(sources);

  return (
    <>
      <SettingsSection
        {...searchableSetting("usage-providers")}
        headerAction={
          !readOnly ? (
            <div className="flex gap-2">
              <Button size="xs" variant="outline" onClick={() => setAdding("cliproxy")}>
                <PlusIcon className="size-3" aria-hidden />
                {t("Add hub")}
              </Button>
              <Button size="xs" variant="outline" onClick={() => setAdding("http")}>
                <PlusIcon className="size-3" aria-hidden />
                {t("Add HTTP source")}
              </Button>
            </div>
          ) : null
        }
      >
        {entries.length === 0 ? (
          <SettingsRow title={t("No usage sources configured.")} />
        ) : (
          entries.map(([id, source]) => {
            const isMeituanOidc = source.kind === "http" && source.format === "meituanOidc";
            const kindLabel =
              source.kind === "http"
                ? source.format === "openaiCosts"
                  ? t("OpenAI Costs (Codex API)")
                  : isMeituanOidc
                    ? t("Meituan personal quota")
                    : t("HTTP quota source")
                : CLI_PROXY_NAME;
            const label =
              source.label?.trim() || (isMeituanOidc ? t("Meituan personal quota") : source.url);
            const extraDetail =
              source.kind === "http" &&
              source.format === "openaiCosts" &&
              source.monthlyBudgetUsd !== undefined
                ? ` · $${source.monthlyBudgetUsd}/mo`
                : source.kind === "http" && source.cookieDomains && source.cookieDomains.length > 0
                  ? ` · ${t("Browser cookies ({count})", { count: source.cookieDomains.length })}`
                  : "";
            return (
              <SettingsRow
                key={id}
                title={
                  <span dir={label === source.url ? undefined : textDirection(label)}>{label}</span>
                }
                description={
                  <span className="break-all">
                    {source.enabled ? kindLabel : t("{name} · Disabled", { name: kindLabel })}
                    {extraDetail}
                    {!isMeituanOidc && label !== source.url ? ` · ${source.url}` : ""}
                  </span>
                }
                control={
                  !readOnly ? (
                    <div className="flex items-center gap-1">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setEditing({ id: UsageLimitSourceId.make(id), source })}
                      >
                        {t("Edit")}
                      </Button>
                      <RemoveUsageProviderButton
                        label={label}
                        onConfirm={() => updateSettings({ usageLimitSources: { [id]: null } })}
                      />
                    </div>
                  ) : null
                }
              />
            );
          })
        )}
      </SettingsSection>
      {(adding || editing) && !readOnly ? (
        <AddUsageLimitSourceDialog
          key={editing?.id ?? adding ?? "new"}
          open
          kind={editing?.source.kind ?? adding ?? "http"}
          {...(editing ? { editing } : {})}
          onOpenChange={(open) => {
            if (!open) {
              setAdding(null);
              setEditing(null);
            }
          }}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
        />
      ) : null}
    </>
  );
}

function RemoveUsageProviderButton({
  label,
  onConfirm,
}: {
  readonly label: string;
  readonly onConfirm: () => void;
}) {
  const t = useUiTranslation();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        {t("Remove")}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("Remove {name}?", { name: label })}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("The saved connection and its credentials are removed from this environment.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>{t("Cancel")}</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              {t("Remove")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
