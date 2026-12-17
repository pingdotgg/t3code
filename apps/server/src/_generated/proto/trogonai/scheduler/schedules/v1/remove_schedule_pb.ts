import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { Message } from "@bufbuild/protobuf";
export const file_trogonai_scheduler_schedules_v1_remove_schedule: GenFile = fileDesc(
  "CjV0cm9nb25haS9zY2hlZHVsZXIvc2NoZWR1bGVzL3YxL3JlbW92ZV9zY2hlZHVsZS5wcm90bxIfdHJvZ29uYWkuc2NoZWR1bGVyLnNjaGVkdWxlcy52MSIsCg5SZW1vdmVTY2hlZHVsZRIaCgtzY2hlZHVsZV9pZBgBIAEoCUIFqgECCANiCGVkaXRpb25zcOkH",
);
export type RemoveSchedule = Message<"trogonai.scheduler.schedules.v1.RemoveSchedule"> & {
  scheduleId: string;
};
export const RemoveScheduleSchema: GenMessage<RemoveSchedule> = messageDesc(
  file_trogonai_scheduler_schedules_v1_remove_schedule,
  0,
);
