import add from "@/assets/superhero/add.svg?raw";
import check from "@/assets/superhero/check.svg?raw";
import chevronDown from "@/assets/superhero/chevron-down.svg?raw";
import close from "@/assets/superhero/close.svg?raw";
import copy from "@/assets/superhero/copy.svg?raw";
import errorCircle from "@/assets/superhero/error-circle.svg?raw";
import list from "@/assets/superhero/list.svg?raw";
import send from "@/assets/superhero/send.svg?raw";
import spinner from "@/assets/superhero/spinner.svg?raw";
import { cn } from "@/lib/utils";

// The superheroicons 16/solid glyphs the native panel draws (`superhero/<name>.svg`),
// bundled so standalone mode needs no host assets.
const ICONS = {
  add,
  check,
  "chevron-down": chevronDown,
  close,
  copy,
  "error-circle": errorCircle,
  list,
  send,
  spinner,
} as const;

export type IconName = keyof typeof ICONS;

export function Icon({
  name,
  size,
  className,
}: {
  name: IconName;
  size: number;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0 [&>svg]:size-full", className)}
      style={{ width: size, height: size }}
      dangerouslySetInnerHTML={{ __html: ICONS[name] }}
    />
  );
}
