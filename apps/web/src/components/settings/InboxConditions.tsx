import { T, useGT } from "gt-react";
import {
  AtSignIcon,
  BookIcon,
  Building2Icon,
  ShapesIcon,
  PlusIcon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import type { InboxCondition, InboxConditionKind } from "../inbox/inbox";
import { Button, InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";

const ITEM_KINDS = ["org", "repo", "type", "author", "ping"] as const;
const ICONS = {
  org: Building2Icon,
  repo: BookIcon,
  type: ShapesIcon,
  author: UserIcon,
  ping: AtSignIcon,
  newPing: AtSignIcon,
};

function useConditionLabels() {
  const gt = useGT();
  return {
    org: gt`Organization`,
    repo: gt`Repository`,
    type: gt`Type`,
    author: gt`Author`,
    ping: gt`Ping`,
    newPing: gt`New ping`,
  };
}

function useValueLabels(kind: InboxConditionKind) {
  const gt = useGT();
  switch (kind) {
    case "type":
      return new Map([
        ["pullRequest", gt`Pull request`],
        ["issue", gt`Issue`],
      ]);
    case "ping":
    case "newPing":
      return new Map([
        ["mention", gt`Mention`],
        ["reviewRequest", gt`Review request`],
      ]);
    default:
      return null;
  }
}

function ConditionForm({
  kind,
  initial,
  onSave,
}: {
  kind: InboxConditionKind;
  initial: readonly string[];
  onSave: (condition: InboxCondition) => void;
}) {
  const gt = useGT();
  const labels = useConditionLabels();
  const choices = useValueLabels(kind);
  const [checked, setChecked] = useState(initial);
  const [text, setText] = useState(initial.join(", "));
  const values = choices
    ? checked
    : [
        ...new Set(
          text
            .split(",")
            .map((value) => value.trim().replace(/^@/, ""))
            .filter(Boolean),
        ),
      ];
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (values.length > 0) onSave({ kind, values });
      }}
    >
      <PopoverTitle>{labels[kind]}</PopoverTitle>
      {choices ? (
        <>
          {kind === "newPing" && (
            <p className="text-xs text-muted-foreground">
              <T>Only since you last marked the item done.</T>
            </p>
          )}
          {Array.from(choices, ([key, label]) => (
            <label key={key} className="flex cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                checked={checked.includes(key)}
                onCheckedChange={(next) =>
                  setChecked(next ? [...checked, key] : checked.filter((value) => value !== key))
                }
              />
              {label}
            </label>
          ))}
        </>
      ) : (
        <div className="flex flex-col gap-1.5">
          <Input
            autoFocus
            aria-label={labels[kind]}
            placeholder={kind === "repo" ? gt`owner/repository` : labels[kind]}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          <p className="text-xs text-muted-foreground">
            <T>Separate values with commas to match any of them.</T>
          </p>
        </div>
      )}
      <div className="flex justify-end">
        <Button size="sm" type="submit" disabled={values.length === 0}>
          <T>Save</T>
        </Button>
      </div>
    </form>
  );
}

function ConditionChip({
  condition,
  onSave,
  onRemove,
}: {
  condition: InboxCondition;
  onSave: (condition: InboxCondition) => void;
  onRemove: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { kind, values } = condition;
  const labels = useConditionLabels();
  const choices = useValueLabels(kind);
  const Icon = ICONS[kind];
  const title = values.map((value) => choices?.get(value) ?? value).join(", ");
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-muted ps-2 text-xs">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <InlineButton
              className="min-w-0 shrink"

              aria-label={gt`Edit ${{ condition: labels[kind] }} (${{ values: title }})`}
            />
          }
        >
          <Icon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">
            {kind === "newPing" ? gt`New: ${{ values: title }}` : title}
          </span>
        </PopoverTrigger>
        <PopoverPopup align="start" width="sm">
          <ConditionForm
            kind={kind}
            initial={values}
            onSave={(next) => {
              onSave(next);
              setOpen(false);
            }}
          />
        </PopoverPopup>
      </Popover>
      <Button
        variant="ghost-muted"
        size="icon-xs"
        aria-label={gt`Remove ${{ condition: labels[kind] }}`}
        onClick={onRemove}
      >
        <XIcon />
      </Button>
    </span>
  );
}

export function InboxConditions({
  conditions,
  onChange,
}: {
  conditions: readonly InboxCondition[];
  onChange: (next: readonly InboxCondition[]) => void;
}) {
  const gt = useGT();
  const labels = useConditionLabels();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<InboxConditionKind | null>(null);
  const available = (candidate: InboxConditionKind) =>
    !conditions.some((condition) => condition.kind === candidate);
  const itemKinds = ITEM_KINDS.filter(available);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {conditions.map((condition) => (
        <ConditionChip
          key={condition.kind}
          condition={condition}
          onSave={(next) =>
            onChange(conditions.map((current) => (current.kind === next.kind ? next : current)))
          }
          onRemove={() => onChange(conditions.filter((current) => current.kind !== condition.kind))}
        />
      ))}
      {(itemKinds.length > 0 || available("newPing")) && (
        <Popover
          open={open}
          onOpenChange={(next) => {
            if (next) setKind(null);
            setOpen(next);
          }}
        >
          <PopoverTrigger
            render={
              <Button
                size={conditions.length ? "icon-xs" : "xs"}
                variant="ghost-muted"
                aria-label={gt`Add condition`}
              />
            }
          >
            <PlusIcon />
            {conditions.length === 0 && <T>Add condition</T>}
          </PopoverTrigger>
          <PopoverPopup align="start" width="sm" padding={kind ? "default" : "compact"}>
            {kind ? (
              <ConditionForm
                kind={kind}
                initial={[]}
                onSave={(next) => {
                  onChange([...conditions, next]);
                  setOpen(false);
                }}
              />
            ) : (
              <div className="flex flex-col items-start gap-1">
                {itemKinds.length > 0 && (
                  <span className="text-xs font-medium text-muted-foreground">
                    <T>Item</T>
                  </span>
                )}
                {itemKinds.map((candidate) => {
                  const Icon = ICONS[candidate];
                  return (
                    <Button
                      key={candidate}
                      variant="ghost"
                      size="compact"
                      onClick={() => setKind(candidate)}
                    >
                      <Icon />
                      {labels[candidate]}
                    </Button>
                  );
                })}
                {available("newPing") && (
                  <>
                    <span className="text-xs font-medium text-muted-foreground">
                      <T>New activity</T>
                    </span>
                    <Button variant="ghost" size="compact" onClick={() => setKind("newPing")}>
                      <AtSignIcon className="text-primary" />
                      {labels.newPing}
                    </Button>
                  </>
                )}
              </div>
            )}
          </PopoverPopup>
        </Popover>
      )}
    </div>
  );
}
