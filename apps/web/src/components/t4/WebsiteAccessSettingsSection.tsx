import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  WebsiteCompanyId,
  type WebsiteGrant,
  type WebsiteOwnerScope,
  type WebsitePermission,
} from "@t3tools/contracts/websiteAccess";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import { EyeOffIcon, GlobeIcon, PauseIcon, PlayIcon, PlusIcon, ShieldOffIcon } from "lucide-react";
import { useState } from "react";

import { m } from "~/t4/messages";
import { ensureLocalApi } from "~/localApi";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { websiteAccessEnvironment } from "~/state/websiteAccess";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { useSettingsProjectGroups } from "../settings/useSettingsProjectGroups";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";

const PERSONAL_SCOPE_VALUE = "__personal__";

const PERMISSION_OPTIONS: ReadonlyArray<{
  readonly value: WebsitePermission;
  readonly label: string | Msg;
}> = [
  { value: "off", label: msg({ context: "website access permission" })`Off` },
  { value: "read-only", label: msg({ context: "website access permission" })`Read only` },
  {
    value: "ask-before-changes",
    label: msg({ context: "website access permission" })`Ask before changes`,
  },
  { value: "full-access", label: msg({ context: "website access permission" })`Full access` },
];

const STATUS_VARIANTS: Record<WebsiteGrant["status"], "success" | "warning" | "info" | "error"> = {
  active: "success",
  paused: "warning",
  "human-signin": "info",
  revoked: "error",
};

const STATUS_LABELS: Record<WebsiteGrant["status"], string | Msg> = {
  active: msg({ context: "website grant status" })`Active`,
  paused: msg({ context: "website grant status" })`Paused`,
  "human-signin": msg({ context: "website grant status" })`Private sign-in`,
  revoked: msg({ context: "website grant status" })`Revoked`,
};

export function WebsiteAccessSettingsSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const grantsQuery = useEnvironmentQuery(
    websiteAccessEnvironment.grants({ environmentId, input: {} }),
  );
  const recipesQuery = useEnvironmentQuery(
    websiteAccessEnvironment.recipes({ environmentId, input: {} }),
  );
  const canManage = useAtomValue(websiteAccessEnvironment.addGrant.permissionAtom(environmentId));
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogSession, setDialogSession] = useState(0);
  const projectGroups = useSettingsProjectGroups().filter((group) => !group.archived);

  const companyLabels: Record<string, string> = {};
  const companyChoices: Array<{ readonly id: string; readonly name: string }> = [];
  for (const group of projectGroups) {
    for (const ref of group.memberProjectRefs) {
      if (ref.environmentId === environmentId && !(ref.projectId in companyLabels)) {
        companyLabels[ref.projectId] = group.displayName;
        companyChoices.push({ id: ref.projectId, name: group.displayName });
      }
    }
  }

  const recipeCounts = new Map<string, number>();
  for (const recipe of recipesQuery.data?.recipes ?? []) {
    recipeCounts.set(recipe.grantId, (recipeCounts.get(recipe.grantId) ?? 0) + 1);
  }

  function openAddDialog() {
    setDialogSession((count) => count + 1);
    setDialogOpen(true);
  }

  return (
    <>
      <SettingsSection
        title={gt`Website Access`}
        headerAction={
          canManage ? (
            <Button size="xs" variant="outline" onClick={openAddDialog}>
              <PlusIcon className="size-3" aria-hidden />
              <T>Add website</T>
            </Button>
          ) : null
        }
      >
        {grantsQuery.error ? (
          <SettingsRow title={gt`Could not load website grants`} description={grantsQuery.error} />
        ) : !grantsQuery.data ? (
          <SettingsRow title={gt`Loading website grants…`} role="status" />
        ) : grantsQuery.data.grants.length === 0 ? (
          <SettingsRow
            title={gt`No website grants yet`}
            description={gt`Add any website URL to allow authorized agents to read or act within its origin allowlist.`}
          />
        ) : (
          grantsQuery.data.grants.map((grant) => (
            <WebsiteGrantRow
              key={grant.id}
              environmentId={environmentId}
              grant={grant}
              companyLabels={companyLabels}
              recipeCount={recipeCounts.get(grant.id) ?? 0}
              canManage={canManage}
            />
          ))
        )}
      </SettingsSection>
      {canManage ? (
        <AddWebsiteGrantDialog
          key={dialogSession}
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          environmentId={environmentId}
          companyChoices={companyChoices}
        />
      ) : null}
    </>
  );
}

