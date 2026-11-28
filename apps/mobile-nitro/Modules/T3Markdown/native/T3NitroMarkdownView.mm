#import "T3NitroMarkdownView.h"

#import "ENRMBlockquoteContainerView.h"
#import "ENRMCodeBlockContainerView.h"
#import "ENRMDynamicBlockProps.h"
#import "ENRMImageAttachment.h"
#import "ENRMMarkdownParser.h"
#import "ENRMTextRenderer.h"
#import "EnrichedMarkdownInternalText.h"
#import "MarkdownASTNode.h"
#import "ParagraphStyleUtils.h"
#import "RenderedMarkdownSegment.h"
#import "SegmentReconciler.h"
#import "SegmentRenderer.h"
#import "SegmentViewRegistry.h"
#import "StreamingMarkdownFilter.h"
#import "StyleConfig.h"
#import "TableContainerView.h"

// A port of the fork's Fabric component (ios/EnrichedMarkdown.mm) down to its render pipeline.
// Left out: the async render queue and render pacer, smooth stream pacing and arrival effects,
// block slots, selection and link menus, and press events.

static UIColor *_Nullable T3ColorFromHex(NSString *value)
{
  NSString *hex = [value hasPrefix:@"#"] ? [value substringFromIndex:1] : value;
  if (hex.length != 6 && hex.length != 8) {
    return nil;
  }
  unsigned long long rgba = 0;
  if (![[NSScanner scannerWithString:hex] scanHexLongLong:&rgba]) {
    return nil;
  }
  if (hex.length == 6) {
    rgba = (rgba << 8) | 0xFF;
  }
  return [UIColor colorWithRed:((rgba >> 24) & 0xFF) / 255.0
                         green:((rgba >> 16) & 0xFF) / 255.0
                          blue:((rgba >> 8) & 0xFF) / 255.0
                         alpha:(rgba & 0xFF) / 255.0];
}

@interface T3NitroMarkdownView () <ENRMImageLayoutObserver>
@end

@implementation T3NitroMarkdownView {
  ENRMMarkdownParser *_parser;
  ENRMMd4cFlags *_flags;
  StyleConfig *_config;
  ENRMDynamicBlockProps *_dynamicBlockProps;
  ENRMSegmentViewRegistry *_registry;
  NSMutableArray<UIView *> *_segmentViews;
  NSMutableArray<NSNumber *> *_segmentSignatures;
  ENRMCodeBlockSegment *_pendingCodeBlockSegment;
  NSWritingDirection _layoutDirection;
  BOOL _recreateSegments;
}

- (instancetype)initWithFrame:(CGRect)frame
{
  if (self = [super initWithFrame:frame]) {
    _markdown = @"";
    _parser = [[ENRMMarkdownParser alloc] init];
    _flags = [ENRMMd4cFlags defaultFlags];
    _flags.admonitions = NO;
    _flags.latexMath = NO;
    _dynamicBlockProps = [[ENRMDynamicBlockProps alloc] init];
    _dynamicBlockProps.enableLinkPreview = YES;
    _segmentViews = [NSMutableArray array];
    _segmentSignatures = [NSMutableArray array];
    _layoutDirection = UIApplication.sharedApplication.userInterfaceLayoutDirection ==
                               UIUserInterfaceLayoutDirectionRightToLeft
                           ? NSWritingDirectionRightToLeft
                           : NSWritingDirectionLeftToRight;
    self.backgroundColor = UIColor.clearColor;
    [self configureRegistry];
  }
  return self;
}

