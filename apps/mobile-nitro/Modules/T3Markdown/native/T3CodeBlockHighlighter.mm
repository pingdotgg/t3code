#import "ENRMCodeBlockHighlighter.h"

#import "ENRMUIKit.h"
#import "StyleConfig.h"

#include <cstring>
#include <mutex>
#include <string>
#include <vector>

#include "CodeBlockHighlighter.hpp"
#include "CodeBlockLanguages.hpp"
#include "HighlightGrammars.hpp"
#include "HighlightsTables.h"
#include "t3_highlights.h"

namespace margelo::nitro::app::t3highlights {
std::mutex &t3HighlightsLexerMutex();
}

// Replaces the fork's ENRMCodeBlockHighlighter.mm (excluded in Package.swift): fences without a
// compiled tree-sitter grammar use the @pierre/highlights lexer, as they do in apps/mobile.

// The fork's limit for its own grammars (kMaxBytes in CodeBlockHighlighter.cpp).
static const size_t kMaxLexedBytes = 50 * 1024;

static uint8_t T3HighlightsLanguageId(NSString *_Nullable language)
{
  const char *name = language.lowercaseString.UTF8String ?: "";
  for (const auto &entry : kHighlightsLanguages) {
    if (std::strcmp(entry.name, name) == 0) {
      return entry.id;
    }
  }
  return 0;
}

static NSArray<UIColor *> *T3HighlightsPalette(const uint32_t *colors, size_t count)
{
  NSMutableArray<UIColor *> *palette = [NSMutableArray arrayWithCapacity:count];
  for (size_t index = 0; index < count; index++) {
    uint32_t argb = colors[index];
    [palette addObject:[UIColor colorWithRed:((argb >> 16) & 0xFF) / 255.0
                                       green:((argb >> 8) & 0xFF) / 255.0
                                        blue:(argb & 0xFF) / 255.0
                                       alpha:(argb >> 24) / 255.0]];
  }
  return palette;
}

/** The palette for the block's scheme, told apart by its text color as on Android. */
static NSArray<UIColor *> *T3HighlightsPaletteForConfig(StyleConfig *config)
{
  static NSArray<UIColor *> *light = T3HighlightsPalette(kHighlightsLightColors, std::size(kHighlightsLightColors));
  static NSArray<UIColor *> *dark = T3HighlightsPalette(kHighlightsDarkColors, std::size(kHighlightsDarkColors));
  CGFloat red = 0, green = 0, blue = 0, alpha = 0;
  [[config codeBlockColor] getRed:&red green:&green blue:&blue alpha:&alpha];
  return 0.299 * red + 0.587 * green + 0.114 * blue > 140.0 / 255.0 ? dark : light;
}

static std::vector<uint32_t> T3HighlightsRecords(const std::string &code, uint8_t language)
{
  std::lock_guard lock(margelo::nitro::app::t3highlights::t3HighlightsLexerMutex());
  const uint32_t *records = nullptr;
  int64_t count =
      t3_highlights_tokenize(reinterpret_cast<const uint8_t *>(code.data()), code.size(), language, &records);
  // The records live in the lexer's memory until its next run.
  return count > 0 ? std::vector<uint32_t>(records, records + count) : std::vector<uint32_t>();
}

BOOL ENRMApplyHighlightTokens(NSMutableAttributedString *output, NSRange range, NSString *code,
                              NSString *_Nullable language, StyleConfig *config)
{
  const std::string source = code.UTF8String ?: "";
  if (source.empty()) {
    return NO;
  }
  const NSUInteger cap = MIN(NSMaxRange(range), output.length);
  __block BOOL applied = NO;
  void (^applyColor)(uint32_t, uint32_t, UIColor *) = ^(uint32_t start, uint32_t end, UIColor *color) {
    if (color == nil || end <= start || range.location + end > cap) {
      return;
    }
    [output addAttribute:NSForegroundColorAttributeName
                   value:color
                   range:NSMakeRange(range.location + start, end - start)];
    applied = YES;
  };

  const std::string fence = language.UTF8String ?: "";
  if (Markdown::findGrammar(Markdown::canonicalGrammarId(fence).c_str()) != nullptr) {
    for (const auto &token : Markdown::highlightCode(source, fence)) {
      applyColor(token.start, token.end, [config codeBlockSyntaxColorForToken:(NSInteger)token.type]);
    }
    return applied;
  }

  const uint8_t languageId = T3HighlightsLanguageId(language);
  if (languageId == 0 || source.size() > kMaxLexedBytes) {
    return NO;
  }
  NSArray<UIColor *> *palette = T3HighlightsPaletteForConfig(config);
  const std::vector<uint32_t> records = T3HighlightsRecords(source, languageId);
  uint32_t start = 0;
  for (size_t index = 0; index + 1 < records.size(); index += 2) {
    const uint32_t end = records[index];
    const uint32_t token = records[index + 1];
    // Token 0 is plain text; UINT32_MAX ends a line.
    if (token != 0 && token < palette.count) {
      applyColor(start, end, palette[token]);
    }
    start = end;
  }
  return applied;
}

NSAttributedString *ENRMHighlightedAttributedCode(NSAttributedString *plainCode, NSString *code,
                                                  NSString *_Nullable language, StyleConfig *config)
{
  NSMutableAttributedString *highlighted = [plainCode mutableCopy];
  BOOL applied = ENRMApplyHighlightTokens(highlighted, NSMakeRange(0, highlighted.length), code, language, config);
  return applied ? highlighted : nil;
}