function WebsiteGrantRow({
  environmentId,
  grant,
  companyLabels,
  recipeCount,
  canManage,
}: {
  readonly environmentId: EnvironmentId;
  readonly grant: WebsiteGrant;
  readonly companyLabels: Readonly<Record<string, string>>;
  readonly recipeCount: number;
  readonly canManage: boolean;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const updateGrant = useAtomCommand(websiteAccessEnvironment.updateGrant, {
    label: "update website grant",
  });
  const pauseGrant = useAtomCommand(websiteAccessEnvironment.pauseGrant, {
    label: "pause website grant",
  });
  const resumeGrant = useAtomCommand(websiteAccessEnvironment.resumeGrant, {
    label: "resume website grant",
  });
  const enterSignIn = useAtomCommand(websiteAccessEnvironment.enterHumanSignIn, {
    label: "enter human sign-in mode",
  });
  const exitSignIn = useAtomCommand(websiteAccessEnvironment.exitHumanSignIn, {
    label: "exit human sign-in mode",
  });
  const revokeGrant = useAtomCommand(websiteAccessEnvironment.revokeGrant, {
    label: "revoke website grant",
  });
  const [busy, setBusy] = useState(false);

  const scopeLabel =
    grant.ownerScope._tag === "personal"
      ? gt`Personal`
      : (companyLabels[grant.ownerScope.companyId] ?? grant.ownerScope.companyId);

  const permissionOption = PERMISSION_OPTIONS.find((option) => option.value === grant.permission);
  const permissionLabel = permissionOption
    ? resolveMessage(permissionOption.label)
    : grant.permission;

  async function runAction(action: () => Promise<unknown>, errorTitle: string) {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: errorTitle,
        description: error instanceof Error ? error.message : String(error),
      });
    }
    setBusy(false);
  }

  async function handleRevoke() {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      m(
        msg`Revoke agent access for ${{ name: grant.label }}? Active and queued agent actions on this website will be blocked immediately.`,
      ),
      { variant: "destructive" },
    );
    if (!confirmed) return;
    await runAction(
      () => revokeGrant({ environmentId, input: { grantId: grant.id } }),
      m(msg("Could not revoke website grant")),
    );
  }

  const isRevoked = grant.status === "revoked";

  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 truncate">{grant.label}</span>
          <Badge size="sm" variant={STATUS_VARIANTS[grant.status]}>
            {resolveMessage(STATUS_LABELS[grant.status])}
          </Badge>
          <Badge size="sm" variant="outline">
            {scopeLabel}
          </Badge>
          {recipeCount > 0 ? (
            <Badge size="sm" variant="secondary">
              <T>
                <Var>{recipeCount}</Var> recipes
              </T>
            </Badge>
          ) : null}
        </span>
      }
      description={grant.allowedOrigins.join(" · ")}
      control={
        canManage && !isRevoked ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <Select
              value={grant.permission}
              disabled={busy}
              onValueChange={(nextValue) => {
                if (typeof nextValue !== "string") return;
                void runAction(
                  () =>
                    updateGrant({
                      environmentId,
                      input: {
                        grantId: grant.id,
                        permission: nextValue as WebsitePermission,
                      },
                    }),
                  m(msg("Could not update website permission")),
                );
              }}
            >
              <SelectTrigger aria-label={gt`Permission for ${{ name: grant.label }}`} size="sm">
                <SelectValue>{permissionLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {PERMISSION_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {resolveMessage(option.label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {grant.status === "human-signin" ? (
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    () => exitSignIn({ environmentId, input: { grantId: grant.id } }),
                    m(msg("Could not resume agent access")),
                  )
                }
              >
                <PlayIcon className="size-3" aria-hidden />
                <T>Finish sign-in</T>
              </Button>
            ) : (
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    () => enterSignIn({ environmentId, input: { grantId: grant.id } }),
                    m(msg("Could not pause for private sign-in")),
                  )
                }
              >
                <EyeOffIcon className="size-3" aria-hidden />
                <T>Private sign-in</T>
              </Button>
            )}
            {grant.status === "paused" ? (
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    () => resumeGrant({ environmentId, input: { grantId: grant.id } }),
                    m(msg("Could not resume website grant")),
                  )
                }
              >
                <PlayIcon className="size-3" aria-hidden />
                <T>Resume</T>
              </Button>
            ) : grant.status === "active" ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    () => pauseGrant({ environmentId, input: { grantId: grant.id } }),
                    m(msg("Could not pause website grant")),
                  )
                }
              >
                <PauseIcon className="size-3" aria-hidden />
                <T>Pause</T>
              </Button>
            ) : null}
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => void handleRevoke()}>
              <ShieldOffIcon className="size-3" aria-hidden />
              <T>Revoke</T>
            </Button>
          </div>
        ) : null
      }
    />
  );
}

