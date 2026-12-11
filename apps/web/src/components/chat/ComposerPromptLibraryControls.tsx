import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type { MessageClosing, SavedPrompt } from "@t3tools/contracts";
import { foldSearchText } from "@t3tools/shared/path";
import {
  BookmarkIcon,
  BookmarkPlusIcon,
  ChevronDownIcon,
  PenLineIcon,
  PlusIcon,
  Settings2Icon,
  XIcon,
} from "lucide-react";
import { T, useGT } from "gt-react";
import { Fragment, useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSearchInput,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { composerFloatingLayerProps } from "./composerEventScope";

const FILTERABLE_PROMPT_COUNT = 7;

export function ComposerSavedPromptsButton({
  prompts,
  canSaveDraft,
  canEdit,
  onInsert,
  onSaveDraft,
  onManage,
}: {
  readonly prompts: ReadonlyArray<SavedPrompt>;
  readonly canSaveDraft: boolean;
  readonly canEdit: boolean;
  readonly onInsert: (prompt: SavedPrompt) => void;
  readonly onSaveDraft: () => void;
  readonly onManage: () => void;
}) {
  const gt = useGT();
  const [filter, setFilter] = useState("");
  const filterable = prompts.length >= FILTERABLE_PROMPT_COUNT;
  const query = foldSearchText(filter.trim());
  const visible = prompts.filter(
    (prompt) =>
      foldSearchText(prompt.name).includes(query) || foldSearchText(prompt.text).includes(query),
  );
  const groups = [
    { key: "profile", label: gt`This profile`, prompts: visible.filter((p) => p.scope !== "all") },
    { key: "all", label: gt`All profiles`, prompts: visible.filter((p) => p.scope === "all") },
  ].filter((group) => group.prompts.length > 0);
  const Items = filterable ? MenuPrimitive.List : Fragment;
  return (
    <Menu onOpenChange={(open) => (open ? undefined : setFilter(""))}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button type="button" variant="ghost" size="icon-sm" aria-label={gt`Saved prompts`} />
            }
          />
        }
        label={<T>Saved prompts</T>}
      >
        <BookmarkIcon />
      </SharedTooltipTrigger>
      <MenuPopup align="start" side="top" className="w-80" {...composerFloatingLayerProps}>
        {filterable ? (
          <MenuSearchInput
            autoFocus
            render={<MenuPrimitive.Input />}
            value={filter}
            onChange={(event) => setFilter(event.currentTarget.value)}
            placeholder={gt`Search prompts`}
            aria-label={gt`Search prompts`}
          />
        ) : null}
        <Items>
          {prompts.length === 0 ? (
            <MenuItem disabled>
              <T>No saved prompts yet</T>
            </MenuItem>
          ) : groups.length === 0 ? (
            <MenuItem disabled>
              <T>No prompts match</T>
            </MenuItem>
          ) : (
            groups.map((group) => (
              <MenuGroup key={group.key}>
                <MenuGroupLabel>{group.label}</MenuGroupLabel>
                {group.prompts.map((prompt) => (
                  <MenuItem key={prompt.id} onClick={() => onInsert(prompt)}>
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{prompt.name}</span>
                      <span className="truncate text-muted-foreground text-xs">
                        {prompt.text.trim().split("\n", 1)[0]}
                      </span>
                    </span>
                  </MenuItem>
                ))}
              </MenuGroup>
            ))
          )}
        </Items>
        {canEdit ? (
          <>
            <MenuSeparator />
            <MenuItem disabled={!canSaveDraft} onClick={onSaveDraft}>
              <BookmarkPlusIcon />
              <T>Save this message as a prompt…</T>
            </MenuItem>
            <MenuItem onClick={onManage}>
              <Settings2Icon />
              <T>Manage prompts and closings</T>
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

/** Shown in the footer when a closing applies but this message has none. */
export function ComposerAddClosingButton({
  closings,
  onChoose,
}: {
  readonly closings: ReadonlyArray<MessageClosing>;
  readonly onChoose: (closing: MessageClosing) => void;
}) {
  const gt = useGT();
  const [first] = closings;
  if (first === undefined) return null;
  const icon = (
    <>
      <PlusIcon />
      <T context="composer button that adds a message closing, like a signature">Closing</T>
    </>
  );
  if (closings.length === 1) {
    return (
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => onChoose(first)}
            aria-label={gt`Add ${{ name: first.name }} to this message`}
          />
        }
        label={gt`Add ${{ name: first.name }} to this message`}
      >
        {icon}
      </SharedTooltipTrigger>
    );
  }
  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-label={gt`Add a closing to this message`}
              />
            }
          />
        }
        label={gt`Add a closing to this message`}
      >
        {icon}
      </SharedTooltipTrigger>
      <MenuPopup align="start" side="top" {...composerFloatingLayerProps}>
        {closings.map((closing) => (
          <MenuItem key={closing.id} onClick={() => onChoose(closing)}>
            {closing.name}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

/** The closing this message will be sent with, between the editor and the footer. */
export function ComposerMessageClosing({
  closing,
  closings,
  onChoose,
  onRemove,
}: {
  readonly closing: MessageClosing;
  readonly closings: ReadonlyArray<MessageClosing>;
  readonly onChoose: (closing: MessageClosing) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  return (
    <div
      data-chat-composer-closing="true"
      className="mx-3 mb-2 flex min-w-0 items-start gap-2 rounded-md border border-border/70 border-dashed px-2 py-1 text-xs sm:mx-4"
    >
      <PenLineIcon aria-hidden className="mt-1 size-3 shrink-0 text-muted-foreground" />
      {closings.length > 1 ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="micro"
                aria-label={gt`Closing: ${{ name: closing.name }}. Choose another`}
              />
            }
          >
            {closing.name}
            <ChevronDownIcon />
          </MenuTrigger>
          <MenuPopup align="start" side="top" {...composerFloatingLayerProps}>
            <MenuRadioGroup
              value={closing.id}
              onValueChange={(id) => {
                const next = closings.find((candidate) => candidate.id === id);
                if (next) onChoose(next);
              }}
            >
              {closings.map((candidate) => (
                <MenuRadioItem key={candidate.id} value={candidate.id} closeOnClick>
                  {candidate.name}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
      ) : (
        <span className="mt-0.5 shrink-0 font-medium">{closing.name}</span>
      )}
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={expanded ? gt`Collapse the closing` : gt`Show the whole closing`}
        className={cn(
          "mt-0.5 min-w-0 flex-1 cursor-pointer text-start text-muted-foreground",
          expanded ? "whitespace-pre-wrap break-words" : "truncate",
        )}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => setExpanded((current) => !current)}
      >
        {expanded ? closing.text.trim() : closing.text.trim().replace(/\s*\n\s*/g, " · ")}
      </button>
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-micro"
            onPointerDown={(event) => event.preventDefault()}
            onClick={onRemove}
            aria-label={gt`Remove the closing from this message`}
          />
        }
        label={gt`Remove the closing from this message`}
      >
        <XIcon />
      </SharedTooltipTrigger>
    </div>
  );
}
