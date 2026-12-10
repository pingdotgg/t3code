#pragma once

#include <T3Highlights/HybridT3HighlightsSpec.hpp>

namespace margelo::nitro::app::t3highlights {

class HybridT3Highlights : public HybridT3HighlightsSpec {
public:
  HybridT3Highlights() = default;

  std::optional<ArrayBuffer> tokenize(const std::string& source, double language) override;
};

} // namespace margelo::nitro::app::t3highlights
