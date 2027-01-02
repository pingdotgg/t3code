#pragma once

#include "HybridT3ZstdDecoderSpec.hpp"

#include <memory>

#include "ZstdFrameDecoder.hpp"

namespace margelo::nitro::t3zstd {

class HybridT3ZstdDecoder : public HybridT3ZstdDecoderSpec {
public:
  HybridT3ZstdDecoder() : HybridObject(TAG) {}

  std::string decode(const std::shared_ptr<ArrayBuffer>& frame) override {
    if (_decoder == nullptr) throw std::runtime_error("zstd socket decoder is disposed");
    return _decoder->decode(frame->data(), frame->size());
  }

  void dispose() override { _decoder.reset(); }

  size_t getExternalMemorySize() noexcept override {
    return _decoder == nullptr ? 0 : _decoder->memorySize();
  }

private:
  std::unique_ptr<t3::ZstdFrameDecoder> _decoder = std::make_unique<t3::ZstdFrameDecoder>();
};

} // namespace margelo::nitro::t3zstd
