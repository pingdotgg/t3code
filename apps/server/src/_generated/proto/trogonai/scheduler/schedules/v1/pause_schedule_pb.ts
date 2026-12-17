import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { Message } from "@bufbuild/protobuf";
export const file_trogonai_scheduler_schedules_v1_pause_schedule: GenFile = fileDesc(
  "CjR0cm9nb25haS9zY2hlZHVsZXIvc2NoZWR1bGVzL3YxL3BhdXNlX3NjaGVkdWxlLnByb3RvEh90cm9nb25haS5zY2hlZHVsZXIuc2NoZWR1bGVzLnYxIisKDVBhdXNlU2NoZWR1bGUSGgoLc2NoZWR1bGVfaWQYASABKAlCBaoBAggDYghlZGl0aW9uc3DpBw",
);
export type PauseSchedule = Message<"trogonai.scheduler.schedules.v1.PauseSchedule"> & {
  scheduleId: string;
};
export const PauseScheduleSchema: GenMessage<PauseSchedule> = messageDesc(
  file_trogonai_scheduler_schedules_v1_pause_schedule,
  0,
);
