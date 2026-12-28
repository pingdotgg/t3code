import { SharedTooltipProvider } from "../ui/shared-tooltip";
import type { ProjectIconColor, ProjectIconOverride } from "@t3tools/contracts/project";
import { threadGroupName } from "@t3tools/client-runtime/state/thread-groups";
import { T, useGT } from "gt-react";
import { LayersIcon } from "lucide-react";
import { Suspense, useState } from "react";
import { deriveProjectIdentity } from "../../projectIdentity";
import { firstEmoji, isValidProjectMonogram } from "../../projectIconOptions";
import { iconShade, useIconColors } from "../../iconColorStore";
import { ProjectIconGlyph } from "../ProjectFavicon";
import { Button } from "../ui/button";
import {
  CommandDialog,
  CommandDialogPopup,
  CommandFooter,
  CommandFooterAction,
} from "../ui/command";
import { Input } from "../ui/input";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { IconColorPicker } from "./IconColorPicker";
import { IconBrowser } from "./IconBrowser";

export interface ProjectIconDraft {
  readonly mode: ProjectIconOverride["kind"];
  readonly iconName: string;
  readonly color: ProjectIconColor;
  readonly hex: string | undefined;
  readonly letters: string;
  readonly emoji: string;
}

function projectIconFromDraft(draft: ProjectIconDraft): ProjectIconOverride | null {
  if (draft.mode === "lucide") return { kind: "lucide", name: draft.iconName, color: draft.color };
  if (draft.mode === "emoji") {
    const emoji = firstEmoji(draft.emoji);
    return emoji && emoji.length <= 32 ? { kind: "emoji", emoji } : null;
  }
  const text = draft.letters.normalize("NFKC").trim().toUpperCase();
  return isValidProjectMonogram(text) ? { kind: "monogram", text, color: draft.color } : null;
}

type PickerProps = {
  current: ProjectIconOverride | null | undefined;
  colorKey: string;
  projectName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
} & (
  | {
      group?: false;
      onSelect: (icon: ProjectIconOverride, hex?: string) => void;
    }
  | {
      group: true;
      busy: boolean;
      memberLabel: string;
      onSelect: (name: string, icon: ProjectIconOverride | undefined, hex?: string) => void;
    }
);

export function ProjectIconPickerDialog(props: PickerProps) {
  const gt = useGT();
  const label = props.group ? gt`Edit group` : gt`Choose project icon`;
  return (
    <CommandDialog open={props.open} onOpenChange={props.onOpenChange}>
      <CommandDialogPopup
        className="max-h-120 max-w-lg overflow-hidden"
        aria-label={label}
        onBackdropPointerDown={() => props.onOpenChange(false)}
      >
        <SharedTooltipProvider>
          <IconEditor {...props} label={label} />
        </SharedTooltipProvider>
      </CommandDialogPopup>
    </CommandDialog>
  );
}

