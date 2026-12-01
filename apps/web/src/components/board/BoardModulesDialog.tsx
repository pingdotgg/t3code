import type { BoardModuleTemplate, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArchiveIcon, ArchiveRestoreIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { randomUUID } from "../../lib/utils";
import { type EnvironmentBoardModule, mutateBoard } from "../../state/board";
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
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { ProjectDot } from "./BoardCardItem";
import { useTemplateLabels } from "./boardTemplates";

/** Modules: groups of cards, each with the split its requirements usually take. */
export function BoardModulesDialog({
  environmentId,
  modules,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly modules: ReadonlyArray<EnvironmentBoardModule>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const templateLabels = useTemplateLabels();
  const [name, setName] = useState("");
  const [template, setTemplate] = useState<BoardModuleTemplate>("dev");
  const failure = gt("Could not update the module");
  const own = modules.filter((module) => module.environmentId === environmentId);

  const create = async () => {
    const next = name.trim().slice(0, 80);
    if (next.length === 0) return;
    const landed = await mutateBoard(
      environmentId,
      { type: "module.create", moduleId: `module:${randomUUID()}`, name: next, template },
      failure,
    );
    if (landed) setName("");
  };

  const templatePicker = (
    value: BoardModuleTemplate,
    onChange: (next: BoardModuleTemplate) => void,
  ) => (
    <Menu>
      <MenuTrigger render={<Button size="xs" variant="outline" />}>
        {templateLabels[value]}
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuRadioGroup
          value={value}
          onValueChange={(next) => onChange(next as BoardModuleTemplate)}
        >
          {(["dev", "research", "learning", "general"] as const).map((entry) => (
            <MenuRadioItem key={entry} value={entry}>
              {templateLabels[entry]}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt("Modules")}</DialogTitle>
          <DialogDescription>
            {gt(
              "Group cards by what they are about. A module's template is the split its requirements start from.",
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <ul className="flex flex-col gap-1.5">
              {own.map((module) => (
                <li key={module.id} className="flex min-w-0 items-center gap-2">
                  <ProjectDot name={module.name} />
                  <Input
                    size="sm"
                    defaultValue={module.name}
                    aria-label={gt("Module name")}
                    disabled={module.archivedAt !== null}
                    onBlur={(event) => {
                      const next = event.target.value.trim().slice(0, 80);
                      if (next.length > 0 && next !== module.name) {
                        void mutateBoard(
                          environmentId,
                          { type: "module.update", moduleId: module.id, name: next },
                          failure,
                        );
                      }
                    }}
                  />
                  {templatePicker(
                    module.template,
                    (next) =>
                      void mutateBoard(
                        environmentId,
                        { type: "module.update", moduleId: module.id, template: next },
                        failure,
                      ),
                  )}
                  {module.archivedAt === null ? (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt("Archive module")}
                      onClick={() =>
                        void mutateBoard(
                          environmentId,
                          { type: "module.archive", moduleId: module.id },
                          failure,
                        )
                      }
                    >
                      <ArchiveIcon />
                    </Button>
                  ) : (
                    // An archived module says so, and how to bring it back.
                    <>
                      <span className="shrink-0 rounded-full bg-secondary px-1.5 text-2xs text-muted-foreground">
                        {gt("Archived", { $context: "a module that was archived" })}
                      </span>
                      <Button
                        size="xs"
                        variant="outline"
                        aria-label={gt("Restore module")}
                        onClick={() =>
                          void mutateBoard(
                            environmentId,
                            { type: "module.restore", moduleId: module.id },
                            failure,
                          )
                        }
                      >
                        <ArchiveRestoreIcon />
                        {gt("Restore")}
                      </Button>
                    </>
                  )}
                </li>
              ))}
              {own.length === 0 ? (
                <li className="text-xs text-muted-foreground">{gt("No modules yet.")}</li>
              ) : null}
            </ul>
            <span className="-mb-1.5 text-xs font-medium text-muted-foreground">
              {gt("Add a module")}
            </span>
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void create();
              }}
            >
              <Input
                size="sm"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={gt("New module, e.g. Payments")}
                aria-label={gt("New module name")}
              />
              {templatePicker(template, setTemplate)}
              <Button type="submit" size="xs" disabled={name.trim().length === 0}>
                <PlusIcon />
                {gt("Add")}
              </Button>
            </form>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {gt("Close")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
