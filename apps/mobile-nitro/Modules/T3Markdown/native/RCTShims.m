#import "FontUtils.h"
#import <React/RCTFont.h>
#import <React/RCTI18nUtil.h>

@implementation RCTI18nUtil

+ (instancetype)sharedInstance
{
  static RCTI18nUtil *shared;
  static dispatch_once_t once;
  dispatch_once(&once, ^{ shared = [[RCTI18nUtil alloc] init]; });
  return shared;
}

- (BOOL)isRTL
{
  return UIApplication.sharedApplication.userInterfaceLayoutDirection == UIUserInterfaceLayoutDirectionRightToLeft;
}

@end

static UIFontWeight T3FontWeightOf(UIFont *font)
{
  NSDictionary *traits = [font.fontDescriptor objectForKey:UIFontDescriptorTraitsAttribute];
  NSNumber *weight = traits[UIFontWeightTrait];
  return weight ? weight.doubleValue : UIFontWeightRegular;
}

@implementation RCTFont

+ (UIFont *)updateFont:(UIFont *)font
            withFamily:(NSString *)family
                  size:(NSNumber *)size
                weight:(NSString *)weight
                 style:(NSString *)style
               variant:(NSArray *)variant
       scaleMultiplier:(CGFloat)scaleMultiplier
{
  CGFloat pointSize = size != nil ? size.doubleValue : (font != nil ? font.pointSize : 14);
  // React Native's RCTFont rounds scaled sizes, but preserves fractional sizes at the default scale.
  if (scaleMultiplier > 0 && scaleMultiplier != 1) {
    pointSize = round(pointSize * scaleMultiplier);
  }
  UIFontWeight fontWeight = weight.length > 0 ? ENRMFontWeightFromString(weight)
                                              : (font != nil ? T3FontWeightOf(font) : UIFontWeightRegular);
  UIFontDescriptorSymbolicTraits currentTraits = font.fontDescriptor.symbolicTraits;
  BOOL italic = style != nil ? [style isEqualToString:@"italic"] : (currentTraits & UIFontDescriptorTraitItalic) != 0;
  NSString *resolvedFamily = family.length > 0 ? family : (font != nil ? font.familyName : @"System");

  UIFont *result;
  if ([resolvedFamily isEqualToString:@"System"] || [resolvedFamily hasPrefix:@"."]) {
    BOOL monospaced = family.length == 0 && (currentTraits & UIFontDescriptorTraitMonoSpace) != 0;
    result = monospaced ? [UIFont monospacedSystemFontOfSize:pointSize weight:fontWeight]
                        : [UIFont systemFontOfSize:pointSize weight:fontWeight];
  } else {
    UIFontDescriptor *descriptor = [UIFontDescriptor fontDescriptorWithFontAttributes:@{
      UIFontDescriptorFamilyAttribute : resolvedFamily,
      UIFontDescriptorTraitsAttribute : @{UIFontWeightTrait : @(fontWeight)},
    }];
    result = [UIFont fontWithDescriptor:descriptor size:pointSize];
    if (result == nil || ![result.familyName isEqualToString:resolvedFamily]) {
      result = [UIFont fontWithName:resolvedFamily size:pointSize] ?: [UIFont systemFontOfSize:pointSize
                                                                                          weight:fontWeight];
    }
  }
  if (italic) {
    UIFontDescriptor *italicDescriptor = [result.fontDescriptor
        fontDescriptorWithSymbolicTraits:result.fontDescriptor.symbolicTraits | UIFontDescriptorTraitItalic];
    if (italicDescriptor != nil) {
      result = [UIFont fontWithDescriptor:italicDescriptor size:pointSize];
    }
  }
  return result;
}

@end
