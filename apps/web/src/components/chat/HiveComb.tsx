import { useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useId, useState } from "react";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { cn } from "../../lib/utils";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import {
  isSettledStatus,
  isWorkingStatus,
  normalizeMemberHandle,
  type HiveEvent,
  type HiveMemberSnapshot,
  type SwarmWorkstreamGroup,
} from "./swarmHiveModel";
import styles from "./hive.module.css";

const BEE_COLORS = ["#c88ae4", "#70d69a", "#7898f0", "#f58cab", "#57cbbd", "#f4986b"];
const TILE_TINTS = [
  "color-mix(in srgb, #c88ae4 18%, var(--card))",
  "color-mix(in srgb, #70d69a 18%, var(--card))",
  "color-mix(in srgb, #7898f0 18%, var(--card))",
  "color-mix(in srgb, #f58cab 18%, var(--card))",
  "color-mix(in srgb, #57cbbd 18%, var(--card))",
  "color-mix(in srgb, #f4986b 18%, var(--card))",
];

function hashString(input: string | undefined): number {
  let hash = 0;
  for (const c of input ?? "") hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return hash;
}

export function Bee({
  id,
  crown = false,
  retired = false,
  size,
}: {
  id?: string | undefined;
  crown?: boolean;
  retired?: boolean;
  size?: "sm" | "md" | "lg";
}) {
  const hash = hashString(id);
  const sizeClass =
    size === "sm"
      ? styles.beeSm
      : size === "md"
        ? styles.beeMd
        : size === "lg"
          ? styles.beeLg
          : styles.bee;
  return (
    <svg
      viewBox="0 0 32 28"
      aria-hidden="true"
      className={cn(sizeClass, retired && styles.beeRetired)}
      shapeRendering="crispEdges"
      style={{ color: crown ? "#f9bd4e" : BEE_COLORS[hash % BEE_COLORS.length] }}
    >
      <ellipse cx="16" cy="26" rx="10" ry="1" fill="var(--hive-shadow)" opacity=".2" />
      <path
        fill="var(--hive-outline)"
        d="M3 14h3v-4h5V7h4v3h9v2h3v3h4v2h-3v4h-3v2H9v-2H4v-2H2v-4h1z"
      />
      <path
        fill="currentColor"
        d="M4 14h3v-3h6v2h2v6h-2v3H8v-2H4zm12-2h3v2h2v6h-3v2h-3v-3h2v-5h-1zm7 1h2v2h2v4h-2v2h-3v-3h2v-3h-1z"
      />
      <path
        fill="var(--hive-highlight)"
        opacity=".55"
        d="M6 14h2v-2h4v2H9v2H6zm11-1h2v3h-2zm6 0h2v2h-2z"
      />
      <path fill="var(--hive-eye)" d="M6 16h3v3H6zm3 6h3v2H9zm11 0h3v2h-3z" />
      <g>
        <path fill="var(--hive-wing-edge)" d="M14 11V7h2V4h6v2h2v4h-3v2h-5v2h-2z" />
        <path fill="var(--hive-wing-light)" d="M15 10V7h3V5h4v3h-3v3h-4z" />
        <path fill="var(--hive-wing-shade)" d="M19 11V7h4V5h5v2h2v3h-3v2h-5v1h-3z" />
        <path fill="var(--hive-wing-glint)" d="M21 10V8h3V6h3v2h-2v2z" />
      </g>
      {crown && (
        <g>
          <path fill="var(--hive-crown-edge)" d="M3 4h2v2h2V2h2v3h2V1h2v8H4z" />
          <path fill="var(--hive-crown)" d="M3 3h2v2h2V1h2v3h2V0h2v6H4z" />
          <path fill="var(--hive-crown-light)" d="M5 7h7v1H5z" />
        </g>
      )}
    </svg>
  );
}

