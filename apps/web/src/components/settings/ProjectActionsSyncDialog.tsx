import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { fileBasename } from "@t3tools/shared/path";
import {
  planProjectActionsSync,
  projectActionsSyncTransform,
  takenProjectScriptIds,
} from "@t3tools/client-runtime/state/project-actions";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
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
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { isConnectedWithConfig } from "./scopedSettings";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useProjectScriptSettings } from "./useProjectScriptSettings";

export function ProjectActionsSyncDialog({
  group,
  initialProjectKey,
  onClose,
}: {
  group: Pick<SidebarProjectSnapshot, "memberProjects">;
  initialProjectKey: string | null;
  onClose: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { environments } = useEnvironments();
  const projects = useProjects();
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const members = group.memberProjects.map((project) => ({
    project,
    environment: environments.find((entry) => entry.environmentId === project.environmentId),
  }));
  const checkouts = members.map(({ project, environment }) => ({
    key: project.physicalProjectKey,
    label: environment
      ? `${settingsScopeEnvironmentLabel(environment, environments)} · ${project.workspaceRoot ?? project.title}`
      : (project.workspaceRoot ?? project.title),
    project,
    environment,
    config: environment && isConnectedWithConfig(environment) ? environment.serverConfig : null,
    writable: writable.has(project.environmentId),
  }));
  const [sourceKey, setSourceKey] = useState(
    initialProjectKey ?? checkouts.find((checkout) => checkout.config)?.key ?? null,
  );
  const { sources, source, scripts, destinations, targets, canSync } = planProjectActionsSync(
    checkouts,
    sourceKey,
  );
  const { saving, persist } = useProjectScriptSettings(targets);
  const label = (member: (typeof members)[number]) =>
    `${member.environment ? settingsScopeEnvironmentLabel(member.environment, environments) : (member.project.environmentLabel ?? member.project.environmentId)} · ${member.project.workspaceRoot ? fileBasename(member.project.workspaceRoot) : member.project.title}`;

  const sync = async () => {
    if (!source || !canSync || saving) return;
    const takenIds = takenProjectScriptIds(
      projects,
      environments.flatMap(({ serverConfig }) => serverConfig ?? []),
    );
    const result = await persist(projectActionsSyncTransform(scripts, takenIds));
    if (result._tag !== "Success") return;
    const count = scripts.length;
    const checkoutCount = targets.length;
    toastManager.add({
      type: "success",
      title: m(msg("Actions synced")),
      description: m(
        msg`Copied ${plural({ count }, { one: part`${{ count }} action`, other: part`${{ count }} actions` })} to ${plural({ checkouts: checkoutCount }, { one: part`${{ checkouts: checkoutCount }} checkout`, other: part`${{ checkouts: checkoutCount }} checkouts` })}.`,
      ),
    });
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Sync actions</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Copy actions once to this project's checkouts on other connected environments. Their
              action lists will be replaced. Shortcuts aren't copied.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-4">
            <div className="grid gap-2">
              <Label htmlFor="sync-actions-source">
                <T>Copy from</T>
              </Label>
              <Select
                value={sourceKey}
                disabled={saving}
                onValueChange={(value) => setSourceKey(value)}
              >
                <SelectTrigger id="sync-actions-source">
                  <SelectValue>{source ? label(source) : gt`Choose a checkout`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {sources.map((member) => (
                    <SelectItem key={member.key} value={member.key}>
                      {label(member)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {source ? (
                <p className="text-xs text-muted-foreground">
                  {scripts.length === 0
                    ? gt`This checkout has no actions. Syncing will clear the destination lists.`
                    : gt`${plural({ count: scripts.length }, { one: part`${{ count: scripts.length }} action`, other: part`${{ count: scripts.length }} actions` })}: ${{ names: scripts.map((script) => script.name).join(", ") }}`}
                </p>
              ) : null}
            </div>
            <div className="grid gap-2">
              <p className="text-sm font-medium">
                <T>Copy to</T>
              </p>
              <ul className="space-y-2 text-sm text-muted-foreground">
                {destinations.map(({ checkout, status }) => (
                  <li key={checkout.key}>
                    {status === "offline"
                      ? gt`${{ checkout: label(checkout) }} (offline, skipped)`
                      : status === "readOnly"
                        ? gt`${{ checkout: label(checkout) }} (no permission to edit actions)`
                        : label(checkout)}
                  </li>
                ))}
              </ul>
              {targets.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>Connect another environment with this project to sync its actions.</T>
                </p>
              ) : null}
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={!canSync || saving} onClick={() => void sync()}>
            {saving ? <Spinner size="sm" /> : null}
            <T>Sync actions</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
