import { useGT } from "gt-react";
import { TagIcon } from "lucide-react";
import { useState } from "react";

import { issueFilterLabelChoices } from "~/components/issue/IssueListFilterPickers.logic";
import { addNoteLabel } from "~/components/issue/noteCapture.logic";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSearchInput,
  MenuTrigger,
} from "~/components/ui/menu";

export function NoteLabelsPicker(props: {
  readonly value: ReadonlyArray<string>;
  readonly options: ReadonlyArray<string>;
  readonly onChange: (labels: ReadonlyArray<string>) => void;
  readonly variant: "inline" | "icon";
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const known = props.options.map((name) => ({ name, description: null, color: null }));
  const visible = issueFilterLabelChoices(known, props.value, query);
  const typed = query.trim();
  const canAdd =
    typed.length > 0 &&
    ![...visible.map((label) => label.name), ...props.value].some(
      (name) => name.toLowerCase() === typed.toLowerCase(),
    );
  const summary = props.value.length === 0 ? gt("No labels") : props.value.join(", ");
  const triggerLabel = gt("Labels: {labels}", { labels: summary });

  return (
    <Menu onOpenChange={(open) => (open ? undefined : setQuery(""))}>
      <MenuTrigger
        render={
          props.variant === "icon" ? (
            <Button size="icon-xs" variant="ghost" aria-label={triggerLabel} />
          ) : (
            <Button size="xs" variant="ghost-muted" aria-label={triggerLabel} />
          )
        }
      >
        <TagIcon aria-hidden />
        {props.variant === "inline" ? (
          <span className="max-w-48 truncate">
            {props.value.length === 0 ? gt("Labels") : props.value.join(", ")}
          </span>
        ) : null}
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuSearchInput
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          placeholder={gt("Search or add a label")}
          aria-label={gt("Search or add a label")}
        />
        {canAdd ? (
          <MenuItem
            onClick={() => {
              props.onChange(addNoteLabel(props.value, typed));
              setQuery("");
            }}
          >
            {gt("Add ''{name}''", { name: typed })}
          </MenuItem>
        ) : null}
        {visible.map((label) => (
          <MenuCheckboxItem
            key={label.name}
            checked={props.value.includes(label.name)}
            onCheckedChange={(next) =>
              props.onChange(
                next
                  ? addNoteLabel(props.value, label.name)
                  : props.value.filter((name) => name !== label.name),
              )
            }
          >
            <span className="min-w-0 flex-1 truncate">{label.name}</span>
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
