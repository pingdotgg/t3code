import { useAtomValue } from "@effect/atom-react";
import { readMeituanCodeMis } from "@t3tools/client-runtime/source-control-clients";
import {
  SourceControlProviderKind,
  type EnvironmentId,
  type RepositoryReviewersEntry,
} from "@t3tools/contracts";
import { RefreshCwIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState, type KeyboardEvent } from "react";
import { RelativeTime } from "~/components/RelativeTime";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const MEITUAN_PROVIDER = SourceControlProviderKind.make("meituan");

const SYNC_INTERVAL_PRESETS = [6, 12, 24, 72, 168] as const;

function intervalLabel(hours: number): string {
  return hours % 24 === 0 && hours >= 168 ? `${hours / 24}d` : `${hours}h`;
}

function repoEntryKey(
  entry: Pick<RepositoryReviewersEntry, "provider" | "host" | "repository">,
): string {
  return `${entry.provider}:${entry.host}:${entry.repository}`;
}

function appendUniqueTags(
  current: ReadonlyArray<string>,
  raw: string,
  splitOnSpace: boolean,
  stripLeadingAt = false,
): Array<string> {
  const parts = raw
    .split(splitOnSpace ? /[\s,，]+/u : /[,，\n]+/u)
    .map((item) => {
      const trimmed = item.trim();
      return stripLeadingAt ? trimmed.replace(/^@+/u, "") : trimmed;
    })
    .filter((item) => item.length > 0);
  if (parts.length === 0) return [...current];
  const seen = new Set(current.map((item) => item.toLowerCase()));
  const next = [...current];
  for (const part of parts) {
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(part);
  }
  return next;
}

function TagInput({
  id,
  values,
  inputValue,
  placeholder,
  disabled,
  mono = false,
  dashed = false,
  splitOnSpace = false,
  stripLeadingAt = false,
  invalid = false,
  onValuesChange,
  onInputValueChange,
}: {
  readonly id: string;
  readonly values: ReadonlyArray<string>;
  readonly inputValue: string;
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly mono?: boolean;
  readonly dashed?: boolean;
  readonly splitOnSpace?: boolean;
  readonly stripLeadingAt?: boolean;
  readonly invalid?: boolean;
  readonly onValuesChange: (next: Array<string>) => void;
  readonly onInputValueChange: (next: string) => void;
}) {
  const t = useUiTranslation();

  const commit = (raw: string) => {
    const next = appendUniqueTags(values, raw, splitOnSpace, stripLeadingAt);
    if (next.length !== values.length) onValuesChange(next);
    onInputValueChange("");
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (
      event.key === "Enter" ||
      event.key === "," ||
      event.key === "，" ||
      (splitOnSpace && event.key === " ")
    ) {
      if (inputValue.trim().length > 0) {
        event.preventDefault();
        commit(inputValue);
      } else if (event.key === "Enter") {
        event.preventDefault();
      }
      return;
    }
    if (event.key === "Backspace" && inputValue.length === 0 && values.length > 0) {
      event.preventDefault();
      onValuesChange(values.slice(0, -1));
    }
  };

  return (
    <div
      className={cn(
        "flex min-h-8 flex-wrap items-center gap-1 rounded-lg border border-input bg-background p-1 text-xs text-foreground shadow-xs/5 ring-ring/24 transition-shadow focus-within:border-ring focus-within:ring-2 focus-within:ring-inset dark:bg-input/32",
        invalid && "border-destructive focus-within:border-destructive",
        disabled && "pointer-events-none opacity-64",
      )}
    >
      {values.map((item) => (
        <span
          key={item}
          className={cn(
            "inline-flex max-w-full items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs leading-tight",
            dashed
              ? "border border-dashed border-border text-muted-foreground"
              : "bg-muted/80 text-foreground",
            mono && "font-mono",
          )}
        >
          <span className="truncate">{item}</span>
          <button
            type="button"
            disabled={disabled}
            aria-label={t("Remove {name}", { name: item })}
            className="rounded-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            onClick={() => onValuesChange(values.filter((entry) => entry !== item))}
          >
            <XIcon className="size-3" />
          </button>
        </span>
      ))}
      <input
        id={id}
        type="text"
        value={inputValue}
        disabled={disabled}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        aria-invalid={invalid}
        placeholder={values.length === 0 ? placeholder : ""}
        className={cn(
          "min-w-28 flex-1 bg-transparent px-1.5 py-0.5 text-xs text-foreground outline-none placeholder:text-placeholder",
          mono && "font-mono",
        )}
        onChange={(event) => onInputValueChange(event.target.value)}
        onKeyDown={handleKeyDown}
        onBlur={() => {
          if (inputValue.trim().length > 0) commit(inputValue);
        }}
      />
    </div>
  );
}

