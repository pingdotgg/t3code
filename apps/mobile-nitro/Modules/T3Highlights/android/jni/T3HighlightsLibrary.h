#pragma once

#include <cstddef>
#include <cstdint>

// libt3highlights.so's entry point for NitroUIRuntime, which opens the library on first use.
extern "C" {
using T3HighlightsSink = void (*)(void* context, const uint32_t* records, size_t count);

// Lexes like t3_highlights_tokenize() and hands the records to `sink` while the lexer is still locked.
// Returns the record count, or -1 without calling `sink` when the lexer could not run.
using T3HighlightsTokenizeLocked = int64_t (*)(const uint8_t* source, size_t length, uint8_t language,
                                              T3HighlightsSink sink, void* context);
}

inline constexpr const char* kT3HighlightsLibrary = "libt3highlights.so";
inline constexpr const char* kT3HighlightsTokenizeLocked = "t3_highlights_tokenize_locked";
