import { cn } from "~/lib/utils";
import { profileInitial } from "~/state/desktopProfiles";

const SIZE_CLASSES = {
  sm: "size-5 text-[10px]",
  md: "size-6 text-[11px]",
  lg: "size-9 text-sm",
} as const;

export function ProfileAvatar({
  name,
  color,
  size = "sm",
}: {
  readonly name: string;
  readonly color: string;
  readonly size?: keyof typeof SIZE_CLASSES;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-white",
        SIZE_CLASSES[size],
      )}
      style={{ backgroundColor: color }}
    >
      {profileInitial(name)}
    </span>
  );
}
