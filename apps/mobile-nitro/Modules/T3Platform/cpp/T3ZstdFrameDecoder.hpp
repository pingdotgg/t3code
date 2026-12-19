#pragma once

#include <cstddef>
#include <cstdint>
#include <stdexcept>
#include <string>

#include "zstd.h"

namespace t3 {

/**
 * One socket's `zstd` frame codec stream (packages/shared/src/socketFrameCodec.ts): a single zstd
 * frame the server flushes after every message. Each socket frame therefore holds exactly one
 * message: its UTF-8 length as 4 little-endian bytes, then its bytes.
 */
class ZstdFrameDecoder final {
public:
  // SOCKET_ZSTD_WINDOW_LOG_MAX and SOCKET_FRAME_MAX_MESSAGE_BYTES.
  static constexpr int kWindowLogMax = 23;
  static constexpr size_t kMaxMessageBytes = 64 * 1024 * 1024;

  ZstdFrameDecoder() : _stream(ZSTD_createDStream()) {
    if (_stream == nullptr ||
        ZSTD_isError(ZSTD_DCtx_setParameter(_stream, ZSTD_d_windowLogMax, kWindowLogMax))) {
      ZSTD_freeDStream(_stream);
      throw std::runtime_error("zstd decoder could not be created");
    }
  }
  ZstdFrameDecoder(const ZstdFrameDecoder&) = delete;
  ZstdFrameDecoder& operator=(const ZstdFrameDecoder&) = delete;
  ~ZstdFrameDecoder() {
    ZSTD_freeDStream(_stream);
  }

  size_t memorySize() const {
    return ZSTD_sizeof_DStream(_stream);
  }

  /** Throws on a corrupt stream, and on every call after that: a stream cannot skip a frame. */
  std::string decode(const uint8_t* frame, size_t size) {
    if (_failed) throw std::runtime_error("zstd socket stream already failed");
    _failed = true;
    ZSTD_inBuffer input{frame, size, 0};
    uint8_t header[4];
    read(input, header, sizeof(header));
    const size_t length = static_cast<size_t>(header[0]) | static_cast<size_t>(header[1]) << 8 |
                          static_cast<size_t>(header[2]) << 16 | static_cast<size_t>(header[3]) << 24;
    if (length > kMaxMessageBytes) throw std::runtime_error("zstd socket frame is too large");
    std::string message(length, '\0');
    read(input, message.data(), length);
    // A flush can leave an empty block behind the message, but nothing that decodes to a byte.
    uint8_t extra;
    do {
      if (step(input, &extra, 1, /* allowIdle */ true) > 0) {
        throw std::runtime_error("zstd socket frame holds more than one message");
      }
    } while (input.pos < input.size);
    _failed = false;
    return message;
  }

private:
  /** Decodes into `target`, returning the bytes written. Throws unless it made progress. */
  size_t step(ZSTD_inBuffer& input, void* target, size_t capacity, bool allowIdle = false) {
    ZSTD_outBuffer output{target, capacity, 0};
    const size_t consumed = input.pos;
    const size_t result = ZSTD_decompressStream(_stream, &output, &input);
    if (ZSTD_isError(result)) {
      throw std::runtime_error(std::string("zstd socket frame is corrupt: ") + ZSTD_getErrorName(result));
    }
    if (output.pos == 0 && input.pos == consumed && !(allowIdle && input.pos == input.size)) {
      throw std::runtime_error("zstd socket frame ends inside a message");
    }
    return output.pos;
  }

  void read(ZSTD_inBuffer& input, void* target, size_t length) {
    auto* bytes = static_cast<uint8_t*>(target);
    size_t offset = 0;
    while (offset < length) offset += step(input, bytes + offset, length - offset);
  }

  ZSTD_DStream* _stream;
  bool _failed = false;
};

} // namespace t3
