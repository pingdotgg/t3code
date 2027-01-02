// The zstd stream decoder behind ../zstdDecoder.ts. Build: apps/web/scripts/build-zstd-wasm.sh
#include <emscripten.h>
#include <stdint.h>

#include "zstd.h"

static uint32_t consumed;

EMSCRIPTEN_KEEPALIVE ZSTD_DStream *stream_create(void) { return ZSTD_createDStream(); }

EMSCRIPTEN_KEEPALIVE void stream_free(ZSTD_DStream *stream) { ZSTD_freeDStream(stream); }

/** Input bytes the last stream_decode call used. */
EMSCRIPTEN_KEEPALIVE uint32_t stream_consumed(void) { return consumed; }

/** Returns the bytes written to `target`, or -1 when the stream is corrupt. */
EMSCRIPTEN_KEEPALIVE int32_t stream_decode(ZSTD_DStream *stream, const uint8_t *source,
                                           uint32_t size, uint8_t *target, uint32_t capacity) {
  ZSTD_inBuffer input = {source, size, 0};
  ZSTD_outBuffer output = {target, capacity, 0};
  while (input.pos < input.size && output.pos < output.size) {
    if (ZSTD_isError(ZSTD_decompressStream(stream, &output, &input))) return -1;
  }
  // Bytes the decoder still holds once the input is used up.
  if (input.pos == input.size && output.pos < output.size &&
      ZSTD_isError(ZSTD_decompressStream(stream, &output, &input))) {
    return -1;
  }
  consumed = (uint32_t)input.pos;
  return (int32_t)output.pos;
}
