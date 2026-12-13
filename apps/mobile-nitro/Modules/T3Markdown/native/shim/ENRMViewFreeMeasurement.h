#pragma once
// Replaces the fork's header of this name, which also carries the Fabric shadow node's
// prop-driven measurement. The blockquote measurer only needs the text measurement below.
#import "ENRMTextViewSetup.h"
#import "StyleConfig.h"

static inline CGSize ENRMMeasureAttributedTextViewFree(NSAttributedString *text, CGFloat maxWidth, StyleConfig *config,
                                                       BOOL allowTrailingMargin, CGFloat lastElementMarginBottom,
                                                       CGFloat pointScaleFactor, NSInteger numberOfLines,
                                                       NSLineBreakMode lineBreakMode, BOOL subtractExtraLineFragment)
{
  if (text.length == 0) {
    return CGSizeZero;
  }

  NSTextContainer *textContainer = [[NSTextContainer alloc] initWithSize:CGSizeMake(maxWidth, CGFLOAT_MAX)];
  textContainer.lineFragmentPadding = 0;
  if (numberOfLines > 0) {
    textContainer.maximumNumberOfLines = numberOfLines;
    textContainer.lineBreakMode = lineBreakMode;
  }
  NSLayoutManager *layoutManager = [[NSLayoutManager alloc] init];
  layoutManager.allowsNonContiguousLayout = NO;
  layoutManager.usesFontLeading = ENRMLayoutManagerUsesFontLeading;
  [layoutManager addTextContainer:textContainer];
  NSTextStorage *textStorage = [[NSTextStorage alloc] initWithAttributedString:text];
  [textStorage addLayoutManager:layoutManager];

  [layoutManager ensureLayoutForTextContainer:textContainer];
  ENRMTextLayoutResult layout;
  layout.usedRect = [layoutManager usedRectForTextContainer:textContainer];
  layout.extraLineFragmentRect = layoutManager.extraLineFragmentRect;

  return ENRMFinalizeMeasuredTextSize(layout, layoutManager, maxWidth, config, allowTrailingMargin,
                                      lastElementMarginBottom, subtractExtraLineFragment, pointScaleFactor);
}