function IconEditor(props: PickerProps & { label: string }) {
  const gt = useGT();
  const { current, projectName, group } = props;
  const [name, setName] = useState(projectName);
  const [hasIcon, setHasIcon] = useState(!group || !!current);
  const [draft, setDraft] = useState<ProjectIconDraft>(() => {
    const automatic = deriveProjectIdentity(projectName);
    return {
      mode: current?.kind ?? "lucide",
      iconName: current?.kind === "lucide" ? current.name : group ? "layers" : "folder-code",
      color: current && current.kind !== "emoji" ? current.color : group ? "gray" : automatic.color,
      hex: iconShade(useIconColors.getState().shades, props.colorKey, current),
      letters: current?.kind === "monogram" ? current.text : automatic.monogram,
      emoji: current?.kind === "emoji" ? current.emoji : "💻",
    };
  });
  const change = (next: ProjectIconDraft) => {
    setDraft(next);
    setHasIcon(true);
  };
  const busy = group && props.busy;
  const icon = hasIcon ? projectIconFromDraft(draft) : undefined;
  const validName = threadGroupName(name);
  const disabled = busy || icon === null || (group && validName === null);
  const tabs = (
    <ToggleGroup
      aria-label={gt`Icon type`}
      value={[draft.mode]}
      onValueChange={(next) => {
        const mode = next[0];
        if (mode === "lucide" || mode === "emoji" || mode === "monogram")
          change({ ...draft, mode });
      }}
    >
      <Toggle value="lucide">
        <T>Icons</T>
      </Toggle>
      <Toggle value="emoji">
        <T>Emoji</T>
      </Toggle>
      <Toggle value="monogram">
        <T>Monogram</T>
      </Toggle>
    </ToggleGroup>
  );
  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (disabled) return;
        if (props.group) {
          if (validName) props.onSelect(validName, icon ?? undefined, draft.hex);
        } else if (icon) {
          props.onSelect(icon, draft.hex);
          props.onOpenChange(false);
        }
      }}
    >
      <div className="flex min-h-0 flex-col overflow-y-auto">
        <div className="flex shrink-0 items-center gap-3 p-4">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-foreground/5 ring-1 ring-foreground/5 ring-inset">
            {icon ? (
              <ProjectIconGlyph
                icon={icon}
                hex={draft.hex}
                className={icon.kind === "lucide" ? "size-5.5" : "size-8"}
              />
            ) : (
              <LayersIcon className="size-5 text-secondary-label" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs text-muted-foreground">
              {props.label}
              {group ? <span> · {props.memberLabel}</span> : null}
            </div>
            {group ? (
              <input
                aria-label={gt`Name`}
                autoComplete="off"
                maxLength={80}
                className="w-full min-w-0 rounded-sm text-base font-semibold tracking-tight outline-none placeholder:text-muted-foreground focus-visible:underline focus-visible:decoration-foreground/25 focus-visible:underline-offset-4"
                dir="auto"
                placeholder={projectName}
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
                aria-invalid={!validName}
              />
            ) : (
              <div className="truncate text-base font-semibold tracking-tight" dir="auto">
                {projectName}
              </div>
            )}
          </div>
          {draft.mode !== "emoji" ? (
            <IconColorPicker
              color={draft.color}
              hex={draft.hex}
              onChange={(color, hex) => change({ ...draft, color, hex })}
            />
          ) : null}
        </div>
        <Suspense fallback={<div className="h-71" />}>
          <IconBrowser
            draft={draft}
            savedIcon={current?.kind === "lucide" ? current.name : undefined}
            hasIcon={hasIcon}
            change={change}
          >
            {tabs}
          </IconBrowser>
        </Suspense>
        {draft.mode === "monogram" ? (
          <div className="flex h-60 min-h-28 items-center justify-center gap-4 border-t border-border/60 px-4">
            <span className="size-16 shrink-0">
              {icon ? <ProjectIconGlyph icon={icon} hex={draft.hex} className="size-16" /> : null}
            </span>
            <div className="flex flex-col gap-1.5">
              <Input
                value={draft.letters}
                aria-label={gt`Letters`}
                autoComplete="off"
                aria-invalid={icon === null}
                onChange={(event) => change({ ...draft, letters: event.currentTarget.value })}
                aria-describedby="project-monogram-hint"
              />
              <p
                id="project-monogram-hint"
                className={
                  icon === null ? "text-xs text-destructive" : "text-xs text-muted-foreground"
                }
              >
                <T>One or two letters or numbers.</T>
              </p>
            </div>
          </div>
        ) : null}
      </div>
      <CommandFooter className="shrink-0 flex-wrap">
        {group && hasIcon ? (
          <CommandFooterAction
            type="button"
            className="-ms-2"
            disabled={busy}
            onClick={() => {
              setHasIcon(false);
              setDraft({
                ...draft,
                mode: "lucide",
                hex: undefined,
                color: "gray",
                iconName: "layers",
              });
            }}
          >
            <T>Remove icon</T>
          </CommandFooterAction>
        ) : null}
        <div className="ms-auto flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => props.onOpenChange(false)}
          >
            <T>Cancel</T>
          </Button>
          <Button type="submit" size="sm" disabled={disabled}>
            {group ? gt`Save` : <T>Save icon</T>}
          </Button>
        </div>
      </CommandFooter>
    </form>
  );
}
