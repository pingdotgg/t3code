import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { DecidedEvent } from "./decided_event_pb.ts";
import { file_trogonai_decider_v1_decided_event } from "./decided_event_pb.ts";
import type { Message } from "@bufbuild/protobuf";
export const file_trogonai_decider_v1_decide_response: GenFile = fileDesc(
  "Cil0cm9nb25haS9kZWNpZGVyL3YxL2RlY2lkZV9yZXNwb25zZS5wcm90bxITdHJvZ29uYWkuZGVjaWRlci52MSJjCg5EZWNpZGVSZXNwb25zZRIeCg9zdHJlYW1fcG9zaXRpb24YASABKARCBaoBAggDEjEKBmV2ZW50cxgCIAMoCzIhLnRyb2dvbmFpLmRlY2lkZXIudjEuRGVjaWRlZEV2ZW50YghlZGl0aW9uc3DpBw",
  [file_trogonai_decider_v1_decided_event],
);
export type DecideResponse = Message<"trogonai.decider.v1.DecideResponse"> & {
  streamPosition: bigint;
  events: DecidedEvent[];
};
export const DecideResponseSchema: GenMessage<DecideResponse> = messageDesc(
  file_trogonai_decider_v1_decide_response,
  0,
);
