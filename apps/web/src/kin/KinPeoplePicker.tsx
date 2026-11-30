import {
  KIN_PEOPLE_PICKER,
  kinPeoplePicker,
  type KinPeoplePickerRow,
} from "@t3tools/client-runtime/kin/kinWorkList";
import { CheckIcon } from "lucide-react";
import { useState } from "react";

import { Checkbox } from "../components/ui/checkbox";
import { Input } from "../components/ui/input";
import { MenuGroup, MenuGroupLabel, MenuItem, MenuSearchInput } from "../components/ui/menu";
import { Radio, RadioGroup } from "../components/ui/radio-group";
import { KinAvatar } from "./KinAvatar";

type PickerInput = Omit<Parameters<typeof kinPeoplePicker>[0], "query">;

/** A row's face, name and the one quiet line under it. */
function PickerRowText(props: { readonly row: KinPeoplePickerRow }) {
  const { row } = props;
  return (
    <>
      <KinAvatar avatar={row.avatar} size="sm" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm text-foreground">{row.name}</span>
        {row.line === null ? null : (
          <span className="truncate text-xs text-muted-foreground">{row.line}</span>
        )}
      </span>
    </>
  );
}

const groupsOf = (view: ReturnType<typeof kinPeoplePicker>) =>
  [
    { title: KIN_PEOPLE_PICKER.suggested, rows: view.suggested },
    { title: KIN_PEOPLE_PICKER.agents, rows: view.agents },
    { title: view.everyoneTitle, rows: view.everyone },
  ].filter((group) => group.rows.length > 0);

/**
 * The one picker for a person or an agent, inside a menu that opens under its button: search
 * (focused), Suggested, Agents with what each does, then everyone else A to Z. One pick closes it.
 */
export function KinPeoplePickerMenu(
  props: PickerInput & { readonly onPick: (row: KinPeoplePickerRow) => void },
) {
  const [query, setQuery] = useState("");
  const view = kinPeoplePicker({ ...props, query });
  const first = groupsOf(view)
    .flatMap((group) => group.rows)
    .find((row) => !row.current && row.invited !== true);
  return (
    <div className="flex w-72 max-w-full flex-col">
      <MenuSearchInput
        autoFocus
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || query.trim() === "" || first === undefined) return;
          event.preventDefault();
          props.onPick(first);
        }}
        placeholder={KIN_PEOPLE_PICKER.search}
        aria-label={KIN_PEOPLE_PICKER.search}
      />
      {groupsOf(view).map((group) => (
        <MenuGroup key={group.title}>
          <MenuGroupLabel>{group.title}</MenuGroupLabel>
          {group.rows.map((row) => (
            <MenuItem
              key={row.key}
              disabled={row.current || row.invited === true}
              onClick={() => props.onPick(row)}
            >
              <PickerRowText row={row} />
              {row.current ? <CheckIcon aria-hidden /> : null}
            </MenuItem>
          ))}
        </MenuGroup>
      ))}
      {view.empty === null ? null : <MenuItem disabled>{view.empty}</MenuItem>}
    </div>
  );
}

/**
 * The same picker as a list in a sheet, for choosing one (a project's lead) or several (a
 * project's people) before saving.
 */
export function KinPeoplePickerList(
  props: PickerInput & {
    readonly disabled?: boolean;
  } & (
      | {
          readonly several: false;
          readonly picked: string | null;
          readonly onPick: (key: string) => void;
        }
      | {
          readonly several: true;
          readonly picked: ReadonlyArray<string>;
          readonly onPick: (picked: ReadonlyArray<string>) => void;
        }
    ),
) {
  const [query, setQuery] = useState("");
  const view = kinPeoplePicker({ ...props, query });
  const disabled = props.disabled === true;
  const groups = groupsOf(view).map((group) => (
    <div key={group.title} className="flex flex-col">
      <p className="px-2 pt-3 pb-1 text-xs font-medium text-muted-foreground">{group.title}</p>
      {group.rows.map((row) => (
        <label
          key={row.key}
          className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2 hover:bg-accent"
        >
          {props.several ? (
            <Checkbox
              checked={props.picked.includes(row.key)}
              disabled={disabled || row.invited === true}
              onCheckedChange={(checked) =>
                props.onPick(
                  checked
                    ? [...props.picked, row.key]
                    : props.picked.filter((key) => key !== row.key),
                )
              }
            />
          ) : (
            <Radio value={row.key} disabled={disabled || row.invited === true} />
          )}
          <PickerRowText row={row} />
        </label>
      ))}
    </div>
  ));
  return (
    <div className="flex flex-col gap-1">
      <Input
        autoFocus
        type="search"
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        placeholder={KIN_PEOPLE_PICKER.search}
        aria-label={KIN_PEOPLE_PICKER.search}
      />
      {props.several ? (
        groups
      ) : (
        <RadioGroup
          value={props.picked ?? ""}
          disabled={disabled}
          onValueChange={(value) => props.onPick(String(value))}
        >
          {groups}
        </RadioGroup>
      )}
      {view.empty === null ? null : (
        <p className="px-2 py-3 text-sm text-muted-foreground">{view.empty}</p>
      )}
    </div>
  );
}
