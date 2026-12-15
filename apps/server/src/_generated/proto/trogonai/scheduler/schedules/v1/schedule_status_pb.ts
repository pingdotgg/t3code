import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { Message } from "@bufbuild/protobuf";
export const file_trogonai_scheduler_schedules_v1_schedule_status: GenFile = fileDesc(
  "CjV0cm9nb25haS9zY2hlZHVsZXIvc2NoZWR1bGVzL3YxL3NjaGVkdWxlX3N0YXR1cy5wcm90bxIfdHJvZ29uYWkuc2NoZWR1bGVyLnNjaGVkdWxlcy52MSLJAQoOU2NoZWR1bGVTdGF0dXMSTgoJc2NoZWR1bGVkGAEgASgLMjkudHJvZ29uYWkuc2NoZWR1bGVyLnNjaGVkdWxlcy52MS5TY2hlZHVsZVN0YXR1cy5TY2hlZHVsZWRIABJICgZwYXVzZWQYAiABKAsyNi50cm9nb25haS5zY2hlZHVsZXIuc2NoZWR1bGVzLnYxLlNjaGVkdWxlU3RhdHVzLlBhdXNlZEgAGgsKCVNjaGVkdWxlZBoICgZQYXVzZWRCBgoEa2luZGIIZWRpdGlvbnNw6Qc",
);
export type ScheduleStatus = Message<"trogonai.scheduler.schedules.v1.ScheduleStatus"> & {
  kind:
    | {
        value: ScheduleStatus_Scheduled;
        case: "scheduled";
      }
    | {
        value: ScheduleStatus_Paused;
        case: "paused";
      }
    | { case: undefined; value?: undefined };
};
export const ScheduleStatusSchema: GenMessage<ScheduleStatus> = messageDesc(
  file_trogonai_scheduler_schedules_v1_schedule_status,
  0,
);
export type ScheduleStatus_Scheduled =
  Message<"trogonai.scheduler.schedules.v1.ScheduleStatus.Scheduled"> & {};
export const ScheduleStatus_ScheduledSchema: GenMessage<ScheduleStatus_Scheduled> = messageDesc(
  file_trogonai_scheduler_schedules_v1_schedule_status,
  0,
  0,
);
export type ScheduleStatus_Paused =
  Message<"trogonai.scheduler.schedules.v1.ScheduleStatus.Paused"> & {};
export const ScheduleStatus_PausedSchema: GenMessage<ScheduleStatus_Paused> = messageDesc(
  file_trogonai_scheduler_schedules_v1_schedule_status,
  0,
  1,
);