- (void)configureRegistry
{
  __weak T3NitroMarkdownView *weakSelf = self;
  NSMutableArray<ENRMSegmentViewHandler *> *handlers = [NSMutableArray array];

  [handlers addObject:[ENRMSegmentViewHandler handlerWithKind:ENRMSegmentKindText
                          matchesView:^BOOL(UIView *view, ENRMRenderedSegment *segment) {
                            return [view isKindOfClass:[EnrichedMarkdownInternalText class]];
                          }
                          createView:^UIView *(ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            EnrichedMarkdownInternalText *view =
                                [[EnrichedMarkdownInternalText alloc] initWithConfig:strongSelf->_config];
                            [strongSelf configureTextView:view withResult:segment.textResult];
                            return view;
                          }
                          updateView:^(UIView *view, ENRMRenderedSegment *segment) {
                            [weakSelf configureTextView:(EnrichedMarkdownInternalText *)view
                                             withResult:segment.textResult];
                          }]];

  [handlers addObject:[ENRMSegmentViewHandler handlerWithKind:ENRMSegmentKindTable
                          matchesView:^BOOL(UIView *view, ENRMRenderedSegment *segment) {
                            return [view isKindOfClass:[TableContainerView class]];
                          }
                          createView:^UIView *(ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            TableContainerView *view = [[TableContainerView alloc] initWithConfig:strongSelf->_config];
                            view.allowFontScaling = YES;
                            view.enableLinkPreview = YES;
                            view.dynamicProps = strongSelf->_dynamicBlockProps;
                            ENRMSetWritingDirection(view, ENRMWritingDirectionModeFirstStrong,
                                                    strongSelf->_layoutDirection);
                            view.onLinkPress = ^(NSString *url) { [weakSelf openURL:url]; };
                            [view applyTableNode:segment.tableSegment.tableNode];
                            return view;
                          }
                          updateView:^(UIView *view, ENRMRenderedSegment *segment) {
                            [(TableContainerView *)view applyTableNode:segment.tableSegment.tableNode];
                          }]];

  [handlers addObject:[ENRMSegmentViewHandler handlerWithKind:ENRMSegmentKindCodeBlock
                          matchesView:^BOOL(UIView *view, ENRMRenderedSegment *segment) {
                            return [view isKindOfClass:[ENRMCodeBlockContainerView class]];
                          }
                          createView:^UIView *(ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            ENRMCodeBlockContainerView *view =
                                [[ENRMCodeBlockContainerView alloc] initWithConfig:strongSelf->_config];
                            view.dynamicProps = strongSelf->_dynamicBlockProps;
                            view.onCopyPress = ^(NSString *code, NSString *language) {
                              UIPasteboard.generalPasteboard.string = code;
                            };
                            view.pending = segment.codeBlockSegment == strongSelf->_pendingCodeBlockSegment;
                            [view applyCodeBlockNode:segment.codeBlockSegment.codeBlockNode];
                            return view;
                          }
                          updateView:^(UIView *view, ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            ENRMCodeBlockContainerView *codeBlock = (ENRMCodeBlockContainerView *)view;
                            codeBlock.pending =
                                strongSelf != nil && segment.codeBlockSegment == strongSelf->_pendingCodeBlockSegment;
                            [codeBlock applyCodeBlockNode:segment.codeBlockSegment.codeBlockNode];
                          }]];

  [handlers addObject:[ENRMSegmentViewHandler handlerWithKind:ENRMSegmentKindBlockquote
                          matchesView:^BOOL(UIView *view, ENRMRenderedSegment *segment) {
                            return [view isKindOfClass:[ENRMBlockquoteContainerView class]];
                          }
                          createView:^UIView *(ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            ENRMBlockquoteContainerView *view =
                                [[ENRMBlockquoteContainerView alloc] initWithConfig:strongSelf->_config];
                            ENRMSetWritingDirection(view, ENRMWritingDirectionModeFirstStrong,
                                                    strongSelf->_layoutDirection);
                            view.allowFontScaling = YES;
                            view.lineBreakStrategy = NSLineBreakStrategyNone;
                            view.dynamicProps = strongSelf->_dynamicBlockProps;
                            view.onLinkPress = ^(NSString *url) { [weakSelf openURL:url]; };
                            view.onCopyPress = ^(NSString *code, NSString *language) {
                              UIPasteboard.generalPasteboard.string = code;
                            };
                            [view applyBlockquoteNode:segment.blockquoteSegment.blockquoteNode
                                      taskIndexOffset:segment.blockquoteSegment.taskIndexOffset];
                            return view;
                          }
                          updateView:^(UIView *view, ENRMRenderedSegment *segment) {
                            [(ENRMBlockquoteContainerView *)view
                                applyBlockquoteNode:segment.blockquoteSegment.blockquoteNode
                                    taskIndexOffset:segment.blockquoteSegment.taskIndexOffset];
                          }]];

  _registry = [[ENRMSegmentViewRegistry alloc] initWithHandlers:handlers];
}

- (void)configureTextView:(EnrichedMarkdownInternalText *)view withResult:(ENRMRenderResult *)result
{
  if (result.attributedText == nil) {
    return;
  }
  view.allowTrailingMargin = NO;
  view.lastElementMarginBottom = result.lastElementMarginBottom;
  view.accessibilityInfo = result.accessibilityInfo;
  view.textView.selectable = YES;
  [view applyAttributedText:result.attributedText context:result.context];
  view.renderedRevision = result.revision;
}

