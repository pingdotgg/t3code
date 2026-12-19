import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T3ZstdDecoder";

/**
 * Stream decoder for the `zstd` socket frame codec (@t3tools/shared/socketFrameCodec), one per
 * socket. The same C++ runs on both platforms over the vendored zstd decoder.
 */
@iOS({
  language: "c++",
  implementation: { include: '"HybridT3ZstdDecoder.hpp"', className: "HybridT3ZstdDecoder" },
})
@Android({
  language: "c++",
  implementation: { include: '"HybridT3ZstdDecoder.hpp"', className: "HybridT3ZstdDecoder" },
})
export declare class T3ZstdDecoder extends HybridObject {
  public constructor();

  /** The text of the one message `frame` holds. Throws once the stream is corrupt, and from then on. */
  decode(frame: ArrayBuffer): string;
}
