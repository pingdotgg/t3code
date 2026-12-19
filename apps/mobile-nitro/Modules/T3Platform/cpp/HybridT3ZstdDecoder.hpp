#pragma once

#include <T3Platform/HybridT3ZstdDecoderSpec.hpp>

#include <memory>

namespace t3 {
class ZstdFrameDecoder;
}

namespace margelo::nitro::app::t3platform {

class HybridT3ZstdDecoder : public HybridT3ZstdDecoderSpec {
public:
  HybridT3ZstdDecoder();
  ~HybridT3ZstdDecoder() override;

  std::string decode(const ArrayBuffer& frame) override;
  void dispose() override;

protected:
  size_t getExternalMemorySize() noexcept override;

private:
  // Only the JS thread calls in, and one socket's frames arrive in order. The decoder stays out
  // of this header so the generated bridge that includes it does not need zstd's.
  std::unique_ptr<t3::ZstdFrameDecoder> _decoder;
};

} // namespace margelo::nitro::app::t3platform
