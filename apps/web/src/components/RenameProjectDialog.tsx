import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";
import { create } from "zustand";

import { useProjectGroupUpdate } from "../hooks/useProjectGroupUpdate";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import { randomUUID } from "../lib/utils";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { useEnvironmentsWithScope } from "../state/session";
import { DialogWindow } from "./DialogWindow";
import { ProjectFavicon } from "./ProjectFavicon";
import { projectGroupTitleNeedsUpdate } from "./settings/ProjectSettingsPanel.logic";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { toastManager } from "./ui/toast";

interface RenameProjectRequest {
  readonly key: string;
  readonly projectKey: string;
  readonly group?: SidebarProjectSnapshot;
}

const useRenameProjectRequest = create<{ request: RenameProjectRequest | null }>(() => ({
  request: null,
}));

export function openRenameProjectDialog(group: SidebarProjectSnapshot) {
  useRenameProjectRequest.setState({
    request: { key: randomUUID(), projectKey: group.projectKey, group },
  });
}

export function openRenameProjectDialogByKey(projectKey: string) {
  useRenameProjectRequest.setState({ request: { key: randomUUID(), projectKey } });
}

export function RenameProjectDialogHost() {
  const request = useRenameProjectRequest((state) => state.request);
  if (!request) return null;
  const close = () => {
    if (useRenameProjectRequest.getState().request === request) {
      useRenameProjectRequest.setState({ request: null });
    }
  };
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <RenameProjectDialog
        projectKey={request.projectKey}
        initialGroup={request.group}
        close={close}
      />
    </DialogWindow>
  );
}

function RenameProjectDialog({
  projectKey,
  initialGroup,
  close,
}: {
  readonly projectKey: string;
  readonly initialGroup?: SidebarProjectSnapshot | undefined;
  readonly close: () => void;
}) {
  const groups = useSidebarProjectGroups();
  const group = groups.find((entry) => entry.projectKey === projectKey) ?? initialGroup;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses dialog host when target project is unavailable
  useEffect(() => {
    if (!group) close();
  }, [group, close]);
  if (!group) return null;
  return <RenameProjectDialogForm group={group} close={close} />;
}

function RenameProjectDialogForm({
  group,
  close,
}: {
  readonly group: SidebarProjectSnapshot;
  readonly close: () => void;
}) {
  const gt = useGT();
  const editableIds = useEnvironmentsWithScope(group.memberProjects, AuthOrchestrationOperateScope);
  const canEdit = group.memberProjects.every((member) => editableIds.has(member.environmentId));
  const { updateProjectGroup } = useProjectGroupUpdate();
  const [name, setName] = useState(group.displayName);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (busy || !canEdit) return;
    const trimmed = name.trim();
    if (!trimmed) {
      toastManager.add({ type: "warning", title: gt`Project title cannot be empty` });
      return;
    }
    if (!projectGroupTitleNeedsUpdate(group.memberProjects, trimmed, true)) {
      close();
      return;
    }
    setBusy(true);
    const result = await updateProjectGroup(
      group.memberProjects,
      { title: trimmed },
      gt`Failed to rename project`,
    );
    setBusy(false);
    if (result._tag === "Success") close();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                <ProjectFavicon project={group} className="size-4 shrink-0" />
                <T>Rename project</T>
              </span>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Input
              aria-label={gt`Project name`}
              dir="auto"
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
              value={name}
              disabled={busy || !canEdit}
              onChange={(event) => setName(event.target.value)}
            />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={busy || !canEdit || !name.trim()}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
