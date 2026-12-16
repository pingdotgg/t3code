// apps/mobile's modules/t3-highlights/cpp/HybridT3Highlights.cpp, on nitro-core's value ArrayBuffer.
#include "HybridT3Highlights.hpp"

#include <cstdint>

#ifdef __ANDROID__
#include <dlfcn.h>

#include "T3HighlightsLibrary.h"
#else
#include <mutex>

#include "t3_highlights.h"
#endif

namespace margelo::nitro::app::t3highlights {

namespace {
std::optional<ArrayBuffer> copyRecords(const uint32_t* records, size_t count) {
  const auto byteCount = count * sizeof(uint32_t);
  if (records == nullptr || byteCount == 0) return ArrayBuffer::allocate(0);
  return ArrayBuffer::copy(reinterpret_cast<const uint8_t*>(records), byteCount);
}

#ifdef __ANDROID__
// The lexer is its own library, so the runtime does not map it until code is highlighted.
T3HighlightsTokenizeLocked loadTokenizer() {
  void* library = dlopen(kT3HighlightsLibrary, RTLD_LAZY | RTLD_LOCAL);
  if (library == nullptr) return nullptr;
  return reinterpret_cast<T3HighlightsTokenizeLocked>(dlsym(library, kT3HighlightsTokenizeLocked));
}
#else
// The lexer's memory is process-global and every JS runtime shares it.
std::mutex lexerMutex;
#endif
} // namespace

std::optional<ArrayBuffer> HybridT3Highlights::tokenize(const std::string& source, double language) {
  if (!(language >= 0 && language <= UINT8_MAX)) return std::nullopt;
  const auto languageId = static_cast<uint8_t>(language);
  if (languageId != language) return std::nullopt;

#ifdef __ANDROID__
  static const T3HighlightsTokenizeLocked tokenizeLocked = loadTokenizer();
  if (tokenizeLocked == nullptr) return std::nullopt;
  std::optional<ArrayBuffer> result;
  const int64_t count = tokenizeLocked(
      reinterpret_cast<const uint8_t*>(source.data()), source.size(), languageId,
      [](void* context, const uint32_t* records, size_t recordCount) {
        *static_cast<std::optional<ArrayBuffer>*>(context) = copyRecords(records, recordCount);
      },
      &result);
  if (count < 0) return std::nullopt;
  return result;
#else
  std::lock_guard lock(lexerMutex);
  const uint32_t* records = nullptr;
  const int64_t count = t3_highlights_tokenize(reinterpret_cast<const uint8_t*>(source.data()),
                                               source.size(), languageId, &records);
  if (count < 0) return std::nullopt;
  // The records live in the lexer's memory until its next run.
  return copyRecords(records, static_cast<size_t>(count));
#endif
}

} // namespace margelo::nitro::app::t3highlights
