import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T3Highlights";

/** apps/mobile's @pierre/highlights lexer (modules/t3-highlights), compiled to C with wasm2c. */
@iOS({
  language: "c++",
  implementation: { include: '"HybridT3Highlights.hpp"', className: "HybridT3Highlights" },
})
@Android({
  language: "c++",
  implementation: { include: '"HybridT3Highlights.hpp"', className: "HybridT3Highlights" },
})
export declare class T3Highlights extends HybridObject {
  public constructor();

  /**
   * Lexes `source` with @pierre/highlights language `language`. Returns
   * `(endUtf16, tokenId)` uint32 pairs, where token ID 0xffffffff ends a line,
   * or undefined when the lexer could not run.
   */
  tokenize(source: string, language: number): ArrayBuffer | undefined;
}
