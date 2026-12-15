import type { GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import { file_elixirpb } from "../../../elixirpb_pb.ts";
import type { Message } from "@bufbuild/protobuf";
export const file_trogon_content_v1alpha1_content: GenFile = fileDesc(
  "CiV0cm9nb24vY29udGVudC92MWFscGhhMS9jb250ZW50LnByb3RvEhd0cm9nb24uY29udGVudC52MWFscGhhMSItCgdDb250ZW50EhQKDGNvbnRlbnRfdHlwZRgBIAEoCRIMCgRkYXRhGAIgASgMQiG6QR4KHFRyb2dvblByb3RvLkNvbnRlbnQuVjFBbHBoYTFiBnByb3RvMw",
  [file_elixirpb],
);
export type Content = Message<"trogon.content.v1alpha1.Content"> & {
  contentType: string;
  data: Uint8Array;
};
export const ContentSchema: GenMessage<Content> = messageDesc(
  file_trogon_content_v1alpha1_content,
  0,
);
