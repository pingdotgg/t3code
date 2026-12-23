#import <SDWebImageSVGCoder/SDImageSVGCoder.h>
#import <dlfcn.h>

typedef CFTypeRef (*T3SVGCreate)(CFDataRef, CFDictionaryRef);
typedef CGSize (*T3SVGCanvasSize)(CFTypeRef);
typedef void (*T3SVGDraw)(CGContextRef, CFTypeRef);

static const CGFloat kMaxPixelSide = 2048;

@implementation SDImageSVGCoder

+ (SDImageSVGCoder *)sharedCoder
{
  static SDImageSVGCoder *coder;
  static dispatch_once_t once;
  dispatch_once(&once, ^{ coder = [SDImageSVGCoder new]; });
  return coder;
}

- (BOOL)canDecodeFromData:(NSData *)data
{
  if (data.length == 0) {
    return NO;
  }
  NSData *tag = [@"<svg" dataUsingEncoding:NSUTF8StringEncoding];
  return [data rangeOfData:tag options:0 range:NSMakeRange(0, data.length)].location != NSNotFound;
}

// CoreSVG is private, so its C functions are looked up at runtime, as T3UIKit's SvgRasterizer does.
- (UIImage *)decodedImageWithData:(NSData *)data options:(NSDictionary *)options
{
  T3SVGCreate create = (T3SVGCreate)dlsym(RTLD_DEFAULT, "CGSVGDocumentCreateFromData");
  T3SVGCanvasSize canvasSize = (T3SVGCanvasSize)dlsym(RTLD_DEFAULT, "CGSVGDocumentGetCanvasSize");
  T3SVGDraw draw = (T3SVGDraw)dlsym(RTLD_DEFAULT, "CGContextDrawSVGDocument");
  if (data == nil || !create || !canvasSize || !draw) {
    return nil;
  }
  CFTypeRef document = create((__bridge CFDataRef)data, NULL);
  if (!document) {
    return nil;
  }
  UIImage *image = nil;
  CGSize size = canvasSize(document);
  if (size.width > 0 && size.height > 0) {
    UIGraphicsImageRendererFormat *format = [UIGraphicsImageRendererFormat new];
    format.opaque = NO;
    // Twice the densest screen, so text scaling keeps a badge sharp.
    format.scale = MIN(6, kMaxPixelSide / MAX(size.width, size.height));
    image = [[[UIGraphicsImageRenderer alloc] initWithSize:size format:format]
        imageWithActions:^(UIGraphicsImageRendererContext *context) {
          // CoreSVG draws with Core Graphics' bottom-left origin; the renderer's context is top-left.
          CGContextTranslateCTM(context.CGContext, 0, size.height);
          CGContextScaleCTM(context.CGContext, 1, -1);
          draw(context.CGContext, document);
        }];
  }
  CFRelease(document);
  return image;
}

@end
