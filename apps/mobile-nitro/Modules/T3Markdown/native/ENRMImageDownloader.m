#import "T3MarkdownImageDecoder.h"
#include <string.h>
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

static NSUInteger T3MarkdownFindBytes(const unsigned char *bytes, NSUInteger length, NSUInteger start, const char *literal)
{
  size_t count = strlen(literal);
  for (NSUInteger index = start; index + count <= length; index++)
    if (memcmp(bytes + index, literal, count) == 0) return index;
  return NSNotFound;
}

static BOOL T3MarkdownBytesStart(const unsigned char *bytes, NSUInteger length, NSUInteger index, const char *literal)
{
  size_t count = strlen(literal);
  return index + count <= length && memcmp(bytes + index, literal, count) == 0;
}

static NSUInteger T3MarkdownSVGDocumentEnd(const unsigned char *bytes, NSUInteger length)
{
  NSUInteger cursor = 0;
  NSInteger depth = 0;
  while (cursor < length) {
    NSUInteger start = T3MarkdownFindBytes(bytes, length, cursor, "<");
    if (start == NSNotFound) return NSNotFound;
    const char *terminator = T3MarkdownBytesStart(bytes, length, start, "<!--") ? "-->"
      : T3MarkdownBytesStart(bytes, length, start, "<![CDATA[") ? "]]>"
      : T3MarkdownBytesStart(bytes, length, start, "<?") ? "?>" : NULL;
    if (terminator != NULL) {
      NSUInteger end = T3MarkdownFindBytes(bytes, length, start + 2, terminator);
      if (end == NSNotFound) return NSNotFound;
      cursor = end + strlen(terminator);
      continue;
    }
    BOOL declaration = start + 1 < length && bytes[start + 1] == '!';
    NSUInteger end = start + 1;
    unsigned char quote = 0;
    NSInteger brackets = 0;
    while (end < length) {
      unsigned char byte = bytes[end];
      if (quote != 0) {
        if (byte == quote) quote = 0;
      } else if (byte == '\'' || byte == '"') quote = byte;
      else if (declaration && T3MarkdownBytesStart(bytes, length, end, "<!--")) {
        NSUInteger close = T3MarkdownFindBytes(bytes, length, end + 4, "-->");
        if (close == NSNotFound) return NSNotFound;
        end = close + 3;
        continue;
      } else if (declaration && T3MarkdownBytesStart(bytes, length, end, "<?")) {
        NSUInteger close = T3MarkdownFindBytes(bytes, length, end + 2, "?>");
        if (close == NSNotFound) return NSNotFound;
        end = close + 2;
        continue;
      } else if (declaration && byte == '[') brackets++;
      else if (declaration && byte == ']') brackets--;
      else if (byte == '>' && brackets == 0) break;
      else if (byte == '<' && brackets == 0) return NSNotFound;
      end++;
    }
    if (end == length) return NSNotFound;
    cursor = end + 1;
    if (declaration) continue;
    if (start + 1 < length && bytes[start + 1] == '/') depth--;
    else if (end > start && bytes[end - 1] != '/') depth++;
    if (depth < 0) return NSNotFound;
    if (depth == 0) {
      while (cursor < length) {
        while (cursor < length && strchr(" \t\r\n", bytes[cursor]) != NULL && bytes[cursor] != 0) cursor++;
        const char *close = T3MarkdownBytesStart(bytes, length, cursor, "<!--") ? "-->"
          : T3MarkdownBytesStart(bytes, length, cursor, "<?") ? "?>" : NULL;
        if (close == NULL) return cursor;
        NSUInteger end = T3MarkdownFindBytes(bytes, length, cursor + 2, close);
        if (end == NSNotFound) return NSNotFound;
        cursor = end + strlen(close);
      }
      return cursor;
    }
  }
  return NSNotFound;
}

static NSData *T3MarkdownDataImagePayload(NSString *payload, BOOL literalPercent)
{
  NSData *encoded = [payload dataUsingEncoding:NSUTF8StringEncoding];
  const unsigned char *bytes = (const unsigned char *)encoded.bytes;
  NSMutableData *decoded = [NSMutableData dataWithLength:encoded.length];
  unsigned char *output = (unsigned char *)decoded.mutableBytes;
  NSUInteger written = 0;
  NSMutableIndexSet *literalHashes = literalPercent ? [NSMutableIndexSet new] : nil;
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
      if (bytes[read] == '#') [literalHashes addIndex:written];
      output[written++] = bytes[read];
    }
  }
  decoded.length = written;
  if (literalHashes.count > 0) {
    NSUInteger rootEnd = T3MarkdownSVGDocumentEnd((const unsigned char *)decoded.bytes, decoded.length);
    if (rootEnd != NSNotFound) {
      NSUInteger fragment = [literalHashes indexGreaterThanOrEqualToIndex:rootEnd];
      if (fragment != NSNotFound) decoded.length = fragment;
    }
  }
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
  if (!svgText) payload = [[payload componentsSeparatedByString:@"#"] firstObject];
  NSData *bytes = T3MarkdownDataImagePayload(payload, svgText);
  if (bytes == nil) return nil;
  if (base64) {
    // Base64 permits ASCII whitespace, but other invalid bytes must still fail decoding.
    NSMutableData *compact = [bytes mutableCopy];
    unsigned char *buffer = (unsigned char *)compact.mutableBytes;
    NSUInteger length = 0;
    for (NSUInteger index = 0; index < compact.length; index++) {
      unsigned char byte = buffer[index];
      if (byte != ' ' && byte != '\t' && byte != '\r' && byte != '\n' && byte != '\f') {
        buffer[length++] = byte == '-' ? '+' : byte == '_' ? '/' : byte;
      }
    }
    compact.length = length;
    const unsigned char padding[] = {'=', '=', '='};
    [compact appendBytes:padding length:(4 - length % 4) % 4];
    bytes = compact;
  }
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
