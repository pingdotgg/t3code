import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { Message } from "@bufbuild/protobuf";
export const file_trogonai_scheduler_schedules_v1_resume_schedule: GenFile = fileDesc(
  "CjV0cm9nb25haS9zY2hlZHVsZXIvc2NoZWR1bGVzL3YxL3Jlc3VtZV9zY2hlZHVsZS5wcm90bxIfdHJvZ29uYWkuc2NoZWR1bGVyLnNjaGVkdWxlcy52MSIsCg5SZXN1bWVTY2hlZHVsZRIaCgtzY2hlZHVsZV9pZBgBIAEoCUIFqgECCANiCGVkaXRpb25zcOkH",
);
export type ResumeSchedule = Message<"trogonai.scheduler.schedules.v1.ResumeSchedule"> & {
  scheduleId: string;
};
export const ResumeScheduleSchema: GenMessage<ResumeSchedule> = messageDesc(
  file_trogonai_scheduler_schedules_v1_resume_schedule,
  0,
);
