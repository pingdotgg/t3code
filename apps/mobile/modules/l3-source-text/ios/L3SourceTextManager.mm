#import <React/RCTUIManager.h>
#import <React/RCTViewManager.h>

@interface L3SourceTextManager : RCTViewManager
@end

@implementation L3SourceTextManager

RCT_EXPORT_MODULE(L3SourceText)

- (UIView *)view {
  return [[UIView alloc] init];
}

@end

@interface L3SourceTextRunManager : RCTViewManager
@end

@implementation L3SourceTextRunManager

RCT_EXPORT_MODULE(L3SourceTextRun)

- (UIView *)view {
  return nil;
}

@end
