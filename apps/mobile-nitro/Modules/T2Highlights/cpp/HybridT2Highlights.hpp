#pragma once

#include <T2Highlights/HybridT2HighlightsSpec.hpp>

namespace margelo::nitro::app::t2highlights {

class HybridT2Highlights : public HybridT2HighlightsSpec {
public:
  HybridT2Highlights() = default;

  std::optional<ArrayBuffer> tokenize(const std::string& source, double language) override;
};

} // namespace margelo::nitro::app::t2highlights
