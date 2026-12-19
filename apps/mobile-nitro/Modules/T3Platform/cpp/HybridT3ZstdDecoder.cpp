#include "HybridT3ZstdDecoder.hpp"

#include <stdexcept>

#include "T3ZstdFrameDecoder.hpp"

namespace margelo::nitro::app::t3platform {

HybridT3ZstdDecoder::HybridT3ZstdDecoder() : _decoder(std::make_unique<t3::ZstdFrameDecoder>()) {}

HybridT3ZstdDecoder::~HybridT3ZstdDecoder() = default;

std::string HybridT3ZstdDecoder::decode(const ArrayBuffer& frame) {
  if (_decoder == nullptr) throw std::runtime_error("zstd socket decoder is disposed");
  return _decoder->decode(frame.data(), frame.size());
}

void HybridT3ZstdDecoder::dispose() {
  _decoder.reset();
}

size_t HybridT3ZstdDecoder::getExternalMemorySize() noexcept {
  return _decoder == nullptr ? 0 : _decoder->memorySize();
}

} // namespace margelo::nitro::app::t3platform
