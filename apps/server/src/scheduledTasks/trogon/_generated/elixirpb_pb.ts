import type { GenExtension, GenFile, GenMessage } from "@bufbuild/protobuf/codegenv2";
import { extDesc, fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
import type { FileOptions as FileOptions$1 } from "@bufbuild/protobuf/wkt";
import { file_google_protobuf_descriptor } from "@bufbuild/protobuf/wkt";
import type { Message } from "@bufbuild/protobuf";
export const file_elixirpb: GenFile = fileDesc(
  "Cg5lbGl4aXJwYi5wcm90bxIIZWxpeGlycGIiJAoLRmlsZU9wdGlvbnMSFQoNbW9kdWxlX3ByZWZpeBgBIAEoCTpICgRmaWxlEhwuZ29vZ2xlLnByb3RvYnVmLkZpbGVPcHRpb25zGJcIIAEoCzIVLmVsaXhpcnBiLkZpbGVPcHRpb25zUgRmaWxl",
  [file_google_protobuf_descriptor],
);
export type FileOptions = Message<"elixirpb.FileOptions"> & {
  modulePrefix: string;
};
export const FileOptionsSchema: GenMessage<FileOptions> = messageDesc(file_elixirpb, 0);
export const file: GenExtension<FileOptions$1, FileOptions> = extDesc(file_elixirpb, 0);
