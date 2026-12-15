import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { Content } from "../../../../trogon/content/v1alpha1/content_pb.ts";
import { file_trogon_content_v1alpha1_content } from "../../../../trogon/content/v1alpha1/content_pb.ts";
import type { Message as Message$1 } from "@bufbuild/protobuf";
export const file_trogonai_scheduler_schedules_v1_message: GenFile = fileDesc(
  "Ci10cm9nb25haS9zY2hlZHVsZXIvc2NoZWR1bGVzL3YxL21lc3NhZ2UucHJvdG8SH3Ryb2dvbmFpLnNjaGVkdWxlci5zY2hlZHVsZXMudjEifQoHTWVzc2FnZRI4Cgdjb250ZW50GAEgASgLMiAudHJvZ29uLmNvbnRlbnQudjFhbHBoYTEuQ29udGVudEIFqgECCAMSOAoHaGVhZGVycxgCIAMoCzInLnRyb2dvbmFpLnNjaGVkdWxlci5zY2hlZHVsZXMudjEuSGVhZGVyIjMKBkhlYWRlchITCgRuYW1lGAEgASgJQgWqAQIIAxIUCgV2YWx1ZRgCIAEoCUIFqgECCANiCGVkaXRpb25zcOkH",
  [file_trogon_content_v1alpha1_content],
);
export type Message = Message$1<"trogonai.scheduler.schedules.v1.Message"> & {
  content?: Content | undefined;
  headers: Header[];
};
export const MessageSchema: GenMessage<Message> = messageDesc(
  file_trogonai_scheduler_schedules_v1_message,
  0,
);
export type Header = Message$1<"trogonai.scheduler.schedules.v1.Header"> & {
  name: string;
  value: string;
};
export const HeaderSchema: GenMessage<Header> = messageDesc(
  file_trogonai_scheduler_schedules_v1_message,
  1,
);
