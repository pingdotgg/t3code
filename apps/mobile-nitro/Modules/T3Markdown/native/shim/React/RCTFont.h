#pragma once
#import <UIKit/UIKit.h>

/** React Native's font resolution, reduced to what the markdown renderer passes. */
@interface RCTFont : NSObject
+ (UIFont *)updateFont:(nullable UIFont *)font
            withFamily:(nullable NSString *)family
                  size:(nullable NSNumber *)size
                weight:(nullable NSString *)weight
                 style:(nullable NSString *)style
               variant:(nullable NSArray *)variant
       scaleMultiplier:(CGFloat)scaleMultiplier;
@end
