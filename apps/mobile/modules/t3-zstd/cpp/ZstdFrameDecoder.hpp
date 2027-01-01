#pragma once

#include <cstddef>
#include <cstdint>
#include <stdexcept>
#include <string>

#include "zstd.h"

namespace t3 {

/**
 * Decodes one socket's zstd frames (packages/shared/src/socketFrameCodec.ts). The server flushes
 * after every message, so each socket frame decodes to the whole text of one message.
 * apps/mobile-nitro's T3Platform module compiles this header too.
 */
class ZstdFrameDecoder final {
public:
  ZstdFrameDecoder() : _stream(ZSTD_createDStream()) {
    if (_stream == nullptr) throw std::runtime_error("zstd decoder could not be created");
  }
  ZstdFrameDecoder(const ZstdFrameDecoder&) = delete;
  ZstdFrameDecoder& operator=(const ZstdFrameDecoder&) = delete;
  ~ZstdFrameDecoder() { ZSTD_freeDStream(_stream); }

  size_t memorySize() const { return ZSTD_sizeof_DStream(_stream); }

  /** Throws on a corrupt stream, and on every call after that: a stream cannot skip a frame. */
  std::string decode(const uint8_t* frame, size_t size) {
    if (_failed) throw std::runtime_error("zstd socket stream already failed");
    _failed = true;
    std::string message;
    ZSTD_inBuffer input{frame, size, 0};
    ZSTD_outBuffer output{nullptr, 0, 0};
    // A full buffer can leave decoded bytes behind in the stream, even with the input used up.
    while (input.pos < input.size || output.pos == output.size) {
      if (message.size() >= kMaxMessageBytes) throw std::runtime_error("zstd socket frame is too large");
      message.resize(message.empty() ? kFirstChunkBytes : message.size() * 2);
      output.dst = message.data();
      output.size = message.size();
      const size_t result = ZSTD_decompressStream(_stream, &output, &input);
      if (ZSTD_isError(result)) {
        throw std::runtime_error(std::string("zstd socket frame is corrupt: ") + ZSTD_getErrorName(result));
      }
    }
    message.resize(output.pos);
    _failed = false;
    return message;
  }

private:
  // A frame part (SOCKET_FRAME_PART_BYTES) fits in the first chunk.
  static constexpr size_t kFirstChunkBytes = 64 * 1024;
  static constexpr size_t kMaxMessageBytes = 64 * 1024 * 1024;

  ZSTD_DStream* _stream;
  bool _failed = false;
};

} // namespace t3
