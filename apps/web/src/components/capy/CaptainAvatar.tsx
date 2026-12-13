import { CAPTAIN_AVATAR_COLORS } from "../../capy/captainsStore";
import { cn } from "../../lib/utils";

/** A Captain's avatar: their initial on one of the crew colors, with a small cap mark. */
export function CaptainAvatar({
  name,
  avatar,
  className,
  unread = false,
}: {
  name: string;
  avatar: number;
  className?: string;
  unread?: boolean;
}) {
  const [background, foreground] =
    CAPTAIN_AVATAR_COLORS[Math.abs(avatar) % CAPTAIN_AVATAR_COLORS.length]!;
  const initial = name.trim().charAt(0).toUpperCase() || "?";
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-md text-ui font-semibold select-none",
        className,
      )}
      style={{ background, color: foreground }}
    >
      <svg
        viewBox="0 0 32 32"
        className="pointer-events-none absolute inset-0 size-full opacity-25"
        aria-hidden
      >
        <path
          d="M4 13c2-6 7-9 12-9s10 3 12 9c-3-1.5-7.5-2.4-12-2.4S7 11.5 4 13Z"
          fill="currentColor"
        />
        <rect x="6" y="12.6" width="20" height="2.2" rx="1.1" fill="currentColor" />
      </svg>
      <span className="relative mt-1.5">{initial}</span>
      {unread ? (
        <span className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full border-2 border-sidebar bg-primary" />
      ) : null}
    </span>
  );
}
