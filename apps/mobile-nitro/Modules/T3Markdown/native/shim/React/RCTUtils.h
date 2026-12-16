#pragma once
// The few React Native utilities the enriched-markdown core calls, on plain UIKit.
#import <UIKit/UIKit.h>

static inline CGFloat RCTScreenScale(void)
{
  return UIScreen.mainScreen.scale;
}