- (void)openURL:(NSString *)url
{
  NSURL *target = [NSURL URLWithString:url];
  if (target != nil) {
    [UIApplication.sharedApplication openURL:target options:@{} completionHandler:nil];
  }
}

#pragma mark - Props

- (void)setMarkdown:(NSString *)markdown
{
  if ([_markdown isEqualToString:markdown]) {
    return;
  }
  _markdown = [markdown copy];
  [self render];
}

- (void)setStreaming:(BOOL)streaming
{
  if (_streaming == streaming) {
    return;
  }
  _streaming = streaming;
  [self render];
}

- (void)applyStyleJSON:(NSString *)json
{
  NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
  NSDictionary *style = data != nil ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
  if (![style isKindOfClass:[NSDictionary class]]) {
    return;
  }
  StyleConfig *config = [[StyleConfig alloc] init];
  [style enumerateKeysAndObjectsUsingBlock:^(NSString *key, id value, BOOL *stop) {
    if ([key isEqualToString:@"codeBlockSyntaxColors"]) {
      // Token names in Markdown::HighlightTokenType order; tokens left out fall back to the code color.
      NSArray<NSString *> *tokens = @[
        @"keyword", @"operator", @"punctuation", @"string", @"number", @"constant", @"comment", @"function",
        @"type", @"variable", @"property", @"tag", @"attribute", @"embedded"
      ];
      if ([value isKindOfClass:[NSDictionary class]]) {
        [(NSDictionary *)value enumerateKeysAndObjectsUsingBlock:^(NSString *token, id hex, BOOL *innerStop) {
          NSUInteger index = [tokens indexOfObject:token];
          UIColor *color = [hex isKindOfClass:[NSString class]] ? T3ColorFromHex(hex) : nil;
          if (index != NSNotFound && color != nil) {
            [config setCodeBlockSyntaxColor:color forToken:(NSInteger)index];
          }
        }];
      }
      return;
    }
    id resolved = value;
    if ([key hasSuffix:@"Color"] && [value isKindOfClass:[NSString class]]) {
      resolved = T3ColorFromHex(value);
      if (resolved == nil) {
        return;
      }
    }
    @try {
      [config setValue:resolved forKey:key];
    } @catch (NSException *exception) {
      NSLog(@"[T3Markdown] Unknown style key %@", key);
    }
  }];
  _config = config;
  _recreateSegments = YES;
  [self render];
}

#pragma mark - Rendering

