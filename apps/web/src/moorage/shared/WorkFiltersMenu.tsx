import { part, plural, T, useGT } from "gt-react";
import { ListFilterIcon, ShapesIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuPopup,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { KIND_ICON } from "./look";
import { WORK_KINDS, type WorkKind } from "./workFilter";

/** The Work list's filters beyond the left side's, behind one button as T3 Code's lists keep theirs. */
export function WorkFiltersMenu({
  kinds,
  onKinds,
  size = "default",
}: {
  readonly kinds: ReadonlyArray<WorkKind>;
  readonly onKinds: (kinds: ReadonlyArray<WorkKind>) => void;
  /** Small beside the list's other small controls. */
  readonly size?: "default" | "sm";
}) {
  const gt = useGT();
  const label = {
    epic: gt({ context: "work item kind, plural" })`Epics`,
    feature: gt({ context: "work item kind, plural" })`Features`,
    story: gt({ context: "work item kind, plural" })`Stories`,
    bug: gt({ context: "work item kind, plural" })`Bugs`,
  } satisfies Record<WorkKind, string>;
  const [only] = kinds;
  return (
    <Menu>
      <MenuTrigger render={<Button variant="outline" size={size} />}>
        <ListFilterIcon className="size-4" />
        <span>
          <T>Filters</T>
        </span>
        {kinds.length > 0 && kinds.length < WORK_KINDS.length ? (
          <span className="rounded-full bg-muted px-1.5 text-xs text-muted-foreground tabular-nums">
            {kinds.length}
          </span>
        ) : null}
      </MenuTrigger>
      <MenuPopup align="end" side="bottom">
        <MenuSub>
          <MenuSubTrigger>
            <ShapesIcon aria-hidden className="size-3.5" />
            <span className="flex-1">{gt({ context: "work item filter" })`Kind`}</span>
            <span className="min-w-0 max-w-32 truncate text-xs text-muted-foreground">
              {only === undefined
                ? gt`All kinds`
                : kinds.length === 1
                  ? label[only]
                  : gt`${plural(
                      { count: kinds.length },
                      {
                        one: part`${{ count: kinds.length }} kind`,
                        other: part`${{ count: kinds.length }} kinds`,
                      },
                    )}`}
            </span>
          </MenuSubTrigger>
          <MenuSubPopup>
            {WORK_KINDS.map((kind) => {
              const Icon = KIND_ICON[kind];
              return (
                <MenuCheckboxItem
                  key={kind}
                  checked={kinds.includes(kind)}
                  onCheckedChange={(checked) =>
                    onKinds(
                      WORK_KINDS.filter((each) => (each === kind ? checked : kinds.includes(each))),
                    )
                  }
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Icon aria-hidden className="size-3.5" />
                    <span className="min-w-0 flex-1 truncate">{label[kind]}</span>
                  </span>
                </MenuCheckboxItem>
              );
            })}
          </MenuSubPopup>
        </MenuSub>
      </MenuPopup>
    </Menu>
  );
}
