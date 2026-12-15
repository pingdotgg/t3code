import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { Timestamp } from "@bufbuild/protobuf/wkt";
import { file_google_protobuf_timestamp } from "@bufbuild/protobuf/wkt";
import type { Message } from "@bufbuild/protobuf";
export const file_trogonai_scheduler_schedules_queries_v1_schedule_summary: GenFile = fileDesc(
  "Cj50cm9nb25haS9zY2hlZHVsZXIvc2NoZWR1bGVzL3F1ZXJpZXMvdjEvc2NoZWR1bGVfc3VtbWFyeS5wcm90bxIndHJvZ29uYWkuc2NoZWR1bGVyLnNjaGVkdWxlcy5xdWVyaWVzLnYxIs8BCg9TY2hlZHVsZVN1bW1hcnkSGgoLc2NoZWR1bGVfaWQYASABKAlCBaoBAggDEhYKB2VuYWJsZWQYAiABKAhCBaoBAggDEhgKCWNvbXBsZXRlZBgDIAEoCEIFqgECCAMSNgoSbmV4dF9vY2N1cnJlbmNlX2F0GAQgASgLMhouZ29vZ2xlLnByb3RvYnVmLlRpbWVzdGFtcBI2ChJsYXN0X29jY3VycmVuY2VfYXQYBSABKAsyGi5nb29nbGUucHJvdG9idWYuVGltZXN0YW1wYghlZGl0aW9uc3DpBw",
  [file_google_protobuf_timestamp],
);
export type ScheduleSummary = Message<"trogonai.scheduler.schedules.queries.v1.ScheduleSummary"> & {
  scheduleId: string;
  enabled: boolean;
  completed: boolean;
  nextOccurrenceAt?: Timestamp | undefined;
  lastOccurrenceAt?: Timestamp | undefined;
};
export const ScheduleSummarySchema: GenMessage<ScheduleSummary> = messageDesc(
  file_trogonai_scheduler_schedules_queries_v1_schedule_summary,
  0,
);
