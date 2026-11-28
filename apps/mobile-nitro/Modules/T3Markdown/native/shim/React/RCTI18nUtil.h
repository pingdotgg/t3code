#pragma once
#import <UIKit/UIKit.h>

@interface RCTI18nUtil : NSObject
+ (instancetype)sharedInstance;
- (BOOL)isRTL;
@end
