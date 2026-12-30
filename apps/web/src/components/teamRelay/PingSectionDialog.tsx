import {
  removeSection,
  reorderSection,
  saveSection,
  validSectionName,
  type CustomSection,
  type PingLayout,
} from "@t3tools/client-runtime/state/ping-sidebar";
import { newClientOperationId } from "@t3tools/client-runtime/state/team-relay-messaging";
import { useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  PencilIcon,
  PlusIcon,
  SmilePlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useRef, useState } from "react";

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
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { TeamRelayEmojiPicker } from "./TeamRelayEmojiPicker";

export type SectionEditor =
  | { mode: "new"; key?: string }
  | { mode: "manage" }
  | { mode: "rename" | "remove"; section: CustomSection };

export function PingSectionDialog({
  editor,
  layout,
  change,
  close,
  synced = false,
}: {
  readonly editor: SectionEditor;
  readonly layout: PingLayout;
  readonly change: (layout: PingLayout) => void;
  readonly close: () => void;
  /** They follow the person to their other computers, and keep an emoji beside the name. */
  readonly synced?: boolean;
}) {
  const gt = useGT();
  const input = useRef<HTMLInputElement>(null);
  const [view, setView] = useState(editor);
  const [name, setName] = useState(editor.mode === "rename" ? editor.section.name : "");
  const [emoji, setEmoji] = useState(editor.mode === "rename" ? (editor.section.emoji ?? "") : "");
  const [picking, setPicking] = useState(false);
  const id = view.mode === "rename" ? view.section.id : undefined;
  const valid = validSectionName(layout, name, id);
  const finish = () =>
    editor.mode === "manage" && view.mode !== "manage" ? setView(editor) : close();
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {view.mode === "manage"
              ? gt`Edit sections`
              : view.mode === "remove"
                ? gt`Remove ${{ name: view.section.name }}?`
                : view.mode === "rename"
                  ? gt`Rename section`
                  : gt`Create a section`}
          </DialogTitle>
          <DialogDescription>
            {view.mode === "remove"
              ? gt`The conversations will move back to their original lists.`
              : synced
                ? gt`Organize channels and direct messages. Only you see these sections, on every computer you use.`
                : gt`Organize channels and direct messages on this device. Only you see these sections.`}
          </DialogDescription>
        </DialogHeader>
        {view.mode === "manage" ? (
          <>
            <DialogPanel>
              {layout.custom.map((section, index) => (
                <div key={section.id} className="flex items-center gap-1 py-1">
                  <span className="min-w-0 flex-1 truncate text-sm" dir="auto">
                    {section.emoji ? `${section.emoji} ${section.name}` : section.name}
                  </span>
                  <Button
                    variant="ghost-muted"
                    size="icon-sm"
                    aria-label={gt`Move ${{ name: section.name }} up`}
                    disabled={!index}
                    onClick={() => change(reorderSection(layout, section.id, -1))}
                  >
                    <ArrowUpIcon />
                  </Button>
                  <Button
                    variant="ghost-muted"
                    size="icon-sm"
                    aria-label={gt`Move ${{ name: section.name }} down`}
                    disabled={index === layout.custom.length - 1}
                    onClick={() => change(reorderSection(layout, section.id, 1))}
                  >
                    <ArrowDownIcon />
                  </Button>
                  <Button
                    variant="ghost-muted"
                    size="icon-sm"
                    aria-label={gt`Rename ${{ name: section.name }}`}
                    onClick={() => {
                      setName(section.name);
                      setEmoji(section.emoji ?? "");
                      setView({ mode: "rename", section });
                    }}
                  >
                    <PencilIcon />
                  </Button>
                  <Button
                    variant="ghost-destructive"
                    size="icon-sm"
                    aria-label={gt`Remove ${{ name: section.name }}`}
                    onClick={() => setView({ mode: "remove", section })}
                  >
                    <Trash2Icon />
                  </Button>
                </div>
              ))}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setName("");
                  setEmoji("");
                  setView({ mode: "new" });
                }}
              >
                <PlusIcon />
                {gt`Create new section`}
              </Button>
            </DialogPanel>
            <DialogFooter>
              <Button onClick={close}>{gt`Done`}</Button>
            </DialogFooter>
          </>
        ) : view.mode === "remove" ? (
          <DialogFooter>
            <Button variant="outline" onClick={finish}>{gt`Cancel`}</Button>
            <Button
              variant="destructive"
              onClick={() => {
                change(removeSection(layout, view.section.id));
                finish();
              }}
            >{gt`Remove section`}</Button>
          </DialogFooter>
        ) : (
          <>
            <DialogPanel>
              <form
                id="ping-section-name"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!valid) return;
                  change(
                    saveSection(
                      layout,
                      id ?? newClientOperationId(),
                      name,
                      view.mode === "new" ? view.key : undefined,
                      synced ? emoji : undefined,
                    ),
                  );
                  finish();
                }}
              >
                <div className="flex items-center gap-1">
                  {synced ? (
                    <Popover open={picking} onOpenChange={setPicking}>
                      <PopoverTrigger
                        render={
                          <Button
                            type="button"
                            size="icon"
                            variant="outline"
                            aria-label={
                              emoji ? gt`Section emoji ${{ emoji }}` : gt`Add a section emoji`
                            }
                          />
                        }
                      >
                        {emoji || <SmilePlusIcon />}
                      </PopoverTrigger>
                      <PopoverPopup width="md" align="start" padding="compact">
                        {emoji ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => {
                              setEmoji("");
                              setPicking(false);
                            }}
                          >
                            {gt`Remove emoji`}
                          </Button>
                        ) : null}
                        <TeamRelayEmojiPicker
                          onPick={(next) => {
                            setEmoji(next);
                            setPicking(false);
                          }}
                          pickLabel={(next) => gt`Use ${{ emoji: next }}`}
                        />
                      </PopoverPopup>
                    </Popover>
                  ) : null}
                  <div className="min-w-0 flex-1">
                    <Input
                      ref={input}
                      autoFocus
                      maxLength={48}
                      aria-label={gt`Section name`}
                      placeholder={gt`Section name`}
                      value={name}
                      onChange={(event) => setName(event.currentTarget.value)}
                    />
                  </div>
                </div>
                {name.trim() && !valid ? (
                  <p
                    role="alert"
                    className="pt-1 text-sm text-destructive"
                  >{gt`That section already exists.`}</p>
                ) : null}
                {synced ? null : (
                  <div className="flex flex-wrap gap-1 pt-2">
                    {["📊", "🚀", "🎨", "💪", "🛠️", "📌", "🏡", "💬", "✨"].map((emoji) => (
                      <Button
                        key={emoji}
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        aria-label={gt`Use ${{ emoji }}`}
                        onClick={() => {
                          setName(
                            emoji +
                              " " +
                              name
                                .replace(/^\S+\s/u, (prefix) =>
                                  /\p{Extended_Pictographic}/u.test(prefix) ? "" : prefix,
                                )
                                .trimStart(),
                          );
                          input.current?.focus();
                        }}
                      >
                        {emoji}
                      </Button>
                    ))}
                  </div>
                )}
              </form>
            </DialogPanel>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={finish}>{gt`Cancel`}</Button>
              <Button type="submit" form="ping-section-name" disabled={!valid}>
                {view.mode === "new" ? gt`Create section` : gt`Save`}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}
