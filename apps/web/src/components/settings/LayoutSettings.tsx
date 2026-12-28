import { useGT } from "gt-react";
import { useId, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import {
  useNavigationPosition,
  usePageStyle,
  type NavigationPosition,
  type PageStyle,
} from "../../workspaceLayoutPreference";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";

const ROW_WIDTHS = ["w-full", "w-4/5", "w-11/12", "w-3/5"];

/** The window in small, drawn in the current theme. */
function LayoutWireframe({
  pageStyle,
  navigation,
}: {
  readonly pageStyle: PageStyle;
  readonly navigation: NavigationPosition;
}) {
  const links = ["a", "b", "c", "d"].map((link) => (
    <span key={link} className="size-1.5 shrink-0 rounded-xs bg-foreground/45" />
  ));
  return (
    <span
      aria-hidden
      className="relative flex h-20 w-full overflow-hidden rounded-lg border border-border/60 bg-sidebar @lg/settings-page:h-24"
    >
      {navigation === "left" ? (
        <span className="mt-3.5 flex w-3.5 shrink-0 flex-col items-center gap-1.5 border-r border-border/60 pt-0.5">
          {links}
        </span>
      ) : null}
      <span className="flex w-1/4 shrink-0 flex-col gap-1.5 px-1.5 pt-4 pb-1.5">
        {ROW_WIDTHS.map((width) => (
          <span key={width} className={cn("h-1 shrink-0 rounded-full bg-foreground/12", width)} />
        ))}
        {navigation === "bottom" ? <span className="mt-auto flex gap-1">{links}</span> : null}
      </span>
      <span
        className={cn(
          "flex min-w-0 flex-1 flex-col gap-1.5 border-border/60 bg-background p-2",
          pageStyle === "inset" ? "my-1 me-1 rounded-md border" : "border-l",
        )}
      >
        <span className="h-1 w-1/3 rounded-full bg-foreground/35" />
        <span className="mt-1.5 h-1 w-4/5 rounded-full bg-foreground/12" />
        <span className="h-1 w-3/5 rounded-full bg-foreground/12" />
        <span className="mt-auto h-2.5 w-full rounded-sm border border-border/60" />
      </span>
      <span className="absolute top-1.5 left-1.5 flex gap-0.5">
        <span className="size-1 rounded-full bg-foreground/25" />
        <span className="size-1 rounded-full bg-foreground/25" />
        <span className="size-1 rounded-full bg-foreground/25" />
      </span>
    </span>
  );
}

function LayoutChoice<Value extends string>({
  id,
  title,
  value,
  options,
  onChange,
}: {
  readonly id?: string;
  readonly title: string;
  readonly value: Value;
  readonly options: ReadonlyArray<{
    readonly value: Value;
    readonly label: string;
    readonly preview: ReactNode;
  }>;
  readonly onChange: (value: Value) => void;
}) {
  const titleId = useId();
  return (
    <div id={id} aria-labelledby={titleId} className="flex min-w-0 flex-col gap-2" role="group">
      <h3 id={titleId} className="text-sm font-medium">
        {title}
      </h3>
      <div className="grid grid-cols-2 gap-2 @lg/settings-page:gap-3">
        {options.map((option) => {
          const isActive = option.value === value;
          return (
            <button
              key={option.value}
              aria-pressed={isActive}
              className={cn(
                "flex min-w-0 cursor-pointer flex-col gap-2 rounded-lg border p-2 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                isActive
                  ? "border-foreground/50 bg-foreground/[0.04] forced-colors:bg-[Highlight]"
                  : "border-foreground/10 hover:bg-foreground/[0.03]",
              )}
              onClick={() => onChange(option.value)}
              type="button"
            >
              {option.preview}
              <span
                className={cn(
                  "truncate text-center text-sm font-medium",
                  isActive ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {option.label}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Each drawing shows its own choice together with the other one as it is now. */
export function LayoutSettings() {
  const subsection = useSettingsSubsection();
  const gt = useGT();
  const setting = useSearchableSetting();
  const [pageStyle, setPageStyle] = usePageStyle();
  const [navigation, setNavigation] = useNavigationPosition();
  return (
    <SettingsSection {...subsection("appearance-layout")} variant="plain">
      <div className="grid w-full gap-4 @lg/settings-page:grid-cols-2">
        <LayoutChoice<PageStyle>
          {...setting("page-style")}
          value={pageStyle}
          onChange={setPageStyle}
          options={[
            {
              value: "inset",
              label: gt`Inset`,
              preview: <LayoutWireframe pageStyle="inset" navigation={navigation} />,
            },
            {
              value: "flat",
              label: gt`Flat`,
              preview: <LayoutWireframe pageStyle="flat" navigation={navigation} />,
            },
          ]}
        />
        <LayoutChoice<NavigationPosition>
          {...setting("navigation-position")}
          value={navigation}
          onChange={setNavigation}
          options={[
            {
              value: "left",
              label: gt`Left`,
              preview: <LayoutWireframe pageStyle={pageStyle} navigation="left" />,
            },
            {
              value: "bottom",
              label: gt`Bottom`,
              preview: <LayoutWireframe pageStyle={pageStyle} navigation="bottom" />,
            },
          ]}
        />
      </div>
    </SettingsSection>
  );
}
