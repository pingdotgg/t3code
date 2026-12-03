import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadFolder } from "@t3tools/client-runtime/state/thread-folders";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { create } from "zustand";

import {
  readEnvironmentSupportsProjectOrigin,
  readProject,
  subscribeProject,
  useProject,
} from "../state/entities";
import { readPrimaryEnvironmentId, usePrimaryEnvironmentId } from "../state/environments";
import { environmentServerConfigsAtom } from "../state/server";
import { findThreadFolderProject } from "../state/threadFolderLaunch";
import { OriginEditorField, useOriginEditor } from "./OriginEditor";
import { type OriginMember, pickProjectOriginTarget } from "./projectOrigin.logic";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

const useRequest = create<{ projectRef: ScopedProjectRef | null; session: number }>(() => ({
  projectRef: null,
  session: 0,
}));

let endRequestWithProject: (() => void) | null = null;

/** Opens the dialog that shows and changes where a project's folder pushes and pulls. */
export function openProjectOrigin(projectRef: ScopedProjectRef) {
  if (readProject(projectRef) === null) return;
  endRequestWithProject?.();
  // A project removed while the dialog is open takes the dialog with it.
  endRequestWithProject = subscribeProject(projectRef, (project) => {
    if (project === null) close();
  });
  useRequest.setState((state) => ({ projectRef, session: state.session + 1 }));
}

function close() {
  endRequestWithProject?.();
  endRequestWithProject = null;
  useRequest.setState({ projectRef: null });
}

export function projectOriginTarget(members: ReadonlyArray<OriginMember>): ScopedProjectRef | null {
  return pickProjectOriginTarget(
    members,
    readEnvironmentSupportsProjectOrigin,
    readPrimaryEnvironmentId(),
  );
}

/** The project of a sidebar folder's working directory, when its remote can be set. */
export function threadFolderOriginTarget(
  folder: Pick<EnvironmentThreadFolder, "environmentId" | "workspaceRoot">,
): ScopedProjectRef | null {
  const project = findThreadFolderProject(folder);
  return project === null ? null : projectOriginTarget([project]);
}

export function useProjectOriginTarget(
  members: ReadonlyArray<OriginMember>,
): ScopedProjectRef | null {
  const configs = useAtomValue(environmentServerConfigsAtom);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  return pickProjectOriginTarget(
    members,
    (environmentId) =>
      configs.get(environmentId)?.environment.capabilities.projectOriginSetting === true,
    primaryEnvironmentId,
  );
}

export function ProjectOriginDialogHost() {
  const projectRef = useRequest((state) => state.projectRef);
  const session = useRequest((state) => state.session);
  return projectRef ? <ProjectOriginDialog key={session} projectRef={projectRef} /> : null;
}

function ProjectOriginDialog({ projectRef }: { projectRef: ScopedProjectRef }) {
  const project = useProject(projectRef);
  const editor = useOriginEditor({
    environmentId: projectRef.environmentId,
    cwd: project?.workspaceRoot ?? null,
    name: project?.title ?? "",
  });
  const canSave = editor.changed && editor.canEdit && !editor.saving;

  const save = async () => {
    if (await editor.save()) close();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="w-full sm:w-[34rem]">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave) void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>GitHub repository</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Where <Var>{project?.title ?? ""}</Var> pushes and pulls: the folder's origin
                remote. Any Git host works.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <OriginEditorField editor={editor} label={<T>Address</T>} autoFocus />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!canSave}>
              {editor.saving ? <T>Saving…</T> : <T>Save</T>}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
