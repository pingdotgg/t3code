import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

/** The head of an opened item. It takes the place of the page head, at the same size. */
export function SettingsDetailHead({
  id,
  icon,
  name,
  detail,
  actions,
  wideActions = false,
}: {
  readonly id?: string;
  readonly icon: ReactNode;
  readonly name: ReactNode;
  /** One line under the name. */
  readonly detail?: ReactNode;
  readonly actions?: ReactNode;
  /** Gives the actions a line of their own on a narrow page. */
  readonly wideActions?: boolean;
}) {
  return (
    <header
      id={id}
      data-workspace-focus-default=""
      tabIndex={-1}
      className={cn(
        "flex min-h-8 items-start gap-4 outline-none",
        wideActions && "@max-lg/settings-page:flex-wrap",
      )}
    >
      <div className="flex size-14 shrink-0 items-center justify-center [&>svg]:size-7">{icon}</div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {typeof name === "string" ? (
          <h1
            dir="auto"
            className="text-xl [overflow-wrap:anywhere] @lg/settings-page:text-2xl font-semibold tracking-tight text-foreground"
          >
            {name}
          </h1>
        ) : (
          name
        )}
        {detail ? (
          <div className="flex min-h-6 min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            {detail}
          </div>
        ) : null}
      </div>
      {actions ? (
        <div
          className={cn(
            "flex min-h-8 shrink-0 items-center gap-2",
            wideActions && "@max-lg/settings-page:w-full @max-lg/settings-page:justify-end",
          )}
        >
          {actions}
        </div>
      ) : null}
    </header>
  );
}

export const SETTINGS_DETAIL_ICON_CLASS_NAME =
  "flex size-14 items-center justify-center rounded-xl border border-border/60 text-foreground [&>svg]:size-7";
