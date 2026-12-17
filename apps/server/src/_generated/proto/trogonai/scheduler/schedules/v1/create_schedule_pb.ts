import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { Delivery } from "./delivery_pb.ts";
import { file_trogonai_scheduler_schedules_v1_delivery } from "./delivery_pb.ts";
import type { Message as Message$1 } from "./message_pb.ts";
import { file_trogonai_scheduler_schedules_v1_message } from "./message_pb.ts";
import type { Schedule } from "./schedule_pb.ts";
import { file_trogonai_scheduler_schedules_v1_schedule } from "./schedule_pb.ts";
import type { ScheduleStatus } from "./schedule_status_pb.ts";
import { file_trogonai_scheduler_schedules_v1_schedule_status } from "./schedule_status_pb.ts";
import type { Message } from "@bufbuild/protobuf";
export const file_trogonai_scheduler_schedules_v1_create_schedule: GenFile = fileDesc(
  "CjV0cm9nb25haS9zY2hlZHVsZXIvc2NoZWR1bGVzL3YxL2NyZWF0ZV9zY2hlZHVsZS5wcm90bxIfdHJvZ29uYWkuc2NoZWR1bGVyLnNjaGVkdWxlcy52MSK+AgoOQ3JlYXRlU2NoZWR1bGUSGgoLc2NoZWR1bGVfaWQYASABKAlCBaoBAggDEkYKBnN0YXR1cxgCIAEoCzIvLnRyb2dvbmFpLnNjaGVkdWxlci5zY2hlZHVsZXMudjEuU2NoZWR1bGVTdGF0dXNCBaoBAggDEkIKCHNjaGVkdWxlGAMgASgLMikudHJvZ29uYWkuc2NoZWR1bGVyLnNjaGVkdWxlcy52MS5TY2hlZHVsZUIFqgECCAMSQgoIZGVsaXZlcnkYBCABKAsyKS50cm9nb25haS5zY2hlZHVsZXIuc2NoZWR1bGVzLnYxLkRlbGl2ZXJ5QgWqAQIIAxJACgdtZXNzYWdlGAUgASgLMigudHJvZ29uYWkuc2NoZWR1bGVyLnNjaGVkdWxlcy52MS5NZXNzYWdlQgWqAQIIA2IIZWRpdGlvbnNw6Qc",
  [
    file_trogonai_scheduler_schedules_v1_delivery,
    file_trogonai_scheduler_schedules_v1_message,
    file_trogonai_scheduler_schedules_v1_schedule,
    file_trogonai_scheduler_schedules_v1_schedule_status,
  ],
);
export type CreateSchedule = Message<"trogonai.scheduler.schedules.v1.CreateSchedule"> & {
  scheduleId: string;
  status?: ScheduleStatus | undefined;
  schedule?: Schedule | undefined;
  delivery?: Delivery | undefined;
  message?: Message$1 | undefined;
};
export const CreateScheduleSchema: GenMessage<CreateSchedule> = messageDesc(
  file_trogonai_scheduler_schedules_v1_create_schedule,
  0,
);
