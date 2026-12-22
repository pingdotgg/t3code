import {
  SWARM_COORDINATOR,
  SWARM_USER,
  swarmLinks,
  swarmLook,
  swarmMapLayout,
  swarmMember,
} from "@t3tools/client-runtime/swarm";
import type { ScopedThreadRef, SwarmDetails, SwarmMessage } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { UserIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SwarmAgentTrigger } from "./SwarmAgentTrigger";
import { SwarmAvatar } from "./SwarmAvatar";

const WIDTH = 420;
const HEIGHT = 350;

type Point = { readonly x: number; readonly y: number };

/** How far around a member's bug and name the lines to it stop. */
const CLEARANCE = { x: 34, y: 43 };

function stopShort(end: Point, towards: Point): Point {
  const [dx, dy] = [towards.x - end.x, towards.y - end.y];
  const scale = Math.hypot(dx / CLEARANCE.x, dy / CLEARANCE.y) || 1;
  return { x: end.x + dx / scale, y: end.y + dy / scale };
}

/** Two lines that would run through the coordinator bend around it instead. */
function linkPath(
  first: Point,
  second: Point,
): {
  readonly d: string;
  readonly middle: Point;
  /** Dashes, as fractions of the line, that leave room for a number halfway along it. */
  readonly dashes: string;
} {
  const centre = { x: WIDTH / 2, y: HEIGHT / 2 };
  const from = { x: first.x * WIDTH, y: first.y * HEIGHT };
  const to = { x: second.x * WIDTH, y: second.y * HEIGHT };
  const halfway = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  const distance = (point: Point) => Math.hypot(point.x - centre.x, point.y - centre.y);
  const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
  const bend = distance(from) < 1 || distance(to) < 1 || distance(halfway) > 60 ? 0 : 95;
  const control = {
    x: halfway.x + ((from.y - to.y) / length) * bend,
    y: halfway.y + ((to.x - from.x) / length) * bend,
  };
  const start = stopShort(from, control);
  const end = stopShort(to, control);
  const chord = Math.hypot(end.x - start.x, end.y - start.y);
  const gap = Math.min(0.6, 26 / (chord + (bend * bend) / (chord || 1)));
  return {
    d: `M${start.x} ${start.y}Q${control.x} ${control.y} ${end.x} ${end.y}`,
    middle: {
      x: (start.x + 2 * control.x + end.x) / 4,
      y: (start.y + 2 * control.y + end.y) / 4,
    },
    dashes: `${(1 - gap) / 2} ${gap}`,
  };
}

const percent = (value: number) => `${value * 100}%`;

/** Who messages whom: a line for each two members who talked, thicker the more they did. */
export function SwarmMap({
  details,
  messages,
  awake,
  highlighted,
  onHighlight,
  threadRef,
}: {
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
  messages: ReadonlyArray<SwarmMessage>;
  /** Members whose bugs are not asleep, as in the list of agents. */
  awake: ReadonlySet<string>;
  highlighted: string | null;
  onHighlight: (name: string | null) => void;
}) {
  const gt = useGT();
  const spoke = messages.some((message) => message.author === SWARM_USER);
  const members = [
    SWARM_COORDINATOR,
    ...details.peers.map((peer) => peer.name),
    ...(spoke ? [SWARM_USER] : []),
  ];
  const places = swarmMapLayout(members);
  const links = swarmLinks(messages, members);
  const most = Math.max(1, ...links.map((link) => link.total));
  const label = (name: string) => (name === SWARM_USER ? gt`You` : name);
  const drawn = links.map((link) => {
    const [first, second] = link.pair;
    return {
      ...link,
      ...linkPath(places.get(first)!, places.get(second)!),
      highlighted: first === highlighted || second === highlighted,
      description: gt`${{ first: label(first) }} and ${{ second: label(second) }}: ${{ count: link.total }} messages`,
    };
  });
  return (
    <figure className="mx-auto w-full max-w-2xl">
      <figcaption className="px-3 pt-1 pb-2">
        {drawn.length === 0 ? (
          <T>No one has messaged anyone yet</T>
        ) : (
          <T>Who writes to whom. Thicker lines mean more messages.</T>
        )}
      </figcaption>
      <div className="relative aspect-6/5">
        <svg
          role="img"
          aria-label={
            drawn.length === 0
              ? gt`No messages yet`
              : drawn.map((link) => link.description).join(". ")
          }
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          className="absolute inset-0 size-full"
        >
          {drawn.map((link) => (
            <path
              key={link.pair.join(" ")}
              d={link.d}
              fill="none"
              pathLength={1}
              strokeDasharray={link.highlighted ? link.dashes : undefined}
              strokeWidth={1.5 + (link.total / most) * 5}
              className={cn(
                "transition-opacity",
                link.highlighted ? "stroke-info" : "stroke-foreground/25",
                highlighted !== null && !link.highlighted && "opacity-25",
              )}
            />
          ))}
        </svg>
        {drawn.map((link) =>
          link.highlighted ? (
            <span
              key={link.pair.join(" ")}
              aria-hidden
              className="absolute -translate-x-1/2 -translate-y-1/2 text-xs font-medium tabular-nums"
              style={{ left: percent(link.middle.x / WIDTH), top: percent(link.middle.y / HEIGHT) }}
            >
              {link.total}
            </span>
          ) : null,
        )}
        {members.map((name) => {
          const place = places.get(name)!;
          const member = swarmMember(details, threadRef.environmentId, name);
          const body = (
            <>
              {name === SWARM_USER ? (
                <UserIcon aria-hidden className="size-10 text-icon-muted" />
              ) : (
                <SwarmAvatar
                  look={swarmLook(details.peers, name)}
                  size="large"
                  asleep={!awake.has(name)}
                />
              )}
              <span className="text-xs font-medium whitespace-nowrap">{label(name)}</span>
            </>
          );
          const className = "absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center";
          const style = { left: percent(place.x), top: percent(place.y) };
          return member ? (
            <SwarmAgentTrigger
              key={name}
              panelRef={threadRef}
              peer={member}
              className={cn(className, "rounded-md")}
              style={style}
              onPointerEnter={() => onHighlight(name)}
              onPointerLeave={() => onHighlight(null)}
              onFocus={() => onHighlight(name)}
              onBlur={() => onHighlight(null)}
            >
              {body}
            </SwarmAgentTrigger>
          ) : (
            <div
              key={name}
              className={className}
              style={style}
              onPointerEnter={() => onHighlight(name)}
              onPointerLeave={() => onHighlight(null)}
            >
              {body}
            </div>
          );
        })}
      </div>
    </figure>
  );
}
