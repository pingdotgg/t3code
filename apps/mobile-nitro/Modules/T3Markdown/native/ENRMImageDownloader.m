#import "T3MarkdownImageDecoder.h"
#if !TARGET_OS_OSX
#import "../vendor/enrm/ios/utils/ENRMLocalImageLoader.h"
static BOOL T3MarkdownIsDataImageURL(NSString *url)
{
  return [url rangeOfString:@"data:image/" options:NSAnchoredSearch | NSCaseInsensitiveSearch
                     range:NSMakeRange(0, MIN(url.length, 11))].location == 0;
}

static BOOL T3MarkdownIsLocalImageURL(NSString *url)
{
  return T3MarkdownIsDataImageURL(url) || ENRMIsLocalImageURL(url);
}

static UIImage *T3MarkdownLoadLocalImage(NSString *url)
{
  if (!T3MarkdownIsDataImageURL(url)) {
    UIImage *image = ENRMLoadLocalImage(url);
    if (image != nil) return image;
    NSURL *file = [NSURL URLWithString:url];
    return file.isFileURL ? T3MarkdownDecodeImage([NSData dataWithContentsOfURL:file]) : nil;
  }
  NSRange comma = [url rangeOfString:@","];
  if (comma.location == NSNotFound) return nil;
  NSString *meta = [[url substringToIndex:comma.location] lowercaseString];
  NSString *payload = [[[url substringFromIndex:comma.location + 1] componentsSeparatedByString:@"#"] firstObject];
  payload = [payload stringByRemovingPercentEncoding];
  if (payload == nil) return nil;
  NSData *data = [[meta componentsSeparatedByString:@";"] containsObject:@"base64"]
    ? [[NSData alloc] initWithBase64EncodedString:payload options:0]
    : [payload dataUsingEncoding:NSUTF8StringEncoding];
  return T3MarkdownDecodeImage(data);
}

@interface UIImage (T3MarkdownSVG)
+ (UIImage *_Nullable)t3MarkdownImageWithData:(NSData *)data;
@end
@implementation UIImage (T3MarkdownSVG)
+ (UIImage *)t3MarkdownImageWithData:(NSData *)data
{
  return T3MarkdownDecodeImage(data);
}
@end
#endif

// Keep the fork's header-aware cache and request coalescing, with an SVG-capable decoder.
#if !TARGET_OS_OSX
#define imageWithData t3MarkdownImageWithData
#define ENRMIsLocalImageURL T3MarkdownIsLocalImageURL
#define ENRMLoadLocalImage T3MarkdownLoadLocalImage
#endif
#include "../vendor/enrm/ios/utils/ENRMImageDownloader.m"
