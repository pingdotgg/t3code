import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatCleanAppName } from "@t3tools/contracts/computer";
import type { CuaApplication } from "@t3tools/contracts/cua";
import type { SurfaceAccessTier, SurfaceGrant, SurfaceKind } from "@t3tools/contracts/surface";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { Link } from "@tanstack/react-router";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ClockIcon,
  GlobeIcon,
  Loader2Icon,
  MonitorIcon,
  PlusIcon,
  ShieldCheckIcon,
  SmartphoneIcon,
  Trash2Icon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { computerEnvironment } from "../../state/computer";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export type SurfaceStatusTone = "ready" | "installing" | "pending" | "attention" | "off";

export interface SurfaceStatusCardProps {
  readonly surface: SurfaceKind;
  readonly tone: SurfaceStatusTone;
  readonly badgeLabel: string;
  readonly title: string;
  readonly description: string;
  readonly progress?:
    | { readonly current: number; readonly total: number; readonly label: string }
    | undefined;
  readonly action?: ReactNode;
}

const SURFACE_ICONS = {
  browser: GlobeIcon,
  computer: MonitorIcon,
  device: SmartphoneIcon,
} as const;

const BADGE_VARIANTS: Readonly<
  Record<SurfaceStatusTone, "success" | "info" | "warning" | "secondary">
> = {
  ready: "success",
  installing: "info",
  pending: "info",
  attention: "warning",
  off: "secondary",
};

