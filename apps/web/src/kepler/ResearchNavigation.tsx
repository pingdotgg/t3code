import { BookOpenIcon, MessagesSquareIcon, NotebookPenIcon } from "lucide-react";
import { useGT } from "gt-react";

export type Area = "chat" | "sources" | "studio";
export function ResearchNavigation({
  area,
  change,
  count,
  disabled,
}: {
  area: Area;
  change: (area: Area) => void;
  count: number;
  disabled: boolean;
}) {
  const gt = useGT();
  const pages = [
    {
      id: "chat",
      icon: MessagesSquareIcon,
      title: gt`Ask AI`,
      hint: gt`Compare answers and discuss`,
    },
    {
      id: "sources",
      icon: BookOpenIcon,
      title: gt`Sources`,
      hint: gt`Find papers and save evidence`,
    },
    {
      id: "studio",
      icon: NotebookPenIcon,
      title: gt`Manuscript studio`,
      hint: gt`Write, review and export`,
    },
  ] as const;
  return (
    <nav
      aria-label={gt`Research tools`}
      className="grid grid-cols-3 gap-1 rounded-2xl border bg-muted/40 p-1.5"
    >
      {pages.map(({ id, icon: Icon, title, hint }) => (
        <button
          type="button"
          key={id}
          disabled={disabled}
          aria-pressed={area === id}
          onClick={() => change(id)}
          className="flex min-w-0 flex-col items-center justify-center gap-1.5 rounded-xl border border-transparent px-1 py-3 text-center text-xs text-muted-foreground hover:bg-background/70 aria-pressed:border-border aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm sm:flex-row sm:justify-start sm:gap-3 sm:px-4 sm:text-left sm:text-sm"
        >
          <Icon className="size-5 shrink-0 text-primary" />
          <span className="min-w-0">
            <span className="font-medium">
              {title}
              {id === "sources" && count > 0 ? " · " + count : ""}
            </span>
            <span className="mt-0.5 hidden text-xs text-muted-foreground lg:block">{hint}</span>
          </span>
        </button>
      ))}
    </nav>
  );
}
