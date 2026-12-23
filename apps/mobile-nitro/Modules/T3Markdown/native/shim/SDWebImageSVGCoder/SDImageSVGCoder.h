#pragma once

#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

/// The two calls the fork makes to the SDWebImageSVGCoder pod, which this app does not have.
@interface SDImageSVGCoder : NSObject

@property (class, nonatomic, readonly) SDImageSVGCoder *sharedCoder;

- (BOOL)canDecodeFromData:(nullable NSData *)data;
- (nullable UIImage *)decodedImageWithData:(nullable NSData *)data options:(nullable NSDictionary *)options;

@end

NS_ASSUME_NONNULL_END
