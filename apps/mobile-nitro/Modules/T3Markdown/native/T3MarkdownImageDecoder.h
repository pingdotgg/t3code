#pragma once
#import <TargetConditionals.h>
#if !TARGET_OS_OSX
#import <UIKit/UIKit.h>
#include <dlfcn.h>
#include <math.h>

static UIImage *_Nullable T3MarkdownDecodeImage(NSData *_Nullable data)
{
  if (data == nil) return nil;
  UIImage *bitmap = [UIImage imageWithData:data];
  if (bitmap != nil) return bitmap;

  typedef void *(*CreateDocument)(CFDataRef, CFDictionaryRef);
  typedef void (*ReleaseDocument)(void *);
  typedef CGSize (*CanvasSize)(void *);
  typedef void (*DrawDocument)(CGContextRef, void *);
  static CreateDocument create;
  static ReleaseDocument release;
  static CanvasSize canvasSize;
  static DrawDocument draw;
  static dispatch_once_t once;
  // Matches T3UIKit's SVG rasterizer without linking private CoreSVG symbols.
  dispatch_once(&once, ^{
    create = (CreateDocument)dlsym(RTLD_DEFAULT, "CGSVGDocumentCreateFromData");
    release = (ReleaseDocument)dlsym(RTLD_DEFAULT, "CGSVGDocumentRelease");
    canvasSize = (CanvasSize)dlsym(RTLD_DEFAULT, "CGSVGDocumentGetCanvasSize");
    draw = (DrawDocument)dlsym(RTLD_DEFAULT, "CGContextDrawSVGDocument");
  });
  if (!create || !release || !canvasSize || !draw) return nil;
  void *document = create((__bridge CFDataRef)data, NULL);
  if (!document) return nil;
  CGSize canvas = canvasSize(document);
  CGFloat scale = 1024 / MAX(canvas.width, canvas.height);
  if (!isfinite(canvas.width) || !isfinite(canvas.height) || canvas.width <= 0 || canvas.height <= 0 || !isfinite(scale) || scale <= 0) {
    release(document);
    return nil;
  }
  CGSize size = CGSizeMake(MAX(1, ceil(canvas.width * scale)), MAX(1, ceil(canvas.height * scale)));
  UIGraphicsImageRendererFormat *format = [UIGraphicsImageRendererFormat defaultFormat];
  format.scale = 1;
  format.opaque = NO;
  UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:size format:format];
  UIImage *image = [renderer imageWithActions:^(UIGraphicsImageRendererContext *context) {
    CGContextRef cg = context.CGContext;
    CGContextTranslateCTM(cg, 0, size.height);
    CGContextScaleCTM(cg, scale, -scale);
    draw(cg, document);
  }];
  release(document);
  return image;
}
#endif