export function BeeAvatarTile({
  id,
  crown = false,
  working = false,
  sleeping = false,
  size = "md",
  className,
}: {
  id?: string | undefined;
  crown?: boolean;
  working?: boolean;
  sleeping?: boolean;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const hash = hashString(id);
  const dims = size === "sm" ? "size-8" : size === "lg" ? "size-12" : "size-10";
  const background = crown ? "#181a20" : TILE_TINTS[hash % TILE_TINTS.length];
  return (
    <span
      className={cn(styles.avatarTile, dims, className)}
      style={{ background }}
      aria-hidden="true"
    >
      {sleeping && !working && <span className={styles.avatarSleepBadge}>Z</span>}
      <Bee id={id} crown={crown} size={size === "lg" ? "lg" : size === "sm" ? "sm" : "md"} />
      {working && <span className={styles.avatarStatusDot} />}
    </span>
  );
}

function HexProgress({ fraction }: { fraction: number }) {
  const gradient = useId();
  const outline = "M120 2 H181 L238 90 L181 178 H59 L2 90 L59 2 Z";
  return (
    <svg
      className={styles.perimeter}
      viewBox="0 0 240 180"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradient} x1="0%" y1="0%" x2="100%" y2="85%">
          <stop stopColor="var(--edge-start)" />
          <stop offset=".5" stopColor="var(--edge-mid)" />
          <stop offset="1" stopColor="var(--edge-end)" />
        </linearGradient>
      </defs>
      <path d={outline} className={styles.track} />
      <path
        d={outline}
        className={styles.trace}
        pathLength="100"
        stroke={`url(#${gradient})`}
        strokeDasharray="100 100"
        strokeDashoffset={100 * (1 - fraction)}
        opacity={fraction > 0 ? 1 : 0}
      />
    </svg>
  );
}

