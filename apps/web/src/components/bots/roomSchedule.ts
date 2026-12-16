// "Schedule a message" from the Bots panel (fork/workflows/BOTS.md, "Schedules"): a link to Settings → Scheduled tasks
// that opens its editor already bound to the room's thread, continuing it, with the message as its prompt. The server
// sends a keeper-less room's runs through bots.send (apps/server/src/fork/scheduledRoomSend.ts).
import {
  BOT_MESSAGE_MAX_CHARS,
  type EnvironmentId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { roomScheduleTitle } from "@t3tools/client-runtime/bots";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeId = Schema.decodeUnknownOption(TrimmedNonEmptyString);

export interface RoomScheduleSearch {
  readonly roomThreadId?: ThreadId | undefined;
  readonly roomProjectId?: ProjectId | undefined;
  readonly roomPrompt?: string | undefined;
  /** Every day at this time ("HH:MM", the server's time), as the morning brief's schedule. */
  readonly roomDailyAt?: string | undefined;
}

const ROOM_KEYS = ["roomThreadId", "roomProjectId", "roomPrompt", "roomDailyAt"] as const;
const TIME_OF_DAY = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;
const EVERY_DAY: ReadonlySet<number> = new Set([0, 1, 2, 3, 4, 5, 6]);

/** The search of a link to Scheduled tasks that opens the editor for this room. */
export function roomScheduleLinkSearch(room: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly prompt: string;
  readonly dailyAt?: string;
}) {
  return {
    environmentId: room.environmentId,
    roomThreadId: room.threadId,
    roomProjectId: room.projectId,
    roomPrompt: room.prompt,
    ...(room.dailyAt === undefined ? {} : { roomDailyAt: room.dailyAt }),
  };
}

/**
 * The room link's keys of a search. As with the page's own keys, one present but invalid decodes to an explicit
 * undefined, so the router's search merge can't keep the raw value; absent keys stay absent.
 */
export function roomScheduleSearch(raw: Record<string, unknown>): RoomScheduleSearch {
  const threadId = decodeId(raw.roomThreadId).pipe(Option.map(ThreadId.make));
  const projectId = decodeId(raw.roomProjectId).pipe(Option.map(ProjectId.make));
  if (Option.isNone(threadId) || Option.isNone(projectId)) {
    return ROOM_KEYS.some((key) => Object.hasOwn(raw, key))
      ? {
          roomThreadId: undefined,
          roomProjectId: undefined,
          roomPrompt: undefined,
          roomDailyAt: undefined,
        }
      : {};
  }
  const prompt = raw.roomPrompt;
  return {
    roomThreadId: threadId.value,
    roomProjectId: projectId.value,
    ...(Object.hasOwn(raw, "roomPrompt")
      ? {
          roomPrompt:
            typeof prompt === "string" && prompt.length <= BOT_MESSAGE_MAX_CHARS
              ? prompt
              : undefined,
        }
      : {}),
    ...(Object.hasOwn(raw, "roomDailyAt")
      ? {
          roomDailyAt:
            typeof raw.roomDailyAt === "string" && TIME_OF_DAY.test(raw.roomDailyAt)
              ? raw.roomDailyAt
              : undefined,
        }
      : {}),
  };
}

/** A search without the room link's keys, as it is once the editor it opened closes. */
export function withoutRoomSchedule<S extends RoomScheduleSearch>(
  search: S,
): Omit<S, keyof RoomScheduleSearch> {
  const {
    roomThreadId: _thread,
    roomProjectId: _project,
    roomPrompt: _prompt,
    roomDailyAt: _dailyAt,
    ...rest
  } = search;
  return rest;
}

/** What the editor starts with for a room link, over its empty draft; null without one. */
export function roomScheduleDraft(search: RoomScheduleSearch) {
  if (search.roomThreadId === undefined || search.roomProjectId === undefined) return null;
  const prompt = search.roomPrompt ?? "";
  return {
    title: roomScheduleTitle(prompt),
    prompt,
    projectId: search.roomProjectId,
    threadId: search.roomThreadId,
    threadMode: "continue" as const,
    // The room's runs go through bots.send and use no workspace of the task's: the project's folder, the plainest.
    workspaceMode: "root" as const,
    ...(search.roomDailyAt === undefined
      ? {}
      : { scheduleMode: "fixed" as const, timeOfDay: search.roomDailyAt, weekdays: EVERY_DAY }),
  };
}

/** The prompt a room link starts with: the only listening bot's mention, or every listening bot's (shared with the phone). */
export { defaultRoomPrompt } from "@t3tools/client-runtime/bots";
