import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T3ZstdDecoder";

/**
 * Stream decoder for the zstd socket frames of @t3tools/shared/socketFrameCodec, one per
 * socket. The same C++ runs on both platforms as in apps/mobile (modules/t3-zstd).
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
