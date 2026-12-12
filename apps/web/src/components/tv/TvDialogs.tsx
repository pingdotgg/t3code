import { useGT, useMessages } from "gt-react";
import { useRef, useState, type KeyboardEvent } from "react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useConnectedEnvironmentIds, useEnvironments } from "../../state/environments";
import { setTvShortcuts } from "../../tvMode";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogHeader,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { tvActions, tvKey, tvLabels, type TvAction } from "./tvControls";

function moveRow(event: KeyboardEvent) {
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-tv-row]"));
  if (!rows.length) return;
  event.preventDefault();
  const i = rows.findIndex((row) => row === document.activeElement);
  rows[(i + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
}

export function TvLauncher({
  projects,
  initial,
  onStart,
  onClose,
}: {
  projects: readonly EnvironmentProject[];
  initial: ScopedProjectRef | null;
  onStart: (project: ScopedProjectRef) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const list = useRef<HTMLDivElement>(null);
  const { environments } = useEnvironments();
  const connected = useConnectedEnvironmentIds();
  const machines = environments.filter(
    (machine) =>
      connected.includes(machine.environmentId) &&
      projects.some((p) => p.environmentId === machine.environmentId),
  );
  const [selected, setSelected] = useState(initial?.environmentId);
  const index = Math.max(
    0,
    machines.findIndex((m) => m.environmentId === selected),
  );
  const machine = machines[index];
  const choices = projects.filter((p) => p.environmentId === machine?.environmentId);
  const start = choices.find((p) => p.id === initial?.projectId) ?? choices[0];
  const step = (direction: number) =>
    setSelected(machines[(index + direction + machines.length) % machines.length]?.environmentId);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup
        initialFocus={() => list.current?.querySelector<HTMLElement>("[data-current]") ?? true}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            step(e.key === "ArrowRight" ? 1 : -1);
          } else moveRow(e);
        }}
      >
        <DialogHeader>
          <DialogTitle>{gt`New thread`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {machine ? (
            <>
              <div className="flex items-center justify-between gap-2 text-primary">
                <Button variant="outline" disabled={machines.length < 2} onClick={() => step(-1)}>
                  ←
                </Button>
                <strong className="truncate">{machine.label}</strong>
                <Button variant="outline" disabled={machines.length < 2} onClick={() => step(1)}>
                  →
                </Button>
              </div>
              <div
                key={machine.environmentId}
                data-tv="choices"
                ref={(node) => {
                  list.current = node;
                  node?.querySelector<HTMLElement>("[data-current]")?.focus();
                }}
              >
                {choices.map((project) => (
                  <button
                    type="button"
                    key={project.id}
                    data-current={project === start ? "" : undefined}
                    data-tv-row=""
                    onClick={() => onStart(scopeProjectRef(project.environmentId, project.id))}
                  >
                    <strong>{project.title}</strong>
                    <small className="truncate">{project.workspaceRoot}</small>
                  </button>
                ))}
              </div>
            </>
          ) : (
            gt`No projects found`
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

export function TvBindings({
  keys,
  onClose,
}: {
  keys: Record<TvAction, string>;
  onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const first = useRef<HTMLButtonElement>(null);
  const [capture, setCapture] = useState<TvAction | null>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup
        initialFocus={first}
        data-keybinding-capture=""
        onKeyDownCapture={(e) => {
          if (!capture) {
            moveRow(e);
            return;
          }
          e.stopPropagation();
          e.preventDefault();
          if (e.key === "Escape") {
            setCapture(null);
            return;
          }
          const key = tvKey(e);
          if (!key || e.repeat) return;
          const other = tvActions.find((action) => keys[action] === key);
          setTvShortcuts({ ...keys, ...(other ? { [other]: keys[capture] } : {}), [capture]: key });
          setCapture(null);
        }}
      >
        <DialogHeader>
          <DialogTitle>{gt`Keyboard shortcuts`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div data-tv="choices">
            {tvActions.map((action) => (
              <button
                type="button"
                ref={action === "previous" ? first : undefined}
                data-tv-row=""
                key={action}
                onClick={() => setCapture(capture === action ? null : action)}
              >
                {resolve(tvLabels[action])}
                <Kbd>{capture === action ? gt`Press shortcut` : keys[action]}</Kbd>
              </button>
            ))}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="outline"
            data-tv-row=""
            onClick={() => {
              setCapture(null);
              setTvShortcuts({});
            }}
          >{gt`Reset`}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
