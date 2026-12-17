import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { Any } from "@bufbuild/protobuf/wkt";
import { file_google_protobuf_any } from "@bufbuild/protobuf/wkt";
import type { Message } from "@bufbuild/protobuf";
export const file_trogonai_decider_v1_decide_request: GenFile = fileDesc(
  "Cih0cm9nb25haS9kZWNpZGVyL3YxL2RlY2lkZV9yZXF1ZXN0LnByb3RvEhN0cm9nb25haS5kZWNpZGVyLnYxImwKDURlY2lkZVJlcXVlc3QSLAoHY29tbWFuZBgBIAEoCzIULmdvb2dsZS5wcm90b2J1Zi5BbnlCBaoBAggDEhIKCmNvbW1hbmRfaWQYAiABKAkSGQoRZXhwZWN0ZWRfcmV2aXNpb24YAyABKARiCGVkaXRpb25zcOkH",
  [file_google_protobuf_any],
);
export type DecideRequest = Message<"trogonai.decider.v1.DecideRequest"> & {
  command?: Any | undefined;
  commandId: string;
  expectedRevision: bigint;
};
export const DecideRequestSchema: GenMessage<DecideRequest> = messageDesc(
  file_trogonai_decider_v1_decide_request,
  0,
);
