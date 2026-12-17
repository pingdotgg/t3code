import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { ScheduleSummary } from "./schedule_summary_pb.ts";
import { file_trogonai_scheduler_schedules_queries_v1_schedule_summary } from "./schedule_summary_pb.ts";
import type { Message } from "@bufbuild/protobuf";
export const file_trogonai_scheduler_schedules_queries_v1_get_schedule_response: GenFile = fileDesc(
  "CkN0cm9nb25haS9zY2hlZHVsZXIvc2NoZWR1bGVzL3F1ZXJpZXMvdjEvZ2V0X3NjaGVkdWxlX3Jlc3BvbnNlLnByb3RvEid0cm9nb25haS5zY2hlZHVsZXIuc2NoZWR1bGVzLnF1ZXJpZXMudjEiaAoTR2V0U2NoZWR1bGVSZXNwb25zZRJRCghzY2hlZHVsZRgBIAEoCzI4LnRyb2dvbmFpLnNjaGVkdWxlci5zY2hlZHVsZXMucXVlcmllcy52MS5TY2hlZHVsZVN1bW1hcnlCBaoBAggDYghlZGl0aW9uc3DpBw",
  [file_trogonai_scheduler_schedules_queries_v1_schedule_summary],
);
export type GetScheduleResponse =
  Message<"trogonai.scheduler.schedules.queries.v1.GetScheduleResponse"> & {
    schedule?: ScheduleSummary | undefined;
  };
export const GetScheduleResponseSchema: GenMessage<GetScheduleResponse> = messageDesc(
  file_trogonai_scheduler_schedules_queries_v1_get_schedule_response,
  0,
);
