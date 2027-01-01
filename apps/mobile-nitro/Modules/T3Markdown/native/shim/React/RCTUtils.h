#pragma once
// The few React Native utilities the enriched-markdown core calls, on plain UIKit.
#import <UIKit/UIKit.h>

static inline CGFloat RCTScreenScale(void)
{
  return UIScreen.mainScreen.scale;
}

/** The Dynamic Type multiplier for body text, as React Native's font scaling applies it. */
static inline CGFloat RCTFontSizeMultiplier(void)
{
  return [[UIFontMetrics metricsForTextStyle:UIFontTextStyleBody] scaledValueForValue:17.0] / 17.0;
}
