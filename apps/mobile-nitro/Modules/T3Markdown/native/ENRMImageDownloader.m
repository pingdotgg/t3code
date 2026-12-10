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

static int T3MarkdownHexDigit(unsigned char byte)
{
  if (byte >= '0' && byte <= '9') return byte - '0';
  byte |= 32;
  return byte >= 'a' && byte <= 'f' ? byte - 'a' + 10 : -1;
}

static NSData *T3MarkdownDataImagePayload(NSString *payload, BOOL literalPercent)
{
  NSData *encoded = [payload dataUsingEncoding:NSUTF8StringEncoding];
  const unsigned char *bytes = (const unsigned char *)encoded.bytes;
  NSMutableData *decoded = [NSMutableData dataWithLength:encoded.length];
  unsigned char *output = (unsigned char *)decoded.mutableBytes;
  NSUInteger written = 0;
  for (NSUInteger read = 0; read < encoded.length; read++) {
    if (bytes[read] == '%') {
      int high = read + 2 < encoded.length ? T3MarkdownHexDigit(bytes[read + 1]) : -1;
      int low = read + 2 < encoded.length ? T3MarkdownHexDigit(bytes[read + 2]) : -1;
      if (high < 0 || low < 0) {
        if (!literalPercent) return nil;
        output[written++] = bytes[read];
      } else {
        output[written++] = (high << 4) | low;
        read += 2;
      }
    } else {
      output[written++] = bytes[read];
    }
  }
  decoded.length = written;
  return decoded;
}

static UIImage *T3MarkdownLoadLocalImage(NSString *url)
{
  if (!T3MarkdownIsDataImageURL(url)) {
    UIImage *image = ENRMLoadLocalImage(url);
    if (image != nil) return image;
    NSString *path = ENRMResolveLocalImagePath(url);
    return path != nil ? T3MarkdownDecodeImage([NSData dataWithContentsOfFile:path]) : nil;
  }
  NSRange comma = [url rangeOfString:@","];
  if (comma.location == NSNotFound) return nil;
  NSString *meta = [[url substringToIndex:comma.location] lowercaseString];
  NSString *payload = [url substringFromIndex:comma.location + 1];
  BOOL base64 = [[meta componentsSeparatedByString:@";"] containsObject:@"base64"];
  BOOL svgText = !base64 && [[[meta componentsSeparatedByString:@";"] firstObject] isEqualToString:@"data:image/svg+xml"];
  NSUInteger fragmentStart = 0;
  if (svgText) {
    NSRange literalEnd = [payload rangeOfString:@">" options:NSBackwardsSearch];
    NSRange encodedEnd = [payload rangeOfString:@"%3e" options:NSBackwardsSearch | NSCaseInsensitiveSearch];
    if (literalEnd.location != NSNotFound) fragmentStart = literalEnd.location;
    if (encodedEnd.location != NSNotFound) fragmentStart = MAX(fragmentStart, encodedEnd.location);
  }
  NSRange fragment = [payload rangeOfString:@"#" options:0 range:NSMakeRange(fragmentStart, payload.length - fragmentStart)];
  if (fragment.location != NSNotFound) payload = [payload substringToIndex:fragment.location];
  NSData *bytes = T3MarkdownDataImagePayload(payload, svgText);
  if (bytes == nil) return nil;
  NSData *data = base64
    ? [[NSData alloc] initWithBase64EncodedData:bytes options:0]
    : bytes;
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
