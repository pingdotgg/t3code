import type { SessionTemplate } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { BookmarkPlusIcon, ChevronDownIcon, Trash2Icon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { type SplitDropDeps, useSplitNewDrag } from "../../splitView/splitDrag";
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
import {
  Menu,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { toastManager } from "../ui/toast";

type TemplateSettings = Omit<SessionTemplate, "id" | "name">;

/** Next to New session: start a session from a saved template, by click or by dragging it into a split. */
export function SidebarSessionTemplates(props: {
  onStart: (template: SessionTemplate) => void;
  onStartSplit: (template: SessionTemplate) => ReturnType<SplitDropDeps["onNew"]>;
  navigate: SplitDropDeps["navigate"];
  /** The open session's composer picks, or null when it has none to save. */
  onCapture: () => TemplateSettings | null;
}) {
  const gt = useGT();
  const templates = useClientSettings((settings) => settings.sessionTemplates);
  const [open, setOpen] = useState(false);
  const [editor, setEditor] = useState<{ name: string; settings: TemplateSettings } | null>(null);
  const inputId = useId();
  // The drag hook is one per button; the template under the pointer is read when it drops.
  const draggedRef = useRef<SessionTemplate | null>(null);
  const drag = useSplitNewDrag({
    onNew: async () => {
      setOpen(false);
      return draggedRef.current === null ? null : props.onStartSplit(draggedRef.current);
    },
    navigate: props.navigate,
  });
  const save = () => {
    const name = editor?.name.trim();
    if (!editor || !name) return;
    void updateClientSettings({
      sessionTemplates: [...templates, { id: randomUUID(), name, ...editor.settings }],
    });
    setEditor(null);
  };
  return (
    <>
      <Menu open={open} onOpenChange={setOpen}>
        <MenuTrigger
          render={<Button variant="outline" size="icon-sm" aria-label={gt`Session templates`} />}
        >
          <ChevronDownIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="start">
          {templates.map((template) => (
            <MenuItem
              key={template.id}
              onPointerDown={(event) => {
                draggedRef.current = template;
                drag.onPointerDown(event);
              }}
              onClick={() => props.onStart(template)}
            >
              <MenuItemLabel>{template.name}</MenuItemLabel>
            </MenuItem>
          ))}
          {templates.length > 0 ? <MenuSeparator /> : null}
          <MenuItem
            onClick={() => {
              const settings = props.onCapture();
              if (settings === null) {
                toastManager.add({ type: "error", title: gt`Open a session to save it` });
                return;
              }
              setEditor({ name: "", settings });
            }}
          >
            <BookmarkPlusIcon aria-hidden />
            <T>Save current session as template…</T>
          </MenuItem>
          {templates.length > 0 ? (
            <MenuSub>
              <MenuSubTrigger>
                <Trash2Icon aria-hidden />
                <T>Delete template</T>
              </MenuSubTrigger>
              <MenuSubPopup>
                {templates.map((template) => (
                  <MenuItem
                    key={template.id}
                    variant="destructive"
                    onClick={() =>
                      void updateClientSettings({
                        sessionTemplates: templates.filter((entry) => entry.id !== template.id),
                      })
                    }
                  >
                    <MenuItemLabel>{template.name}</MenuItemLabel>
                  </MenuItem>
                ))}
              </MenuSubPopup>
            </MenuSub>
          ) : null}
        </MenuPopup>
      </Menu>
      <Dialog
        open={editor !== null}
        onOpenChange={(next) => {
          if (!next) setEditor(null);
        }}
      >
        <DialogPopup>
          <form
            className="flex min-h-0 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <DialogHeader>
              <DialogTitle>
                <T>Save session template</T>
              </DialogTitle>
              <DialogDescription>
                <T>New sessions start with this model, access mode and workspace.</T>
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="flex flex-col gap-2">
                <Label htmlFor={inputId}>
                  <T>Template name</T>
                </Label>
                <Input
                  id={inputId}
                  dir="auto"
                  autoFocus
                  value={editor?.name ?? ""}
                  onChange={(event) =>
                    setEditor((current) =>
                      current ? { ...current, name: event.target.value } : null,
                    )
                  }
                />
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" onClick={() => setEditor(null)}>
                <T>Cancel</T>
              </Button>
              <Button type="submit" disabled={!editor?.name.trim()}>
                <T>Save</T>
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
    </>
  );
}