export function HiveComb({
  members,
  threads,
  selected,
  selectedThreadId,
  zoom = 1,
  onSelectThread,
  onOpenWorker,
  onShowMembers,
}: {
  members: HiveMemberSnapshot[];
  threads?: readonly SwarmWorkstreamGroup[];
  selected: HiveEvent | undefined;
  selectedThreadId?: string | null;
  zoom?: number;
  onSelectThread?: (threadId: string | null) => void;
  onOpenWorker: (id: ThreadId, intent: SideThreadOpenIntent) => void;
  onShowMembers: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const marker = useId();
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(null);
  const activeSelectedId = selectedThreadId !== undefined ? selectedThreadId : internalSelectedId;
  const setSelectedId = (id: string | null) => {
    setInternalSelectedId(id);
    onSelectThread?.(id);
  };

  const finished = members.filter((member) => isSettledStatus(member.status));
  const active = members.filter((member) => !isSettledStatus(member.status));
  const done = finished.filter((member) => member.status === "completed").length;
  const completion = members.length ? done / members.length : 0;

  // Build workstream hexes: 3-hex honeycomb around center Coordinator when >= 3 threads,
  // otherwise 2 top-row hexes above Coordinator.
  const isThreeLayout = !!threads && threads.length >= 3;
  const threeSlotClasses = [styles.slotTop!, styles.slotBottomLeft!, styles.slotBottomRight!];
  const hexGroups: {
    id: string;
    title: string;
    goal: string;
    rows: HiveMemberSnapshot[];
    doneCount: number;
    totalCount: number;
    slotClass: string;
    point: { x: number; y: number };
  }[] = isThreeLayout
    ? threads.slice(0, 3).map((thread, idx) => ({
        id: thread.id,
        title: thread.title,
        goal: thread.goal,
        rows: thread.members,
        doneCount: thread.doneCount,
        totalCount: thread.totalCount,
        slotClass: threeSlotClasses[idx]!,
        point: idx === 0 ? { x: 50, y: 19 } : idx === 1 ? { x: 24, y: 78 } : { x: 76, y: 78 },
      }))
    : threads && threads.length >= 2
      ? threads.slice(0, 2).map((thread, idx) => ({
          id: thread.id,
          title: thread.title,
          goal: thread.goal,
          rows: thread.members,
          doneCount: thread.doneCount,
          totalCount: thread.totalCount,
          slotClass: idx === 0 ? styles.slot0! : styles.slot1!,
          point: idx === 0 ? { x: 21, y: 42 } : { x: 79, y: 42 },
        }))
      : [
          {
            id: "active",
            title: active.every((member) => member.status === "running") ? gt`Working` : gt`Agents`,
            goal: gt`Active parallel workers in this swarm.`,
            rows: active,
            doneCount: 0,
            totalCount: active.length,
            slotClass: styles.slot0!,
            point: { x: 21, y: 42 },
          },
          {
            id: "finished",
            title: finished.length === done ? gt`Done` : gt`Finished`,
            goal: gt`Completed workers in this swarm.`,
            rows: finished,
            doneCount: done,
            totalCount: finished.length,
            slotClass: styles.slot1!,
            point: { x: 79, y: 42 },
          },
        ];

  const coordPoint = isThreeLayout ? { x: 50, y: 56 } : { x: 50, y: 66 };
  const post = selected?.change.kind === "post" ? selected.change : null;
  const pointFor = (id: string | undefined) => {
    if (!id) return coordPoint;
    const found = hexGroups.find((g) => g.rows.some((member) => member.id === id));
    return found?.point ?? hexGroups[0]?.point ?? coordPoint;
  };
  const sender = pointFor(post?.from?.id);
  const destinations = new Map<number, ReturnType<typeof pointFor>>();
  if (post) {
    for (const member of members) {
      if (post.mentions.includes(normalizeMemberHandle(member.name))) {
        const point = pointFor(member.id);
        destinations.set(point.x, point);
      }
    }
    if (post.mentions.includes("coordinator")) destinations.set(50, pointFor(undefined));
  }

  const selectedGroup = hexGroups.find((g) => g.id === activeSelectedId) ?? null;

  return (
    <div className="flex flex-col gap-3">
      <div className={styles.field}>
        <div
          className={cn(styles.comb, isThreeLayout && styles.combThree)}
          style={zoom !== 1 ? { transform: `scale(${zoom})` } : undefined}
        >
          {hexGroups.map((group) => {
            const isSelected = selectedGroup?.id === group.id;
            const groupFraction =
              group.totalCount > 0 ? group.doneCount / group.totalCount : completion;
            return (
              <section
                key={group.id}
                data-hive-hex={group.id}
                data-hive-selected={isSelected ? "true" : undefined}
                onClick={() => setSelectedId(isSelected ? null : group.id)}
                className={cn(
                  styles.cell,
                  styles.cellInteractive,
                  group.slotClass,
                  isSelected && styles.cellSelected,
                )}
              >
                <HexProgress
                  fraction={threads && threads.length >= 2 ? groupFraction : completion}
                />
                <div className={styles.cellContents}>
                  <h3>{group.title}</h3>
                  <span className={styles.cellCount}>
                    {group.doneCount}/{group.totalCount}
                  </span>
                  <div className={styles.shelf}>
                    {group.rows.slice(0, isThreeLayout ? 4 : 2).map((member) => (
                      <button
                        key={member.id}
                        type="button"
                        className={styles.worker}
                        aria-label={`${member.name} · ${threadRelationshipStatusLabel(member.status, m)}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenWorker(member.threadId, "primary");
                        }}
                      >
                        <Bee id={member.id} retired={isSettledStatus(member.status)} />
                        <span>{member.name}</span>
                      </button>
                    ))}
                    {!group.rows.length && (
                      <span className={styles.vacant} aria-hidden="true">
                        ·
                      </span>
                    )}
                  </div>
                  {group.rows.length > (isThreeLayout ? 4 : 2) && (
                    <button
                      type="button"
                      className={styles.overflow}
                      onClick={(e) => {
                        e.stopPropagation();
                        onShowMembers();
                      }}
                      aria-label={`${gt`Show more`} · ${group.title}`}
                    >
                      +{group.rows.length - (isThreeLayout ? 4 : 2)}
                    </button>
                  )}
                </div>
              </section>
            );
          })}
          <section className={cn(styles.cell, styles.queen, isThreeLayout && styles.queenCenter)}>
            <HexProgress fraction={completion} />
            <div className={styles.cellContents}>
              <Bee crown />
              <h3>{gt`Coordinator`}</h3>
              <span className={styles.progressLabel}>
                {gt`${{ done }} of ${{ total: members.length }} done`}
              </span>
            </div>
          </section>
          {destinations.size > 0 && (
            <svg
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              aria-hidden="true"
              className={styles.routes}
            >
              <defs>
                <marker
                  id={marker}
                  orient="auto"
                  markerWidth="5"
                  markerHeight="5"
                  refX="4"
                  refY="2.5"
                >
                  <path d="M0 0L5 2.5L0 5z" fill="var(--hive-route)" />
                </marker>
              </defs>
              {[...destinations.values()].map((p) => (
                <path
                  key={p.x}
                  d={
                    sender.x === p.x
                      ? `M${p.x - 3} ${p.y} q-6 14 6 0`
                      : `M${sender.x} ${sender.y} Q50 88 ${p.x} ${p.y}`
                  }
                  fill="none"
                  stroke="var(--hive-route)"
                  strokeWidth=".55"
                  markerEnd={`url(#${marker})`}
                />
              ))}
            </svg>
          )}
        </div>
      </div>

      {/* Legend */}
      <div className={styles.legend}>
        <span className={styles.legendItem}>
          <span className="inline-block h-0.5 w-4 rounded-full bg-success" aria-hidden="true" />
          {gt`Tasks done`}
        </span>
        <span className={styles.legendItem}>
          <span className="inline-block h-0.5 w-4 rounded-full bg-primary" aria-hidden="true" />
          {gt`Message just sent`}
        </span>
        <span className={styles.legendItem}>
          <span
            className="inline-block h-0.5 w-4 border-t-2 border-dashed border-warning"
            aria-hidden="true"
          />
          {gt`Waiting on`}
        </span>
      </div>

      {/* Selected workstream detail card (matches Screenshot 7) */}
      {selectedGroup && (
        <div
          data-hive-selected-card={selectedGroup.id}
          className="rounded-xl border border-border bg-card p-3.5 shadow-xs"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h4 className="text-sm font-semibold text-foreground">{selectedGroup.title}</h4>
              {selectedGroup.goal && (
                <p className="mt-0.5 text-xs text-muted-foreground">{selectedGroup.goal}</p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-xs tabular-nums text-muted-foreground">
                {gt`${{ done: selectedGroup.doneCount }} of ${{ total: selectedGroup.totalCount }} done`}
              </span>
              <button
                type="button"
                aria-label={gt`Close details`}
                onClick={() => setSelectedId(null)}
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
          </div>

          <div className="mt-3 flex flex-col gap-1.5">
            {selectedGroup.rows.length > 0 ? (
              selectedGroup.rows.map((member) => {
                const working = isWorkingStatus(member.status);
                const settled = isSettledStatus(member.status);
                const statusText = working
                  ? gt`Working`
                  : settled
                    ? threadRelationshipStatusLabel(member.status, m)
                    : gt`Resting`;
                return (
                  <button
                    key={member.id}
                    type="button"
                    {...trigger((intent) => onOpenWorker(member.threadId, intent))}
                    className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-muted/70"
                  >
                    <BeeAvatarTile
                      id={member.id}
                      working={working}
                      sleeping={!working && !settled}
                      size="sm"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline gap-1.5">
                        <span className="text-xs font-semibold text-foreground">{member.name}</span>
                        {member.task && (
                          <span className="truncate text-xs text-muted-foreground">
                            {member.task}
                          </span>
                        )}
                      </div>
                      <p className="truncate text-2xs text-muted-foreground">
                        {member.activity ?? member.lastPostText ?? gt`No posts yet`}
                      </p>
                    </div>
                    <span
                      className={cn(
                        "shrink-0 text-xs font-medium",
                        working
                          ? "text-primary"
                          : settled
                            ? "text-success"
                            : "text-muted-foreground",
                      )}
                    >
                      {statusText}
                    </span>
                  </button>
                );
              })
            ) : (
              <p className="text-xs text-muted-foreground">{gt`No agents yet`}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
