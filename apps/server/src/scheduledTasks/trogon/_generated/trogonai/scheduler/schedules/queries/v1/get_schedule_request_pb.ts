import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { Message } from "@bufbuild/protobuf";
export const file_trogonai_scheduler_schedules_queries_v1_get_schedule_request: GenFile = fileDesc(
  "CkJ0cm9nb25haS9zY2hlZHVsZXIvc2NoZWR1bGVzL3F1ZXJpZXMvdjEvZ2V0X3NjaGVkdWxlX3JlcXVlc3QucHJvdG8SJ3Ryb2dvbmFpLnNjaGVkdWxlci5zY2hlZHVsZXMucXVlcmllcy52MSIwChJHZXRTY2hlZHVsZVJlcXVlc3QSGgoLc2NoZWR1bGVfaWQYASABKAlCBaoBAggDYghlZGl0aW9uc3DpBw",
);
export type GetScheduleRequest =
  Message<"trogonai.scheduler.schedules.queries.v1.GetScheduleRequest"> & {
    scheduleId: string;
  };
export const GetScheduleRequestSchema: GenMessage<GetScheduleRequest> = messageDesc(
  file_trogonai_scheduler_schedules_queries_v1_get_schedule_request,
  0,
);