/** Standardized top-of-page readiness & automatic-setup banner shared by Browser, Computer, and Devices. */
export function SurfaceStatusCard({
  surface,
  tone,
  badgeLabel,
  title,
  description,
  progress,
  action,
}: SurfaceStatusCardProps) {
  const Icon = SURFACE_ICONS[surface];
  const percent =
    progress && progress.total > 0
      ? Math.min(100, Math.max(0, Math.round((progress.current / progress.total) * 100)))
      : null;

  return (
    <div className="rounded-xl border border-border/80 bg-card/60 px-4 py-3.5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-background">
            <Icon className="size-4 text-foreground" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-medium text-foreground">{title}</h2>
              <Badge variant={BADGE_VARIANTS[tone]} size="sm">
                {tone === "installing" ? (
                  <Loader2Icon className="size-3 animate-spin" />
                ) : tone === "pending" ? (
                  <ClockIcon className="size-3" />
                ) : tone === "ready" ? (
                  <CheckCircle2Icon className="size-3" />
                ) : tone === "attention" ? (
                  <AlertCircleIcon className="size-3" />
                ) : null}
                <span>{badgeLabel}</span>
              </Badge>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
          </div>
        </div>
        {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
      </div>
      {percent !== null && progress ? (
        <div className="mt-3 space-y-1.5">
          <div className="flex items-center justify-between text-2xs text-muted-foreground">
            <span>{progress.label}</span>
            <span className="tabular-nums">{percent}%</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-200"
              style={{ width: `${percent}%` }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Compact 3-surface switcher strip showing the clean separation across Browser, Computer, and Devices. */
export function SurfaceRoutingStrip({ active }: { readonly active: SurfaceKind }) {
  const gt = useGT();
  const items: ReadonlyArray<{
    readonly surface: SurfaceKind;
    readonly to: "/settings/browser" | "/settings/computer" | "/settings/devices";
    readonly label: string;
    readonly scope: string;
  }> = [
    {
      surface: "browser",
      to: "/settings/browser",
      label: gt`Browser`,
      scope: gt`Web pages & tabs`,
    },
    {
      surface: "computer",
      to: "/settings/computer",
      label: gt`Computer`,
      scope: gt`Native desktop apps`,
    },
    {
      surface: "device",
      to: "/settings/devices",
      label: gt`Devices`,
      scope: gt`iOS & Android simulators`,
    },
  ];

  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
      {items.map((item) => {
        const Icon = SURFACE_ICONS[item.surface];
        const isCurrent = item.surface === active;
        return (
          <Link
            key={item.surface}
            to={item.to}
            replace
            aria-current={isCurrent ? "page" : undefined}
            className={cn(
              "flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors",
              isCurrent
                ? "border-primary/40 bg-primary/5 text-foreground"
                : "border-border/70 bg-card/40 text-muted-foreground hover:border-border hover:bg-card/80 hover:text-foreground",
            )}
          >
            <Icon className="size-4 shrink-0" />
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-foreground">{item.label}</div>
              <div className="truncate text-2xs text-muted-foreground">{item.scope}</div>
            </div>
          </Link>
        );
      })}
    </div>
  );
}

const TIER_LABELS: Readonly<Record<SurfaceGrant["tier"], string | Msg>> = {
  view: msg("View"),
  act: msg("Act"),
  full: msg("Full"),
};

const COMPUTER_PRESET_LABELS: Readonly<Record<SurfaceAccessTier, string | Msg>> = {
  view: msg("Start & watch only"),
  act: msg("Click & type"),
  full: msg("Full control"),
};

const COMPUTER_PRESET_ORDER: ReadonlyArray<SurfaceAccessTier> = ["view", "act", "full"];

const SCOPE_LABELS: Readonly<Record<SurfaceGrant["scope"], string | Msg>> = {
  always: msg("Always"),
  project: msg("Project"),
  thread: msg("Thread"),
};

export function SurfaceGrantsSection({
  environmentId,
  surface,
  grants,
  availableApps,
  title,
  description,
  emptyMessage,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly surface: SurfaceKind;
  readonly grants: ReadonlyArray<SurfaceGrant> | undefined;
  readonly availableApps?: ReadonlyArray<CuaApplication> | undefined;
  readonly title: string;
  readonly description: string;
  readonly emptyMessage: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const grantPermission = useAtomCommand(computerEnvironment.grantPermission, {
    reportFailure: false,
  });
  const revokeGrant = useAtomCommand(computerEnvironment.revokeGrant, { reportFailure: false });
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [savingTarget, setSavingTarget] = useState<string | null>(null);
  const [newAppInput, setNewAppInput] = useState("");
  const [newAppTier, setNewAppTier] = useState<SurfaceAccessTier>("act");
  if (grants === undefined) return null;
  const filtered = grants.filter((grant) => grant.surface === surface);
  const existingTargets = new Set(
    filtered.flatMap((grant) =>
      [grant.target, grant.targetLabel]
        .filter((v): v is string => Boolean(v))
        .map((v) => v.toLowerCase()),
    ),
  );
  const suggestedApps =
    surface === "computer"
      ? (availableApps ?? []).filter(
          (app) =>
            !existingTargets.has(app.name.toLowerCase()) &&
            !(app.bundleId && existingTargets.has(app.bundleId.toLowerCase())),
        )
      : [];

  const handleSavePreset = async (
    target: string,
    tier: SurfaceAccessTier,
    targetLabel?: string,
  ) => {
    const trimmed = target.trim();
    if (environmentId === null || trimmed.length === 0 || savingTarget !== null) return;
    setSavingTarget(trimmed);
    const result = await grantPermission({
      environmentId,
      input: {
        surface,
        target: trimmed,
        ...(targetLabel ? { targetLabel } : {}),
        tier,
      },
    });
    setSavingTarget(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Permission saved`,
        description: `${targetLabel ?? trimmed} · ${messages(
          surface === "computer" ? COMPUTER_PRESET_LABELS[tier] : TIER_LABELS[tier],
        )}`,
      });
      return true;
    }
    toastManager.add({
      type: "error",
      title: gt`Could not save permission`,
      description: String(squashAtomCommandFailure(result)),
    });
    return false;
  };

  const handleAddApp = async () => {
    const trimmed = newAppInput.trim();
    if (trimmed.length === 0) return;
    const matched = (availableApps ?? []).find(
      (app) =>
        app.name.toLowerCase() === trimmed.toLowerCase() ||
        app.bundleId?.toLowerCase() === trimmed.toLowerCase(),
    );
    const saved = await handleSavePreset(
      matched?.bundleId ?? trimmed,
      newAppTier,
      matched?.name ?? trimmed,
    );
    if (saved) {
      setNewAppInput("");
    }
  };

  const handleRevoke = async (grant: SurfaceGrant) => {
    if (environmentId === null || revokingId !== null) return;
    setRevokingId(grant.id);
    const result = await revokeGrant({ environmentId, input: { grantId: grant.id } });
    setRevokingId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Permission revoked`,
        description: grant.targetLabel ?? grant.target,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not revoke permission`,
      });
    }
  };

  return (
    <SettingsSection title={title} description={description}>
      {surface === "computer" && canOperate ? (
        <SettingsRow
          title={gt`Pre-approve an app`}
          description={gt`Pick a permission preset so agents can launch, watch, or control an app without prompting.`}
          control={
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <Input
                size="sm"
                className="w-40"
                value={newAppInput}
                onChange={(event) => setNewAppInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleAddApp();
                  }
                }}
                placeholder={gt`App name (e.g. Obsidian)`}
                aria-label={gt`App name or bundle ID`}
              />
              <Select
                value={newAppTier}
                onValueChange={(value) => {
                  if (value === "view" || value === "act" || value === "full") {
                    setNewAppTier(value);
                  }
                }}
              >
                <SelectTrigger size="sm" className="w-40" aria-label={gt`Permission preset`}>
                  <SelectValue>{messages(COMPUTER_PRESET_LABELS[newAppTier])}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {COMPUTER_PRESET_ORDER.map((tier) => (
                    <SelectItem hideIndicator key={tier} value={tier}>
                      {messages(COMPUTER_PRESET_LABELS[tier])}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Button
                size="xs"
                variant="outline"
                disabled={newAppInput.trim().length === 0 || savingTarget !== null}
                onClick={() => void handleAddApp()}
              >
                <PlusIcon className="size-3.5" />
                <span>{gt`Add`}</span>
              </Button>
            </div>
          }
        >
          {suggestedApps.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-2">
              <span className="text-2xs text-muted-foreground">{gt`Detected apps:`}</span>
              {suggestedApps.slice(0, 8).map((app) => (
                <Button
                  key={app.bundleId ?? app.name}
                  size="xs"
                  variant="ghost"
                  disabled={savingTarget !== null}
                  onClick={() =>
                    void handleSavePreset(app.bundleId ?? app.name, newAppTier, app.name)
                  }
                >
                  <PlusIcon className="size-3" />
                  <span>{app.name}</span>
                </Button>
              ))}
            </div>
          ) : null}
        </SettingsRow>
      ) : null}

      {filtered.length === 0 ? (
        <SettingsRow title={gt`No saved permissions`} description={emptyMessage} />
      ) : (
        filtered.map((grant) => {
          const displayTitle =
            surface === "computer"
              ? formatCleanAppName(grant.targetLabel ?? grant.target)
              : (grant.targetLabel ?? grant.target);
          return (
            <SettingsRow
              key={grant.id}
              title={displayTitle}
              description={
                surface === "computer"
                  ? undefined
                  : grant.targetLabel && grant.targetLabel !== grant.target
                    ? grant.target
                    : undefined
              }
              control={
                <div className="flex items-center gap-1.5">
                  {surface === "computer" && grant.scope === "always" && canOperate ? (
                    <Select
                      value={grant.tier}
                      disabled={savingTarget !== null}
                      onValueChange={(value) => {
                        if (
                          (value === "view" || value === "act" || value === "full") &&
                          value !== grant.tier
                        ) {
                          void handleSavePreset(grant.target, value, grant.targetLabel);
                        }
                      }}
                    >
                      <SelectTrigger size="sm" className="w-40" aria-label={gt`Permission preset`}>
                        <SelectValue>{messages(COMPUTER_PRESET_LABELS[grant.tier])}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {COMPUTER_PRESET_ORDER.map((tier) => (
                          <SelectItem hideIndicator key={tier} value={tier}>
                            {messages(COMPUTER_PRESET_LABELS[tier])}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  ) : (
                    <Badge variant="outline" size="sm">
                      {messages(
                        surface === "computer"
                          ? COMPUTER_PRESET_LABELS[grant.tier]
                          : TIER_LABELS[grant.tier],
                      )}
                    </Badge>
                  )}
                  <Badge variant="secondary" size="sm">
                    {messages(SCOPE_LABELS[grant.scope])}
                  </Badge>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!canOperate || revokingId !== null}
                    onClick={() => void handleRevoke(grant)}
                    aria-label={gt`Revoke permission`}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>
              }
            />
          );
        })
      )}

      <SettingsRow
        title={gt`Always protected`}
        description={gt`T3 Code's own windows, password managers, system keychains, lock screens, system security prompts, and the security, privacy, account, network, and sharing panes of System Settings can never be controlled by agents.`}
        control={
          <Badge variant="outline" size="sm">
            <ShieldCheckIcon className="size-3" />
            <span>{gt`Protected`}</span>
          </Badge>
        }
      />
    </SettingsSection>
  );
}
