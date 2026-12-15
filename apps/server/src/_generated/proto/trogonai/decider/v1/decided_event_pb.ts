import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { Any } from "@bufbuild/protobuf/wkt";
import { file_google_protobuf_any } from "@bufbuild/protobuf/wkt";
import type { Message } from "@bufbuild/protobuf";
export const file_trogonai_decider_v1_decided_event: GenFile = fileDesc(
  "Cid0cm9nb25haS9kZWNpZGVyL3YxL2RlY2lkZWRfZXZlbnQucHJvdG8SE3Ryb2dvbmFpLmRlY2lkZXIudjEiTQoMRGVjaWRlZEV2ZW50EhEKAmlkGAEgASgJQgWqAQIIAxIqCgVldmVudBgCIAEoCzIULmdvb2dsZS5wcm90b2J1Zi5BbnlCBaoBAggDYghlZGl0aW9uc3DpBw",
  [file_google_protobuf_any],
);
export type DecidedEvent = Message<"trogonai.decider.v1.DecidedEvent"> & {
  id: string;
  event?: Any | undefined;
};
export const DecidedEventSchema: GenMessage<DecidedEvent> = messageDesc(
  file_trogonai_decider_v1_decided_event,
  0,
);