interface EditorState {
  readonly key: string;
  readonly manualDraft: Array<string>;
  readonly manualInput: string;
  readonly manualTouched: boolean;
  readonly ignoredDraft: Array<string>;
  readonly ignoredInput: string;
}

export function MeituanDefaultReviewersSection({
  environmentId,
  enabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
}) {
  const t = useUiTranslation();
  const policy = useEnvironmentSettings(environmentId, (settings) => settings.pullRequestReviewers);
  const query = useEnvironmentQuery(
    sourceControlEnvironment.repositoryReviewers({
      environmentId,
      input: { provider: MEITUAN_PROVIDER },
    }),
  );

  const canSaveSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const canSync = useAtomValue(
    sourceControlEnvironment.syncRepositoryReviewers.permissionAtom(environmentId),
  );
  const canUpdate = useAtomValue(
    sourceControlEnvironment.updateRepositoryReviewers.permissionAtom(environmentId),
  );
  const canDelete = useAtomValue(
    sourceControlEnvironment.deleteRepositoryReviewers.permissionAtom(environmentId),
  );

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const syncReviewers = useAtomCommand(sourceControlEnvironment.syncRepositoryReviewers, {
    reportFailure: false,
  });
  const updateReviewers = useAtomCommand(sourceControlEnvironment.updateRepositoryReviewers, {
    reportFailure: false,
  });
  const deleteReviewers = useAtomCommand(sourceControlEnvironment.deleteRepositoryReviewers, {
    reportFailure: false,
  });

  const [savingPolicy, setSavingPolicy] = useState(false);
  const [syncingAll, setSyncingAll] = useState(false);
  const [syncingKey, setSyncingKey] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);

  const entries = query.data?.entries ?? [];
  const importedCount = entries.filter((entry) => entry.imported).length;
  const intervalHours = policy.autoSyncIntervalHours;
  const intervalOptions = SYNC_INTERVAL_PRESETS.includes(
    intervalHours as (typeof SYNC_INTERVAL_PRESETS)[number],
  )
    ? [...SYNC_INTERVAL_PRESETS]
    : [...SYNC_INTERVAL_PRESETS, intervalHours].toSorted((a, b) => a - b);

  const savePolicyPatch = async (patch: Partial<typeof policy>) => {
    if (!enabled || !canSaveSettings || savingPolicy) return;
    setSavingPolicy(true);
    setActionError(null);
    const result = await updateSettings({
      environmentId,
      input: { patch: { pullRequestReviewers: patch } },
    });
    setSavingPolicy(false);
    if (result._tag !== "Success") {
      setActionError(t("Could not save default reviewer settings. Try again."));
    }
  };

  const handleSyncAll = async () => {
    if (!enabled || !canSync || syncingAll) return;
    setSyncingAll(true);
    setActionError(null);
    const result = await syncReviewers({
      environmentId,
      input: { provider: MEITUAN_PROVIDER },
    });
    setSyncingAll(false);
    if (result._tag === "Success") {
      query.refresh();
    } else {
      setActionError(t("Could not sync default reviewers. Try again."));
    }
  };

  const handleSyncOne = async (entry: RepositoryReviewersEntry) => {
    const key = repoEntryKey(entry);
    if (!enabled || !canSync || syncingAll || syncingKey !== null) return;
    setSyncingKey(key);
    setActionError(null);
    const result = await syncReviewers({
      environmentId,
      input: {
        provider: entry.provider,
        host: entry.host,
        repository: entry.repository,
      },
    });
    setSyncingKey(null);
    if (result._tag === "Success") {
      query.refresh();
    } else {
      setActionError(t("Could not sync default reviewers. Try again."));
    }
  };

  const openEditor = (entry: RepositoryReviewersEntry) => {
    const key = repoEntryKey(entry);
    if (editor?.key === key) {
      setEditor(null);
      return;
    }
    setActionError(null);
    setEditor({
      key,
      manualDraft: entry.manualReviewers ? [...entry.manualReviewers] : [],
      manualInput: "",
      manualTouched: false,
      ignoredDraft: [...entry.ignoredChecks],
      ignoredInput: "",
    });
  };

  const invalidManualReviewers =
    editor === null
      ? []
      : appendUniqueTags(editor.manualDraft, editor.manualInput, true, true).filter(
          (login) => !readMeituanCodeMis({ mis: login }),
        );
  const manualReviewersInvalid = invalidManualReviewers.length > 0;

  const handleSaveEdit = async (entry: RepositoryReviewersEntry) => {
    const key = repoEntryKey(entry);
    if (
      !editor ||
      editor.key !== key ||
      !enabled ||
      !canUpdate ||
      savingKey !== null ||
      manualReviewersInvalid
    ) {
      return;
    }

    const finalManual = appendUniqueTags(editor.manualDraft, editor.manualInput, true, true);
    const finalIgnored = appendUniqueTags(editor.ignoredDraft, editor.ignoredInput, false);
    const manualChanged =
      editor.manualTouched ||
      editor.manualInput.trim().length > 0 ||
      entry.manualReviewers !== null;

    setSavingKey(key);
    setActionError(null);
    const result = await updateReviewers({
      environmentId,
      input: {
        provider: entry.provider,
        host: entry.host,
        repository: entry.repository,
        ...(manualChanged ? { manualReviewers: finalManual.length > 0 ? finalManual : null } : {}),
        ignoredChecks: finalIgnored,
      },
    });
    setSavingKey(null);
    if (result._tag === "Success") {
      setEditor(null);
      query.refresh();
    } else {
      setActionError(t("Could not save repository reviewer settings. Try again."));
    }
  };

  const handleRestoreAuto = async (entry: RepositoryReviewersEntry) => {
    const key = repoEntryKey(entry);
    if (!enabled || !canUpdate || savingKey !== null) return;
    setSavingKey(key);
    setActionError(null);
    // Only clear manualReviewers so ignoredChecks remain untouched.
    const result = await updateReviewers({
      environmentId,
      input: {
        provider: entry.provider,
        host: entry.host,
        repository: entry.repository,
        manualReviewers: null,
      },
    });
    setSavingKey(null);
    if (result._tag === "Success") {
      setEditor(null);
      query.refresh();
    } else {
      setActionError(t("Could not restore automatic sync. Try again."));
    }
  };

  const handleDelete = async (entry: RepositoryReviewersEntry) => {
    const key = repoEntryKey(entry);
    if (!enabled || !canDelete || deletingKey !== null) return;
    setDeletingKey(key);
    setActionError(null);
    const result = await deleteReviewers({
      environmentId,
      input: {
        provider: entry.provider,
        host: entry.host,
        repository: entry.repository,
      },
    });
    setDeletingKey(null);
    if (result._tag === "Success") {
      if (editor?.key === key) setEditor(null);
      query.refresh();
    } else {
      setActionError(t("Could not remove repository record. Try again."));
    }
  };

  return (
    <SettingsSection
      id="meituan-default-reviewers"
      title={t("Default reviewers")}
      headerAction={
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={!enabled || !canSync || syncingAll || importedCount === 0}
          onClick={() => void handleSyncAll()}
        >
          {syncingAll ? <Spinner /> : <RefreshCwIcon className="size-3.5" />}
          {t(syncingAll ? "Syncing…" : "Sync now")}
        </Button>
      }
    >
      <SettingsRow
        title={t("Auto-refresh expired cache")}
        control={
          <div className="flex items-center gap-2.5">
            <Select
              value={String(intervalHours)}
              disabled={!enabled || !canSaveSettings || savingPolicy || !policy.autoSync}
              onValueChange={(next) => {
                if (!next) return;
                const parsed = Number.parseInt(next, 10);
                if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 168) {
                  void savePolicyPatch({ autoSyncIntervalHours: parsed });
                }
              }}
            >
              <SelectTrigger
                size="xs"
                aria-label={t("Cache refresh interval")}
                className="w-20 min-w-20!"
              >
                <SelectValue>{intervalLabel(intervalHours)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end">
                {intervalOptions.map((hours) => (
                  <SelectItem key={hours} value={String(hours)}>
                    {intervalLabel(hours)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Switch
              aria-label={t("Auto-refresh expired cache")}
              checked={policy.autoSync}
              disabled={!enabled || !canSaveSettings || savingPolicy}
              onCheckedChange={(checked) => void savePolicyPatch({ autoSync: checked })}
            />
          </div>
        }
      />
      <SettingsRow
        title={t("Auto-assign when checks pass")}
        control={
          <Switch
            aria-label={t("Auto-assign when checks pass")}
            checked={policy.autoAssignOnChecksPass}
            disabled={!enabled || !canSaveSettings || savingPolicy}
            onCheckedChange={(checked) => void savePolicyPatch({ autoAssignOnChecksPass: checked })}
          />
        }
      />

      {actionError ? (
        <div role="alert" className="px-3 py-2.5 text-xs text-destructive sm:px-4">
          {actionError}
        </div>
      ) : null}

      {query.isPending && entries.length === 0 ? (
        <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground sm:px-4">
          <Spinner size="xs" tone="muted" />
          <span>{t("Loading imported repositories…")}</span>
        </div>
      ) : query.error && entries.length === 0 ? (
        <div className="flex items-center justify-between gap-3 px-3 py-3 text-xs text-destructive sm:px-4">
          <span role="alert" className="min-w-0 truncate">
            {query.error}
          </span>
          <Button type="button" size="xs" variant="ghost" onClick={query.refresh}>
            {t("Retry")}
          </Button>
        </div>
      ) : entries.length === 0 ? (
        <div className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
          {t("No imported Meituan repositories found.")}
        </div>
      ) : (
        entries.map((entry) => {
          const key = repoEntryKey(entry);
          const isEditing = editor?.key === key;
          const isManual = entry.manualReviewers !== null && entry.manualReviewers.length > 0;
          const isRowSyncing = syncingKey === key;
          const isRowSaving = savingKey === key;
          const isRowDeleting = deletingKey === key;
          const rowBusy = isRowSyncing || isRowSaving || isRowDeleting;

          return (
            <div key={key} className="px-3 py-3 sm:px-4">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <span
                    data-privacy="project"
                    className="truncate font-mono text-xs font-medium text-foreground"
                  >
                    {entry.repository}
                  </span>
                  {!entry.imported ? (
                    <Badge size="sm" variant="outline">
                      {t("Project removed")}
                    </Badge>
                  ) : null}
                  {isManual ? (
                    <Badge size="sm" variant="info">
                      {t("Manually specified")}
                    </Badge>
                  ) : entry.lastError ? (
                    <Badge size="sm" variant="error">
                      {t("Sync failed")}
                    </Badge>
                  ) : entry.syncedAt ? (
                    <span className="text-xs text-muted-foreground">
                      {t("Auto-synced")} · <RelativeTime timestamp={entry.syncedAt} />
                    </span>
                  ) : (
                    <span className="text-xs text-muted-foreground">{t("Not synced")}</span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={!enabled || !canUpdate || rowBusy}
                    onClick={() => openEditor(entry)}
                  >
                    {t(isEditing ? "Close" : "Edit")}
                  </Button>
                  {entry.imported ? (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={t("Refresh {repository}", { repository: entry.repository })}
                      disabled={!enabled || !canSync || syncingAll || rowBusy}
                      onClick={() => void handleSyncOne(entry)}
                    >
                      {isRowSyncing ? <Spinner /> : <RefreshCwIcon className="size-3.5" />}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-destructive"
                      aria-label={t("Remove {repository}", { repository: entry.repository })}
                      disabled={!enabled || !canDelete || rowBusy}
                      onClick={() => void handleDelete(entry)}
                    >
                      {isRowDeleting ? <Spinner /> : <Trash2Icon className="size-3.5" />}
                    </Button>
                  )}
                </div>
              </div>

              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                {entry.effectiveReviewers.length > 0 ? (
                  entry.effectiveReviewers.map((reviewer) => (
                    <span
                      key={reviewer}
                      className="rounded-sm bg-muted/70 px-1.5 py-0.5 font-mono text-2xs text-foreground"
                    >
                      {reviewer}
                    </span>
                  ))
                ) : (
                  <span className="text-muted-foreground">{t("No default reviewers")}</span>
                )}
                {entry.ignoredChecks.map((checkName) => (
                  <span
                    key={checkName}
                    className="inline-flex items-center rounded-sm border border-dashed border-border px-1.5 py-0.5 text-2xs text-muted-foreground"
                  >
                    {t("Ignore check")}: {checkName}
                  </span>
                ))}
              </div>

              {entry.lastError ? (
                <SharedTooltipTrigger
                  render={<p className="mt-1 truncate text-xs text-destructive" />}
                  label={entry.lastError}
                >
                  {entry.lastError}
                </SharedTooltipTrigger>
              ) : null}

              {isEditing && editor ? (
                <div className="mt-3 grid gap-3 border-t border-border/50 pt-3">
                  <div className="grid gap-1.5">
                    <label
                      htmlFor={`manual-reviewers-${key}`}
                      className="text-xs font-medium text-foreground"
                    >
                      {t("Manual reviewers")}
                    </label>
                    <TagInput
                      id={`manual-reviewers-${key}`}
                      values={editor.manualDraft}
                      inputValue={editor.manualInput}
                      placeholder={t("Enter MIS login and press Enter")}
                      disabled={isRowSaving}
                      mono
                      splitOnSpace
                      stripLeadingAt
                      invalid={manualReviewersInvalid}
                      onValuesChange={(next) =>
                        setEditor((current) =>
                          current
                            ? { ...current, manualDraft: next, manualTouched: true }
                            : current,
                        )
                      }
                      onInputValueChange={(next) =>
                        setEditor((current) =>
                          current ? { ...current, manualInput: next } : current,
                        )
                      }
                    />
                    {manualReviewersInvalid ? (
                      <p role="alert" className="text-xs text-destructive">
                        {t(
                          "Use letters, numbers, dots, underscores or hyphens, starting with a letter.",
                        )}
                      </p>
                    ) : entry.manualReviewers === null && entry.autoReviewers.length > 0 ? (
                      <p className="text-xs text-muted-foreground">
                        {t("Leave empty to keep auto-synced reviewers ({reviewers}).", {
                          reviewers: entry.autoReviewers.join(", "),
                        })}
                      </p>
                    ) : null}
                  </div>

                  <div className="grid gap-1.5">
                    <label
                      htmlFor={`ignored-checks-${key}`}
                      className="text-xs font-medium text-foreground"
                    >
                      {t("Ignored non-blocking checks")}
                    </label>
                    <TagInput
                      id={`ignored-checks-${key}`}
                      values={editor.ignoredDraft}
                      inputValue={editor.ignoredInput}
                      placeholder={t("e.g. Watt 代码质量检测, press Enter")}
                      disabled={isRowSaving}
                      dashed
                      onValuesChange={(next) =>
                        setEditor((current) =>
                          current ? { ...current, ignoredDraft: next } : current,
                        )
                      }
                      onInputValueChange={(next) =>
                        setEditor((current) =>
                          current ? { ...current, ignoredInput: next } : current,
                        )
                      }
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div className="flex items-center gap-2">
                      {entry.manualReviewers !== null ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost-muted"
                          className="-ml-2"
                          disabled={isRowSaving}
                          onClick={() => void handleRestoreAuto(entry)}
                        >
                          {t("Restore auto-sync")}
                        </Button>
                      ) : !entry.imported ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost-destructive"
                          className="-ml-2"
                          disabled={!canDelete || isRowDeleting}
                          onClick={() => void handleDelete(entry)}
                        >
                          {t("Remove record")}
                        </Button>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={isRowSaving}
                        onClick={() => setEditor(null)}
                      >
                        {t("Cancel")}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        disabled={isRowSaving || manualReviewersInvalid}
                        onClick={() => void handleSaveEdit(entry)}
                      >
                        {isRowSaving ? <Spinner /> : null}
                        {t("Save")}
                      </Button>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })
      )}
    </SettingsSection>
  );
}
