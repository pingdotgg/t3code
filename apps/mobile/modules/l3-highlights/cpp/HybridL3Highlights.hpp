#pragma once

#include "HybridL3HighlightsSpec.hpp"

namespace margelo::nitro::l3highlights {

class HybridL3Highlights : public HybridL3HighlightsSpec {
public:
  HybridL3Highlights() : HybridObject(TAG) {}

  std::optional<std::shared_ptr<ArrayBuffer>> tokenize(SourceText source,
                                                       double language) override;
};

} // namespace margelo::nitro::l3highlights
