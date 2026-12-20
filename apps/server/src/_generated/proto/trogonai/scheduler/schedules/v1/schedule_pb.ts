import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { Duration, Timestamp } from "@bufbuild/protobuf/wkt";
import {
  file_google_protobuf_duration,
  file_google_protobuf_timestamp,
} from "@bufbuild/protobuf/wkt";
import type { TimeZone } from "../../../../google/type/datetime_pb.ts";
import { file_google_type_datetime } from "../../../../google/type/datetime_pb.ts";
import type { Message } from "@bufbuild/protobuf";
export const file_trogonai_scheduler_schedules_v1_schedule: GenFile = fileDesc(
  "Ci50cm9nb25haS9zY2hlZHVsZXIvc2NoZWR1bGVzL3YxL3NjaGVkdWxlLnByb3RvEh90cm9nb25haS5zY2hlZHVsZXIuc2NoZWR1bGVzLnYxIosGCghTY2hlZHVsZRI6CgJhdBgBIAEoCzIsLnRyb2dvbmFpLnNjaGVkdWxlci5zY2hlZHVsZXMudjEuU2NoZWR1bGUuQXRIABJACgVldmVyeRgCIAEoCzIvLnRyb2dvbmFpLnNjaGVkdWxlci5zY2hlZHVsZXMudjEuU2NoZWR1bGUuRXZlcnlIABI+CgRjcm9uGAMgASgLMi4udHJvZ29uYWkuc2NoZWR1bGVyLnNjaGVkdWxlcy52MS5TY2hlZHVsZS5Dcm9uSAASQAoFcnJ1bGUYBCABKAsyLy50cm9nb25haS5zY2hlZHVsZXIuc2NoZWR1bGVzLnYxLlNjaGVkdWxlLlJSdWxlSAASMQoOY2F0Y2h1cF93aW5kb3cYBSABKAsyGS5nb29nbGUucHJvdG9idWYuRHVyYXRpb24aMwoCQXQSLQoCYXQYASABKAsyGi5nb29nbGUucHJvdG9idWYuVGltZXN0YW1wQgWqAQIIAxpnCgVFdmVyeRIvCgVldmVyeRgBIAEoCzIZLmdvb2dsZS5wcm90b2J1Zi5EdXJhdGlvbkIFqgECCAMSLQoJc3RhcnRzX2F0GAIgASgLMhouZ29vZ2xlLnByb3RvYnVmLlRpbWVzdGFtcBpLCgRDcm9uEhMKBGV4cHIYASABKAlCBaoBAggDEi4KCHRpbWV6b25lGAIgASgLMhUuZ29vZ2xlLnR5cGUuVGltZVpvbmVCBaoBAggDGtgBCgVSUnVsZRIyCgdkdHN0YXJ0GAEgASgLMhouZ29vZ2xlLnByb3RvYnVmLlRpbWVzdGFtcEIFqgECCAMSFAoFcnJ1bGUYAiABKAlCBaoBAggDEi4KCHRpbWV6b25lGAMgASgLMhUuZ29vZ2xlLnR5cGUuVGltZVpvbmVCBaoBAggDEikKBXJkYXRlGAQgAygLMhouZ29vZ2xlLnByb3RvYnVmLlRpbWVzdGFtcBIqCgZleGRhdGUYBSADKAsyGi5nb29nbGUucHJvdG9idWYuVGltZXN0YW1wQgYKBGtpbmRiCGVkaXRpb25zcOkH",
  [file_google_protobuf_duration, file_google_protobuf_timestamp, file_google_type_datetime],
);
export type Schedule = Message<"trogonai.scheduler.schedules.v1.Schedule"> & {
  kind:
    | {
        value: Schedule_At;
        case: "at";
      }
    | {
        value: Schedule_Every;
        case: "every";
      }
    | {
        value: Schedule_Cron;
        case: "cron";
      }
    | {
        value: Schedule_RRule;
        case: "rrule";
      }
    | { case: undefined; value?: undefined };
  catchupWindow?: Duration | undefined;
};
export const ScheduleSchema: GenMessage<Schedule> = messageDesc(
  file_trogonai_scheduler_schedules_v1_schedule,
  0,
);
export type Schedule_At = Message<"trogonai.scheduler.schedules.v1.Schedule.At"> & {
  at?: Timestamp | undefined;
};
export const Schedule_AtSchema: GenMessage<Schedule_At> = messageDesc(
  file_trogonai_scheduler_schedules_v1_schedule,
  0,
  0,
);
export type Schedule_Every = Message<"trogonai.scheduler.schedules.v1.Schedule.Every"> & {
  every?: Duration | undefined;
  startsAt?: Timestamp | undefined;
};
export const Schedule_EverySchema: GenMessage<Schedule_Every> = messageDesc(
  file_trogonai_scheduler_schedules_v1_schedule,
  0,
  1,
);
export type Schedule_Cron = Message<"trogonai.scheduler.schedules.v1.Schedule.Cron"> & {
  expr: string;
  timezone?: TimeZone | undefined;
};
export const Schedule_CronSchema: GenMessage<Schedule_Cron> = messageDesc(
  file_trogonai_scheduler_schedules_v1_schedule,
  0,
  2,
);
export type Schedule_RRule = Message<"trogonai.scheduler.schedules.v1.Schedule.RRule"> & {
  dtstart?: Timestamp | undefined;
  rrule: string;
  timezone?: TimeZone | undefined;
  rdate: Timestamp[];
  exdate: Timestamp[];
};
export const Schedule_RRuleSchema: GenMessage<Schedule_RRule> = messageDesc(
  file_trogonai_scheduler_schedules_v1_schedule,
  0,
  3,
);