function AddWebsiteGrantDialog({
  open,
  onOpenChange,
  environmentId,
  companyChoices,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly companyChoices: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const addGrant = useAtomCommand(websiteAccessEnvironment.addGrant, {
    label: "add website grant",
  });
  const [url, setUrl] = useState("");
  const [label, setLabel] = useState("");
  const [extraOrigins, setExtraOrigins] = useState("");
  const [scopeValue, setScopeValue] = useState<string>(PERSONAL_SCOPE_VALUE);
  const [permission, setPermission] = useState<WebsitePermission>("read-only");
  const [submitting, setSubmitting] = useState(false);

  const selectedScopeLabel =
    scopeValue === PERSONAL_SCOPE_VALUE
      ? gt`Personal`
      : (companyChoices.find((choice) => choice.id === scopeValue)?.name ?? scopeValue);

  const selectedPermissionOption = PERMISSION_OPTIONS.find((option) => option.value === permission);
  const selectedPermissionLabel = selectedPermissionOption
    ? resolveMessage(selectedPermissionOption.label)
    : permission;

  async function handleSubmit() {
    const trimmedUrl = url.trim();
    const trimmedLabel = label.trim();
    if (!trimmedUrl || !trimmedLabel) return;

    const ownerScope: WebsiteOwnerScope =
      scopeValue === PERSONAL_SCOPE_VALUE
        ? { _tag: "personal" }
        : { _tag: "company", companyId: WebsiteCompanyId.make(scopeValue) };

    const parsedExtraOrigins = extraOrigins
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    setSubmitting(true);
    try {
      await addGrant({
        environmentId,
        input: {
          url: trimmedUrl,
          label: trimmedLabel,
          ownerScope,
          permission,
          authorizedAgents: { _tag: "all-in-company" },
          ...(parsedExtraOrigins.length > 0 ? { allowedOrigins: parsedExtraOrigins } : {}),
        },
      });
      onOpenChange(false);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not add website grant")),
        description: error instanceof Error ? error.message : String(error),
      });
    }
    setSubmitting(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Add website</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Agents can only access the allowed origin(s) and must obey the selected permission
              tier.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="t4-website-url">
                <T>Website URL</T>
              </Label>
              <Input
                id="t4-website-url"
                value={url}
                placeholder="https://portal.example.com"
                onChange={(event) => setUrl(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="t4-website-label">
                <T>Display name</T>
              </Label>
              <Input
                id="t4-website-label"
                value={label}
                placeholder={gt`Supplier Portal`}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="t4-website-scope">
                  <T>Scope</T>
                </Label>
                <Select
                  value={scopeValue}
                  onValueChange={(next) => {
                    if (typeof next === "string") setScopeValue(next);
                  }}
                >
                  <SelectTrigger id="t4-website-scope" size="sm">
                    <SelectValue>{selectedScopeLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={PERSONAL_SCOPE_VALUE}>
                      <T>Personal</T>
                    </SelectItem>
                    {companyChoices.map((choice) => (
                      <SelectItem key={choice.id} value={choice.id}>
                        {choice.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="t4-website-permission">
                  <T>Permission</T>
                </Label>
                <Select
                  value={permission}
                  onValueChange={(next) => {
                    if (typeof next === "string") setPermission(next as WebsitePermission);
                  }}
                >
                  <SelectTrigger id="t4-website-permission" size="sm">
                    <SelectValue>{selectedPermissionLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {PERMISSION_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {resolveMessage(option.label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="t4-website-extra-origins">
                <T>Additional allowed origins (optional)</T>
              </Label>
              <Input
                id="t4-website-extra-origins"
                value={extraOrigins}
                placeholder="https://auth.example.com, https://api.example.com"
                onChange={(event) => setExtraOrigins(event.target.value)}
              />
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            <T context="verb">Cancel</T>
          </Button>
          <Button
            disabled={submitting || url.trim().length === 0 || label.trim().length === 0}
            onClick={() => void handleSubmit()}
          >
            <T>Save website</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
