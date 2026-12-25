import { useMessages, useGT, T } from "gt-react";
import { SendIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { spaceCommentThreadChoices } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceCommentDispatchMode } from "@t2code/contracts/spaces";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import type { SpaceCommentSendChoice } from "./useSpaceCommentActions";

/** Recent sessions, a search over them and a project to start a new one in. */
export function SpaceSessionChoices({
  environmentId,
  enabled = true,
  onPick,
}: {
  readonly environmentId: EnvironmentId;
  readonly enabled?: boolean;
  readonly onPick: (target: SpaceCommentSendChoice["target"], title: string) => void;
}) {
  const resolveSpaceCopy = useMessages();
  const gt = useGT();

  const [query, setQuery] = useState("");
  const [now] = useState(() => Date.now());
  const shells = useVisibleThreadShells(enabled);
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const choices = spaceCommentThreadChoices(
    { shells, environmentId, query, now },
    resolveSpaceCopy,
  );
  return (
    <>
      <Input
        type="search"
        size="sm"
        placeholder={gt`Find a session`}
        aria-label={gt`Find a session`}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <ul className="flex max-h-48 flex-col overflow-y-auto" aria-label={gt`Sessions`}>
        {choices.map((choice) => (
          <li key={choice.id}>
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-start"
              onClick={() =>
                onPick({ kind: "thread", threadId: choice.thread.threadId }, choice.label)
              }
            >
              <span className="truncate">{choice.label}</span>
            </Button>
          </li>
        ))}
      </ul>
      {projects.length > 0 ? (
        <Select
          value={null}
          onValueChange={(projectId) => {
            const project = projects.find((candidate) => candidate.id === projectId);
            if (project) onPick({ kind: "new", projectId: project.id }, project.title);
          }}
          items={projects.map((project) => ({ value: project.id, label: project.title }))}
        >
          <SelectTrigger size="sm" aria-label={gt`New session in`}>
            <SelectValue placeholder={gt`New session in…`} />
          </SelectTrigger>
          <SelectPopup>
            {projects.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                {project.title}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}
    </>
  );
}

/** Where a comment goes: an existing session or a new one in a project, in a chosen mode. */
export function SpaceCommentSendControl({
  environmentId,
  label,
  trigger,
  onPick,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly trigger?: ReactNode;
  readonly onPick: (choice: SpaceCommentSendChoice & { readonly title: string }) => void;
}) {
  const gt = useGT();

  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<SpaceCommentDispatchMode>("edit");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button variant="ghost" size="xs" aria-label={label}>
            {trigger ?? (
              <>
                <SendIcon />
                {label}
              </>
            )}
          </Button>
        }
      />
      <PopoverPopup align="end" width="md">
        <div className="flex flex-col gap-3">
          <ToggleGroup
            value={[mode]}
            onValueChange={(value) => {
              const next = value[0];
              if (next === "edit" || next === "message") setMode(next);
            }}
            aria-label={gt`What the session does`}
          >
            <ToggleGroupItem value="edit">
              <T>Ask to edit</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="message">
              <T>Just message</T>
            </ToggleGroupItem>
          </ToggleGroup>
          <SpaceSessionChoices
            environmentId={environmentId}
            enabled={open}
            onPick={(target, title) => {
              onPick({ mode, target, title });
              setOpen(false);
            }}
          />
        </div>
      </PopoverPopup>
    </Popover>
  );
}
