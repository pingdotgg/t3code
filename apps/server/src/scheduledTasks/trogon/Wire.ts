import {
  create,
  fromBinary,
  isFieldSet,
  toBinary,
  type MessageInitShape,
} from "@bufbuild/protobuf";
import {
  anyPack,
  durationFromMs,
  timestampFromMs,
  type Any,
  type Timestamp,
} from "@bufbuild/protobuf/wkt";
import { headers, Match, type NatsConnection } from "@nats-io/transport-node";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { CATCHUP_WINDOW_MS } from "../Schedule.ts";
import { StatusSchema } from "../../_generated/proto/google/rpc/status_pb.ts";
import { DecideRequestSchema } from "../../_generated/proto/trogonai/decider/v1/decide_request_pb.ts";
import { DecideResponseSchema } from "../../_generated/proto/trogonai/decider/v1/decide_response_pb.ts";
import { GetScheduleRequestSchema } from "../../_generated/proto/trogonai/scheduler/schedules/queries/v1/get_schedule_request_pb.ts";
import { GetScheduleResponseSchema } from "../../_generated/proto/trogonai/scheduler/schedules/queries/v1/get_schedule_response_pb.ts";
import { ScheduleSummarySchema } from "../../_generated/proto/trogonai/scheduler/schedules/queries/v1/schedule_summary_pb.ts";
import { CreateScheduleSchema } from "../../_generated/proto/trogonai/scheduler/schedules/v1/create_schedule_pb.ts";
import { PauseScheduleSchema } from "../../_generated/proto/trogonai/scheduler/schedules/v1/pause_schedule_pb.ts";
import { RemoveScheduleSchema } from "../../_generated/proto/trogonai/scheduler/schedules/v1/remove_schedule_pb.ts";
import { ResumeScheduleSchema } from "../../_generated/proto/trogonai/scheduler/schedules/v1/resume_schedule_pb.ts";
import type { ScheduleSchema } from "../../_generated/proto/trogonai/scheduler/schedules/v1/schedule_pb.ts";
import * as Occurrence from "./Occurrence.ts";

export type Timing =
  | { readonly type: "at"; readonly at: string }
  | { readonly type: "every"; readonly everyMs: number; readonly startsAt?: string }
  | { readonly type: "cron"; readonly expr: string; readonly timezone: string };

type Command = { readonly commandId: string; readonly scheduleId: string };
type Summary = {
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly completed: boolean;
  readonly paused: boolean;
};

export class InvalidCommand extends Schema.TaggedError<InvalidCommand>()("InvalidCommand", {}) {}

export interface Wire {
  create(input: Command & { readonly timing: Timing; readonly subject: string }): Promise<void>;
  pause(input: Command): Promise<void>;
  resume(input: Command): Promise<void>;
  remove(input: Command): Promise<void>;
  get(scheduleId: string): Promise<Summary | null>;
}

function kind(timing: Timing): NonNullable<MessageInitShape<typeof ScheduleSchema>["kind"]> {
  switch (timing.type) {
    case "at":
      return { case: "at", value: { at: timestampFromMs(Date.parse(timing.at)) } };
    case "every":
      return {
        case: "every",
        value: {
          every: durationFromMs(timing.everyMs),
          ...(timing.startsAt === undefined
            ? {}
            : { startsAt: timestampFromMs(Date.parse(timing.startsAt)) }),
        },
      };
    case "cron":
      return { case: "cron", value: { expr: timing.expr, timezone: { id: timing.timezone } } };
  }
}

function instant(timestamp?: Timestamp) {
  // Delivery headers are truncated to milliseconds by Date.parse. timestampMs rounds.
  return timestamp
    ? DateTime.formatIso(
        DateTime.makeUnsafe(
          Number(timestamp.seconds) * 1000 + Math.floor(timestamp.nanos / 1_000_000),
        ),
      )
    : null;
}

const decodeScheduleId = Schema.decodeUnknownOption(Occurrence.ScheduleId);

const contentType = "application/protobuf";
const query = "ScheduleQueryService.GetSchedule";
const decision = "DeciderService.Decide";

export function makeWire(nc: Pick<NatsConnection, "request">, owner: string): Wire {
  const rpc = async (method: typeof query | typeof decision, data: Uint8Array) => {
    const h = headers();
    h.set("Content-Type", contentType);
    const reply = await nc.request(`t3code.scheduler.v1.service.${owner}.${method}`, data, {
      headers: h,
      timeout: 3_000,
    });
    if (reply.headers?.get("Content-Type", Match.IgnoreCase) !== contentType)
      throw new Error("Invalid scheduler response type.");
    const codes = reply.headers.values("Nats-Service-Error-Code", Match.IgnoreCase);
    if (codes.length === 0) return reply.data;
    const { code } = fromBinary(StatusSchema, reply.data);
    if (codes.length !== 1 || String(code) !== codes[0])
      throw new Error("Invalid scheduler error status.");
    if (method === query && code === 5) return null;
    if (method === decision && code === 3) throw new InvalidCommand();
    throw new Error(`Scheduler request failed with status ${code}.`);
  };

  const decide = async (commandId: string, command: Any) => {
    const request = create(DecideRequestSchema, { commandId, command });
    const data = await rpc(decision, toBinary(DecideRequestSchema, request));
    if (!data) throw new Error("Missing scheduler decision.");
    const accepted = fromBinary(DecideResponseSchema, data);
    if (!(accepted.streamPosition > 0n) || !accepted.events[0]?.event)
      throw new Error("Invalid scheduler decision.");
  };

  return {
    create({ scheduleId, commandId, timing, subject }) {
      const command = create(CreateScheduleSchema, {
        scheduleId,
        status: { kind: { case: "scheduled", value: {} } },
        schedule: { kind: kind(timing), catchupWindow: durationFromMs(CATCHUP_WINDOW_MS) },
        delivery: { kind: { case: "natsMessage", value: { subject } } },
        message: {
          content: {
            contentType: "application/json",
            data: new TextEncoder().encode(JSON.stringify({ scheduleId })),
          },
        },
      });
      return decide(commandId, anyPack(CreateScheduleSchema, command));
    },
    pause({ scheduleId, commandId }) {
      return decide(
        commandId,
        anyPack(PauseScheduleSchema, create(PauseScheduleSchema, { scheduleId })),
      );
    },
    resume({ scheduleId, commandId }) {
      return decide(
        commandId,
        anyPack(ResumeScheduleSchema, create(ResumeScheduleSchema, { scheduleId })),
      );
    },
    remove({ scheduleId, commandId }) {
      return decide(
        commandId,
        anyPack(RemoveScheduleSchema, create(RemoveScheduleSchema, { scheduleId })),
      );
    },
    async get(scheduleId) {
      const request = create(GetScheduleRequestSchema, { scheduleId });
      const data = await rpc(query, toBinary(GetScheduleRequestSchema, request));
      if (data === null) return null;
      const { schedule } = fromBinary(GetScheduleResponseSchema, data);
      if (
        !schedule ||
        Option.getOrUndefined(decodeScheduleId(schedule.scheduleId)) !== scheduleId ||
        !isFieldSet(schedule, ScheduleSummarySchema.field.enabled) ||
        !isFieldSet(schedule, ScheduleSummarySchema.field.completed)
      )
        throw new Error("Invalid scheduler summary.");
      return {
        completed: schedule.completed,
        paused: !schedule.enabled,
        nextRunAt: instant(schedule.nextOccurrenceAt),
        lastRunAt: instant(schedule.lastOccurrenceAt),
      };
    },
  };
}