- (void)render
{
  if (_config == nil) {
    return;
  }
  BOOL endsInsideOpenCodeFence = NO;
  NSString *renderable = _streaming ? ENRMRenderableMarkdownForStreaming(
                                          _markdown, _flags, ENRMTableStreamingModeProgressive,
                                          ENRMCodeBlockStreamingModeProgressive, ENRMMediaStreamingModeProgressive,
                                          /*tables*/ YES, &endsInsideOpenCodeFence, NULL)
                                    : _markdown;

  NSArray<ENRMRenderedSegment *> *segments = @[];
  if (renderable.length > 0) {
    MarkdownASTNode *ast = [_parser parseMarkdown:renderable
                                            flags:_flags
                                            isGFM:YES
                                        linkRegex:nil
                              inlineCodeLinkRegex:nil
                               activeBlockSlotIds:nil
                                   annotateImages:NO];
    if (ast != nil) {
      segments = ENRMRenderSegmentsFromAST(ast, _config, /*allowTrailingMargin*/ NO, /*allowFontScaling*/ YES,
                                           /*maxFontSizeMultiplier*/ 0, NSLineBreakStrategyNone,
                                           /*blockquoteContent*/ NO, /*startingTaskIndex*/ 0);
      for (ENRMRenderedSegment *segment in segments) {
        if (segment.kind == ENRMSegmentKindText && segment.textResult) {
          ENRMApplyWritingDirectionMode(segment.textResult.attributedText, ENRMWritingDirectionModeFirstStrong,
                                        _layoutDirection);
        }
      }
    }
  }

  ENRMRenderedSegment *last = segments.lastObject;
  _pendingCodeBlockSegment = _streaming && endsInsideOpenCodeFence && last.kind == ENRMSegmentKindCodeBlock
                                 ? last.codeBlockSegment
                                 : nil;

  ENRMSegmentReconciliationResult *result = [ENRMSegmentReconciler reconcileCurrentViews:_segmentViews
      currentSignatures:_segmentSignatures
      renderedSegments:segments
      reset:_recreateSegments
      createView:^UIView *(ENRMRenderedSegment *segment) { return [self->_registry createViewForSegment:segment]; }
      updateView:^(UIView *view, ENRMRenderedSegment *segment) {
        [self->_registry updateView:view withSegment:segment];
      }
      attachView:^(UIView *view) { [self addSubview:view]; }
      removeView:^(UIView *view) { [view removeFromSuperview]; }
      matchesKind:^BOOL(UIView *view, ENRMRenderedSegment *segment) {
        return [self->_registry view:view matchesSegment:segment];
      }];
  _recreateSegments = NO;
  _segmentViews = result.views;
  _segmentSignatures = result.signatures;

  // A just-closed block keeps its view without an update; its pending state still changes.
  [_segmentViews enumerateObjectsUsingBlock:^(UIView *segment, NSUInteger index, BOOL *stop) {
    if ([segment isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      ((ENRMCodeBlockContainerView *)segment).pending =
          self->_pendingCodeBlockSegment != nil && index == self->_segmentViews.count - 1;
    }
  }];
  [self setNeedsLayout];
}

#pragma mark - Layout

/** Stacks the segments the way EnrichedMarkdown's computeSegmentLayoutForWidth does. */
- (CGSize)layoutSegmentsForWidth:(CGFloat)width applyFrames:(BOOL)applyFrames
{
  CGFloat y = 0;
  CGFloat contentWidth = 0;
  const NSUInteger lastIndex = _segmentViews.count - 1;
  for (NSUInteger index = 0; index < _segmentViews.count; index++) {
    UIView *segment = _segmentViews[index];
    const BOOL addBottomMargin = index != lastIndex;
    CGFloat height = 0;
    CGFloat x = 0;
    CGFloat segmentWidth = width;
    if ([segment isKindOfClass:[EnrichedMarkdownInternalText class]]) {
      EnrichedMarkdownInternalText *text = (EnrichedMarkdownInternalText *)segment;
      text.allowTrailingMargin = addBottomMargin;
      CGSize size = [text measureSize:width];
      height = size.height;
      contentWidth = MAX(contentWidth, size.width);
    } else if ([segment isKindOfClass:[TableContainerView class]]) {
      y += _config.tableMarginTop;
      height = [(TableContainerView *)segment measureHeight:width];
      contentWidth = width;
      CGFloat overhang = MAX(_config.tableHorizontalOverflow, 0);
      x = -overhang;
      segmentWidth = width + overhang * 2;
    } else if ([segment isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      y += _config.codeBlockMarginTop;
      height = [(ENRMCodeBlockContainerView *)segment measureHeight:width];
      contentWidth = width;
    } else if ([segment isKindOfClass:[ENRMBlockquoteContainerView class]]) {
      y += _config.blockquoteMarginTop;
      height = [(ENRMBlockquoteContainerView *)segment measureHeight:width];
      contentWidth = width;
    }
    if (applyFrames) {
      segment.frame = CGRectMake(x, y, segmentWidth, height);
    }
    y += height;
    if (!addBottomMargin) {
      continue;
    }
    if ([segment isKindOfClass:[TableContainerView class]]) {
      y += _config.tableMarginBottom;
    } else if ([segment isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      y += _config.codeBlockMarginBottom;
    } else if ([segment isKindOfClass:[ENRMBlockquoteContainerView class]]) {
      y += _config.blockquoteMarginBottom;
    }
  }
  return CGSizeMake(contentWidth, y);
}

- (CGSize)measuredSizeForWidth:(CGFloat)width
{
  if (_segmentViews.count == 0 || width <= 0) {
    return CGSizeMake(width, 0);
  }
  CGSize content = [self layoutSegmentsForWidth:width applyFrames:NO];
  CGFloat scale = UIScreen.mainScreen.scale;
  return CGSizeMake(width, ceil(content.height * scale) / scale);
}

- (void)layoutSubviews
{
  [super layoutSubviews];
  if (self.bounds.size.width > 0 && _segmentViews.count > 0) {
    [self layoutSegmentsForWidth:self.bounds.size.width applyFrames:YES];
  }
}

- (void)didMoveToWindow
{
  [super didMoveToWindow];
  if (self.window == nil) {
    return;
  }
  for (UIView *segment in _segmentViews) {
    if ([segment isKindOfClass:[EnrichedMarkdownInternalText class]]) {
      [(EnrichedMarkdownInternalText *)segment refreshAfterWindowAttach];
    }
  }
}

#pragma mark - ENRMImageLayoutObserver

- (void)imageAttachmentDidResolveLayout
{
  [self setNeedsLayout];
  if (self.onContentSizeInvalidated) {
    self.onContentSizeInvalidated();
  }
}

@end
