import type { SidebarLimitAccount, WindowReading } from "../../hooks/sidebarUsage";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";

function Ring({ radius, reading }: { radius: number; reading: WindowReading }) {
  const { remaining, pace } = reading;
  const length = 2 * Math.PI * radius;
  return (
    <g
      transform="rotate(-90 22 22)"
      opacity={reading.resetting ? 0.5 : 1}
      fill="none"
      strokeWidth={2.5}
    >
      <circle
        cx={22}
        cy={22}
        r={radius}
        stroke="currentColor"
        strokeOpacity={0.17}
        strokeDasharray={remaining === null ? "2 3" : undefined}
      />
      {remaining !== null && (
        <circle
          cx={22}
          cy={22}
          r={radius}
          stroke="currentColor"
          strokeDasharray={length}
          strokeDashoffset={length * (1 - remaining / 100)}
          className="motion-safe:transition-[stroke-dashoffset] motion-safe:duration-200"
        />
      )}
      {pace !== null && (
        <circle
          cx={22 + radius}
          cy={22}
          r={1.75}
          transform={`rotate(${pace * 3.6} 22 22)`}
          fill="var(--foreground)"
          stroke="var(--sidebar)"
          strokeWidth={1}
        />
      )}
    </g>
  );
}

export function UsageLogo({ account }: { account: SidebarLimitAccount }) {
  return (
    <ProviderInstanceIcon
      driverKind={account.driver}
      displayName={account.displayName ?? account.driver}
      accentColor={account.accentColor}
      acpRegistryIconUrl={account.iconUrl}
      showBadge={false}
      className="size-[18px]"
      iconClassName="size-[18px]"
    />
  );
}

export function ProviderUsageRing({
  account,
  session,
  weekly,
  color,
  stale,
}: {
  account: SidebarLimitAccount;
  session: WindowReading;
  weekly: WindowReading;
  color: string;
  stale: boolean;
}) {
  return (
    <span aria-hidden className="relative grid size-[44px] place-items-center">
      <svg
        viewBox="0 0 44 44"
        width="44"
        height="44"
        className="absolute inset-0"
        style={{ color, opacity: stale ? 0.55 : 1 }}
      >
        <Ring radius={20} reading={session} />
        <Ring radius={15} reading={weekly} />
      </svg>
      <UsageLogo account={account} />
      {stale && (
        <span className="absolute right-0 bottom-0 z-40 grid size-3.5 place-items-center rounded-full bg-sidebar text-xs font-bold text-sidebar-foreground">
          !
        </span>
      )}
    </span>
  );
}
