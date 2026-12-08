import { dictionary } from "./dictionary";
import { useState } from "react";
import { T, useGT } from "gt-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { Workstream } from "@t3tools/client-runtime/mtalk/workstreams";
import { useQuietThreadShell } from "../../state/entities";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../../components/ui/dialog";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectItem,
} from "../../components/ui/select";
import { Button } from "../../components/ui/button";
import { useWorkstreamDrafts } from "./actionState";
export function NewWorkstreamThread({
  workstream,
  prompt,
  close,
}: {
  workstream: Pick<Workstream, "threads"> & { name?: string };
  prompt?: string;
  close: () => void;
}) {
  const projects = useProjects();
  const environments = useEnvironments();
  const ids = useConnectedEnvironmentIds();
  const gt = useGT();
  const permitted = useEnvironmentsWithScope(
    [...ids].map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const available = projects.filter(
    (p) => ids.includes(p.environmentId) && permitted.has(p.environmentId),
  );
  const latest = workstream.threads.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const latestShell = useQuietThreadShell(
    latest ? scopeThreadRef(latest.environmentId, latest.threadId) : null,
  );
  const preferred =
    available.find(
      (p) => p.environmentId === latest?.environmentId && p.id === latestShell?.projectId,
    ) ?? available[0];
  const [selected, setSelected] = useState(
    preferred ? `${preferred.environmentId}:${preferred.id}` : "",
  );
  const selectedProject = available.find((p) => `${p.environmentId}:${p.id}` === selected);
  const [busy, setBusy] = useState(false);
  const create = useNewThreadHandler();
  const start = async () => {
    const p = available.find((p) => `${p.environmentId}:${p.id}` === selected);
    if (!p) return;
    setBusy(true);
    const draft = await create(
      scopeProjectRef(p.environmentId, p.id),
      prompt === undefined ? undefined : { prompt },
    );
    setBusy(false);
    const name = workstream.name;
    if (draft && name) {
      useWorkstreamDrafts.setState((s) => ({
        assignments: dictionary(s.assignments, {
          [draft.draftId]: {
            environmentId: p.environmentId,
            threadId: draft.threadId,
            name,
          },
        }),
      }));
    }
    if (draft) close();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogTitle>
          <T>New thread in this workstream</T>
        </DialogTitle>
        <DialogDescription>
          <T>The draft joins the workstream when you send its first message.</T>
        </DialogDescription>
        <div className="py-4">
          {!available.length ? (
            <p className="text-xs text-muted-foreground">
              {ids.length
                ? gt`This connection cannot change threads.`
                : gt`This machine is offline.`}
            </p>
          ) : null}
          <Select
            value={selected}
            onValueChange={(v) => {
              if (v) setSelected(v);
            }}
          >
            <SelectTrigger aria-label={gt`Machine and project`}>
              <SelectValue>
                {selectedProject?.title} ·{" "}
                {(selectedProject
                  ? environments.presentationById.get(selectedProject.environmentId)?.entry.target
                      .label
                  : undefined) ?? gt`Unknown machine`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {available.map((p) => (
                <SelectItem key={`${p.environmentId}:${p.id}`} value={`${p.environmentId}:${p.id}`}>
                  {p.title} ·{" "}
                  {environments.presentationById.get(p.environmentId)?.entry.target.label ??
                    gt`Unknown machine`}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <DialogFooter>
          <Button
            disabled={busy || !selected}
            onClick={() => {
              void start();
            }}
          >
            <T>Open draft</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
