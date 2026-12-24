import { useId, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { create } from "zustand";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { useProjects } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { reportProjectFailure } from "../hooks/useProjectGroupUpdate";
import { randomUUID } from "../lib/utils";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
  DialogFooter,
} from "./ui/dialog";

const useRequest = create<{ environmentId: EnvironmentId | null }>(() => ({ environmentId: null }));
export function requestCoordinationProject(environmentId: EnvironmentId) {
  useRequest.setState({ environmentId });
}
function close() {
  useRequest.setState({ environmentId: null });
}
export function CreateCoordinationProjectDialogHost() {
  const environmentId = useRequest((state) => state.environmentId);
  return environmentId ? (
    <CreateCoordinationProject key={environmentId} environmentId={environmentId} />
  ) : null;
}

function CreateCoordinationProject({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const titleId = useId();
  const navigate = useNavigate();
  const projects = useProjects().filter(
    (p) => p.environmentId === environmentId && !p.archivedAt && !p.isScratch,
  );
  const [id] = useState(randomUUID);
  const [title, setTitle] = useState("");
  const [workspaceIds, setWorkspaceIds] = useState<ProjectId[]>([]);
  const [saving, setSaving] = useState(false);
  const createEffort = useOrchestrationCommand(projectEnvironment.createCoordinationProject, {
    reportFailure: false,
  });
  async function submit() {
    const [first, ...rest] = workspaceIds;
    if (!first || !title.trim() || saving) return;
    setSaving(true);
    const result = await createEffort({
      environmentId,
      input: { id, title: title.trim(), workspaceProjectIds: [first, ...rest] },
    });
    if (result._tag === "Failure") {
      setSaving(false);
      reportProjectFailure(gt`Could not create coordination project`, result, m);
      return;
    }
    close();
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, result.value.threadId)),
    });
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
    >
      <DialogPopup className="max-w-md">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>New coordination project</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor={titleId}>
                  <T>Name</T>
                </Label>
                <Input
                  id={titleId}
                  required
                  maxLength={160}
                  value={title}
                  disabled={saving}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </div>
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-2 text-sm font-medium">
                  <T>Participating workspaces</T>
                </legend>
                {projects.map((p) => (
                  <Label key={p.id}>
                    <Checkbox
                      checked={workspaceIds.includes(p.id)}
                      disabled={saving}
                      onCheckedChange={(checked) =>
                        setWorkspaceIds((ids) =>
                          checked ? [...ids, p.id] : ids.filter((id) => id !== p.id),
                        )
                      }
                    />
                    {p.title}
                  </Label>
                ))}
              </fieldset>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={saving || !title.trim() || workspaceIds.length === 0}>
              <T>Create coordination project</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
