#import "T3NitroMarkdownView.h"

#import "ENRMBlockquoteContainerView.h"
#import "ENRMCodeBlockContainerView.h"
#import "ENRMDynamicBlockProps.h"
#import "ENRMImageAttachment.h"
#import "ENRMLinkContextMenus.h"
#import "ENRMLinkRegexConfig.h"
#import "ENRMMarkdownParser.h"
#import "ENRMSpoilerTapUtils.h"
#import "ENRMTextInteractionUtils.h"
#import "ENRMTextRenderer.h"
#import "ENRMVisibleArea.h"
#import "EditMenuUtils.h"
#import "EnrichedMarkdownInternalText.h"
#import "LinkTapUtils.h"
#import "MarkdownASTNode.h"
#import "MarkdownExtractor.h"
#import "ParagraphStyleUtils.h"
#import "RenderedMarkdownSegment.h"
#import "SegmentReconciler.h"
#import "SegmentRenderer.h"
#import "SegmentViewRegistry.h"
#import "StreamingMarkdownFilter.h"
#import "StyleConfig.h"
#import "TableContainerView.h"
#import <os/signpost.h>
#include <vector>

static os_log_t T3MarkdownPerformanceLog()
{
  static os_log_t log;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    log = os_log_create("com.t3tools.nitrotrial", "markdown");
  });
  return log;
}

// A port of the fork's Fabric component (ios/EnrichedMarkdown.mm) down to its render pipeline.
// Left out: the async render queue and render pacer, smooth stream pacing and arrival effects,
// block slots, task list toggles and text press events.

static UIColor *_Nullable T3ColorFromHex(id value)
{
  if (![value isKindOfClass:[NSString class]]) {
    return nil;
  }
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

static NSString *T3String(id value)
{
  return [value isKindOfClass:[NSString class]] ? value : @"";
}

static id _Nullable T3ParseJSON(NSString *json)
{
  NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
  return data != nil ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
}

/** A link icon by its path in the bundled `icons` folder; the fork's icon loader reads it as a file. */
static NSString *T3IconPath(id name)
{
  NSString *relative = T3String(name);
  if (relative.length == 0) {
    return @"";
  }
  static NSString *root;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
#ifdef SWIFTPM_MODULE_BUNDLE
    NSBundle *bundle = SWIFTPM_MODULE_BUNDLE;
#else
    NSString *path = [NSBundle.mainBundle pathForResource:@"T3Markdown_T3MarkdownCore" ofType:@"bundle"];
    NSBundle *bundle = path != nil ? [NSBundle bundleWithPath:path] : NSBundle.mainBundle;
#endif
    root = [bundle.resourcePath stringByAppendingPathComponent:@"icons"];
  });
  return root != nil ? [root stringByAppendingPathComponent:relative] : @"";
}

/** One `linkVariants` entry: `pattern` (ICU), or `url` for exactly that link. */
static LinkVariantConfig *_Nullable T3LinkVariant(id value)
{
  if (![value isKindOfClass:[NSDictionary class]]) {
    return nil;
  }
  NSDictionary *entry = value;
  NSString *pattern = T3String(entry[@"pattern"]);
  if (pattern.length == 0) {
    NSString *url = T3String(entry[@"url"]);
    if (url.length == 0) {
      return nil;
    }
    pattern = [NSString stringWithFormat:@"^%@$", [NSRegularExpression escapedPatternForString:url]];
  }
  LinkVariantConfig *variant = [[LinkVariantConfig alloc] init];
  variant.pattern = pattern;
  variant.color = T3ColorFromHex(entry[@"color"]);
  variant.underline = NO;
  variant.fontFamily = T3String(entry[@"fontFamily"]);
  NSString *icon = T3IconPath(entry[@"icon"]);
  UIColor *tint = T3ColorFromHex(entry[@"iconTint"]);
  NSDictionary *pillValue = entry[@"pill"];
  if ([pillValue isKindOfClass:[NSDictionary class]]) {
    LinkPillConfig *pill = [[LinkPillConfig alloc] init];
    pill.label = T3String(pillValue[@"label"]);
    pill.iconUri = icon;
    pill.iconTintColor = tint;
    pill.borderRadius = [pillValue[@"radius"] doubleValue];
    pill.paddingHorizontal = [pillValue[@"paddingHorizontal"] doubleValue];
    pill.paddingVertical = [pillValue[@"paddingVertical"] doubleValue];
    pill.borderWidth = 0;
    pill.borderColor = UIColor.clearColor;
    variant.pill = pill;
  } else if (icon.length > 0) {
    LinkInlineIconConfig *inlineIcon = [[LinkInlineIconConfig alloc] init];
    inlineIcon.iconUri = icon;
    inlineIcon.iconTintColor = tint;
    variant.inlineIcon = inlineIcon;
  }
  return variant;
}

static NSArray<LinkVariantConfig *> *T3LinkVariants(id value)
{
  if (![value isKindOfClass:[NSArray class]]) {
    return @[];
  }
  NSMutableArray<LinkVariantConfig *> *variants = [NSMutableArray arrayWithCapacity:[value count]];
  for (id entry in value) {
    LinkVariantConfig *variant = T3LinkVariant(entry);
    if (variant != nil) {
      [variants addObject:variant];
    }
  }
  return variants;
}

/** A parsed style JSON. Views showing the same style share it, and the configs derived from it. */
@interface T3MarkdownStyle : NSObject
@property (nonatomic, strong) StyleConfig *config;
@property (nonatomic, strong, nullable) ENRMLinkRegexConfig *inlineCodeLinkRegex;
@property (nonatomic, copy) NSDictionary<NSString *, NSString *> *labels;
/** The config with a document's link variants in front, by its links JSON. */
@property (nonatomic, strong) NSCache<NSString *, StyleConfig *> *linkConfigs;
@end

@implementation T3MarkdownStyle

+ (nullable instancetype)styleForJSON:(NSString *)json
{
  static NSCache<NSString *, T3MarkdownStyle *> *styles;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    styles = [NSCache new];
    styles.countLimit = 16;
  });
  T3MarkdownStyle *cached = [styles objectForKey:json];
  if (cached != nil) {
    return cached;
  }
  NSDictionary *style = T3ParseJSON(json);
  if (![style isKindOfClass:[NSDictionary class]]) {
    return nil;
  }
  T3MarkdownStyle *result = [[T3MarkdownStyle alloc] init];
  StyleConfig *config = [[StyleConfig alloc] init];
  NSMutableDictionary<NSString *, NSString *> *labels = [NSMutableDictionary dictionary];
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
          UIColor *color = T3ColorFromHex(hex);
          if (index != NSNotFound && color != nil) {
            [config setCodeBlockSyntaxColor:color forToken:(NSInteger)index];
          }
        }];
      }
      return;
    }
    if ([key isEqualToString:@"linkVariants"]) {
      [config setLinkVariants:T3LinkVariants(value)];
      return;
    }
    if ([key isEqualToString:@"inlineCodeLinkPattern"]) {
      NSString *pattern = T3String(value);
      result.inlineCodeLinkRegex =
          pattern.length > 0 ? [ENRMLinkRegexConfig cachedConfigWithPattern:pattern caseInsensitive:NO dotAll:NO]
                             : nil;
      return;
    }
    if ([key isEqualToString:@"labels"]) {
      if ([value isKindOfClass:[NSDictionary class]]) {
        [(NSDictionary *)value enumerateKeysAndObjectsUsingBlock:^(NSString *name, id text, BOOL *innerStop) {
          if ([text isKindOfClass:[NSString class]]) {
            labels[name] = text;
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
  result.config = config;
  result.labels = labels;
  result.linkConfigs = [NSCache new];
  result.linkConfigs.countLimit = 64;
  [styles setObject:result forKey:json];
  return result;
}

- (NSString *)label:(NSString *)name fallback:(NSString *)fallback
{
  NSString *label = _labels[name];
  return label.length > 0 ? label : fallback;
}

- (StyleConfig *)configForLinksJSON:(NSString *)linksJSON
{
  if (linksJSON.length == 0) {
    return _config;
  }
  StyleConfig *cached = [_linkConfigs objectForKey:linksJSON];
  if (cached != nil) {
    return cached;
  }
  NSArray<LinkVariantConfig *> *variants = T3LinkVariants(T3ParseJSON(linksJSON));
  StyleConfig *config = _config;
  if (variants.count > 0) {
    config = [_config copy];
    [config setLinkVariants:[variants arrayByAddingObjectsFromArray:_config.linkVariants]];
  }
  [_linkConfigs setObject:config forKey:linksJSON];
  return config;
}

@end

@interface T3NitroMarkdownView () <ENRMImageLayoutObserver, UITextViewDelegate, ENRMLinkContextMenuSource>
@end

@implementation T3NitroMarkdownView {
  ENRMMarkdownParser *_parser;
  ENRMMd4cFlags *_flags;
  T3MarkdownStyle *_style;
  NSString *_linksJSON;
  StyleConfig *_config;
  ENRMDynamicBlockProps *_dynamicBlockProps;
  ENRMLinkContextMenus *_linkMenus;
  ENRMSegmentViewRegistry *_registry;
  NSMutableArray<UIView *> *_segmentViews;
  NSMutableArray<NSNumber *> *_segmentSignatures;
  ENRMCodeBlockSegment *_pendingCodeBlockSegment;
  NSWritingDirection _layoutDirection;
  BOOL _recreateSegments;
  BOOL _needsRender;
  CGFloat _segmentLayoutWidth;
  CGFloat _segmentLayoutHeight;
  UIContentSizeCategory _segmentLayoutContentSize;
  std::vector<CGRect> _segmentFrames;
  ENRMVisibleArea *_visibleArea;
  NSArray<CALayer *> *_observedLayers;
  CGFloat _lastLaidOutHeight;
}

static void *kT3MarkdownGeometryContext = &kT3MarkdownGeometryContext;

static void T3UpdateNestedTextViewports(UIView *view, ENRMVisibleArea *area, BOOL refresh)
{
  for (UIView *subview in view.subviews) {
    if ([subview isKindOfClass:[EnrichedMarkdownInternalText class]]) {
      EnrichedMarkdownInternalText *text = (EnrichedMarkdownInternalText *)subview;
      text.visibleArea = area;
      if (refresh) {
        [text refreshAfterWindowAttach];
      } else {
        [text updateViewport];
      }
    } else if (![subview isKindOfClass:[UITextView class]]) {
      T3UpdateNestedTextViewports(subview, area, refresh);
    }
  }
}

- (instancetype)initWithFrame:(CGRect)frame
{
  if (self = [super initWithFrame:frame]) {
    _markdown = @"";
    _linksJSON = @"";
    _parser = [[ENRMMarkdownParser alloc] init];
    _flags = [ENRMMd4cFlags defaultFlags];
    _flags.admonitions = NO;
    _flags.latexMath = NO;
    _flags.preserveWindowsPaths = YES;
    _dynamicBlockProps = [[ENRMDynamicBlockProps alloc] init];
    _dynamicBlockProps.enableLinkPreview = YES;
    _linkMenus = [[ENRMLinkContextMenus alloc] init];
    __weak T3NitroMarkdownView *weakSelf = self;
    _linkMenus.onPress = ^(NSString *url, NSString *pattern, NSString *itemText) {
      [weakSelf linkMenuItem:itemText pressedForURL:url];
    };
    _visibleArea = [[ENRMVisibleArea alloc] initWithView:self onChange:^{ [weakSelf updateDrawnSegments]; }];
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
                            view.visibleArea = strongSelf->_visibleArea;
                            ENRMTapRecognizer *tap = [[ENRMTapRecognizer alloc] initWithTarget:strongSelf
                                                                                        action:@selector(textTapped:)];
                            [view.textView addGestureRecognizer:tap];
                            view.textView.delegate = strongSelf;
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
                            view.onLinkPress = ^(NSString *url) { [weakSelf emitLinkPress:url]; };
                            view.onImagePress = ^(NSString *url, NSString *altText) { [weakSelf emitImagePress:url]; };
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
                            view.onLinkPress = ^(NSString *url) { [weakSelf emitLinkPress:url]; };
                            view.onImagePress = ^(NSString *url, NSString *altText) { [weakSelf emitImagePress:url]; };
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

#pragma mark - Presses

- (void)emitLinkPress:(NSString *)url
{
  if (url.length == 0) {
    return;
  }
  if (_onLinkPress) {
    _onLinkPress(url);
    return;
  }
  NSURL *target = [NSURL URLWithString:url];
  NSString *scheme = target.scheme.lowercaseString;
  if ([scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"] || [scheme isEqualToString:@"mailto"] ||
      [scheme isEqualToString:@"tel"]) {
    [UIApplication.sharedApplication openURL:target options:@{} completionHandler:nil];
  }
}

- (void)emitImagePress:(NSString *)url
{
  if (_onImagePress && url.length > 0) {
    _onImagePress(url);
  }
}

- (void)textTapped:(ENRMTapRecognizer *)recognizer
{
  UITextView *textView = (UITextView *)recognizer.view;
  for (UIView *segment in _segmentViews) {
    if ([segment isKindOfClass:[EnrichedMarkdownInternalText class]] &&
        ((EnrichedMarkdownInternalText *)segment).textView == textView) {
      if (handleSpoilerTap(textView, recognizer, ((EnrichedMarkdownInternalText *)segment).spoilerManager)) {
        return;
      }
      break;
    }
  }
  if (ENRMHandleTapOnTextView(textView, recognizer, ^(NSString *url) { [self emitLinkPress:url]; })) {
    return;
  }
  if (_onImagePress) {
    NSDictionary<NSString *, NSString *> *image = imageAtTapLocation(textView, recognizer);
    if (image) {
      [self emitImagePress:image[@"url"]];
    }
  }
}

- (void)linkMenuItem:(NSString *)itemText pressedForURL:(NSString *)url
{
  if ([itemText isEqualToString:[_style label:@"openLink" fallback:@"Open link"]]) {
    [self emitLinkPress:url];
  } else if ([itemText isEqualToString:[_style label:@"copyLink" fallback:@"Copy link"]]) {
    UIPasteboard.generalPasteboard.string = url;
  } else {
    [self shareURL:url];
  }
}

- (void)shareURL:(NSString *)url
{
  UIViewController *presenter = self.window.rootViewController;
  while (presenter.presentedViewController != nil) {
    presenter = presenter.presentedViewController;
  }
  if (presenter == nil) {
    return;
  }
  NSURL *target = [NSURL URLWithString:url];
  UIActivityViewController *share =
      [[UIActivityViewController alloc] initWithActivityItems:@[ target ?: url ] applicationActivities:nil];
  share.popoverPresentationController.sourceView = self;
  share.popoverPresentationController.sourceRect = self.bounds;
  [presenter presentViewController:share animated:YES completion:nil];
}

- (void)updateLinkMenus
{
  ENRMLinkContextMenuEntry *entry = [[ENRMLinkContextMenuEntry alloc] init];
  entry.pattern = @"^";
  NSMutableArray<ENRMLinkContextMenuItem *> *items = [NSMutableArray array];
  for (NSArray<NSString *> *item in @[
         @[ [_style label:@"openLink" fallback:@"Open link"], @"arrow.up.right.square" ],
         @[ [_style label:@"copyLink" fallback:@"Copy link"], @"doc.on.doc" ],
         @[ [_style label:@"shareLink" fallback:@"Share link"], @"square.and.arrow.up" ]
       ]) {
    ENRMLinkContextMenuItem *menuItem = [[ENRMLinkContextMenuItem alloc] init];
    menuItem.text = item[0];
    menuItem.icon = item[1];
    [items addObject:menuItem];
  }
  entry.items = items;
  _linkMenus.entries = @[ entry ];
  _dynamicBlockProps.linkContextMenus = _linkMenus;
}

#pragma mark - UITextViewDelegate

// Taps go through textTapped:, so UIKit's own link action (opening the URL) must not run too.
- (UIAction *)textView:(UITextView *)textView
    primaryActionForTextItem:(UITextItem *)textItem
               defaultAction:(UIAction *)defaultAction API_AVAILABLE(ios(17.0))
{
  return textItem.contentType == UITextItemContentTypeLink ? nil : defaultAction;
}

- (UITextItemMenuConfiguration *)textView:(UITextView *)textView
             menuConfigurationForTextItem:(UITextItem *)textItem
                              defaultMenu:(UIMenu *)defaultMenu API_AVAILABLE(ios(17.0))
{
  return ENRMLinkMenuConfigurationForTextItem(textView, textItem, defaultMenu, _linkMenus, YES, nil);
}

- (ENRMLinkContextMenus *)linkContextMenusForTextView:(UITextView *)textView
{
  return _linkMenus;
}

- (UIMenu *)textView:(UITextView *)textView
    editMenuForTextInRange:(NSRange)range
          suggestedActions:(NSArray<UIMenuElement *> *)suggestedActions API_AVAILABLE(ios(16.0))
{
  if (_style == nil) {
    return nil;
  }
  NSString *copyLabel = [_style label:@"copy" fallback:@"Copy"];
  NSString *copyAsMarkdownLabel = [_style label:@"copyAsMarkdown" fallback:@"Copy as Markdown"];
  NSString *copyImageUrlLabel = [_style label:@"copyImageUrl" fallback:@"Copy Image URL"];
  NSString *copyImageUrlsLabel = [_style label:@"copyImageUrls" fallback:@"Copy Image URLs"];
  ENRMSelectionMenuConfig menuConfig = {
      .copyAsMarkdown = YES,
      .copyImageURL = YES,
      .copyLabel = copyLabel,
      .copyAsMarkdownLabel = copyAsMarkdownLabel,
      .copyImageUrlLabel = copyImageUrlLabel,
      .copyImageUrlsLabel = copyImageUrlsLabel,
      .copyImageUrlPluralTemplates = nil,
  };
  NSString *markdown = extractMarkdownFromAttributedString(textView.attributedText, range);
  return buildEditMenuForSelection(textView.attributedText, range, markdown, _config, suggestedActions, nil,
                                   menuConfig, nil);
}

#pragma mark - Props

- (void)setMarkdown:(NSString *)markdown
{
  if ([_markdown isEqualToString:markdown]) {
    return;
  }
  _markdown = [markdown copy];
  [self setNeedsRender];
}

- (void)setStreaming:(BOOL)streaming
{
  if (_streaming == streaming) {
    return;
  }
  _streaming = streaming;
  [self setNeedsRender];
}

- (void)applyStyleJSON:(NSString *)json
{
  T3MarkdownStyle *style = [T3MarkdownStyle styleForJSON:json];
  if (style == nil || style == _style) {
    return;
  }
  _style = style;
  [self updateLinkMenus];
  [self updateConfig];
}

- (void)applyLinksJSON:(NSString *)json
{
  if ([_linksJSON isEqualToString:json]) {
    return;
  }
  _linksJSON = [json copy];
  [self updateConfig];
}

- (void)updateConfig
{
  StyleConfig *config = [_style configForLinksJSON:_linksJSON];
  if (config == nil || config == _config) {
    return;
  }
  _config = config;
  _recreateSegments = YES;
  [self setNeedsRender];
}

#pragma mark - Rendering

- (void)setNeedsRender
{
  _needsRender = YES;
  _segmentLayoutWidth = 0;
  [self setNeedsLayout];
}

- (void)renderIfNeeded
{
  if (!_needsRender) {
    return;
  }
  _needsRender = NO;
  [self render];
}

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
  os_log_t log = T3MarkdownPerformanceLog();
  os_signpost_id_t signpost = os_signpost_id_make_with_pointer(log, (__bridge const void *)self);
  if (renderable.length > 0) {
    os_signpost_interval_begin(log, signpost, "Markdown parse");
    MarkdownASTNode *ast = [_parser parseMarkdown:renderable
                                            flags:_flags
                                            isGFM:YES
                                        linkRegex:nil
                              inlineCodeLinkRegex:_style.inlineCodeLinkRegex
                               activeBlockSlotIds:nil
                                   annotateImages:NO];
    os_signpost_interval_end(log, signpost, "Markdown parse");
    if (ast != nil) {
      os_signpost_interval_begin(log, signpost, "Markdown render segments");
      segments = ENRMRenderSegmentsFromAST(ast, _config, /*allowTrailingMargin*/ NO, /*allowFontScaling*/ YES,
                                           /*maxFontSizeMultiplier*/ 0, NSLineBreakStrategyNone,
                                           /*blockquoteContent*/ NO, /*startingTaskIndex*/ 0);
      for (ENRMRenderedSegment *segment in segments) {
        if (segment.kind == ENRMSegmentKindText && segment.textResult) {
          ENRMApplyWritingDirectionMode(segment.textResult.attributedText, ENRMWritingDirectionModeFirstStrong,
                                        _layoutDirection);
        }
      }
      os_signpost_interval_end(log, signpost, "Markdown render segments");
    }
  }

  ENRMRenderedSegment *last = segments.lastObject;
  _pendingCodeBlockSegment = _streaming && endsInsideOpenCodeFence && last.kind == ENRMSegmentKindCodeBlock
                                 ? last.codeBlockSegment
                                 : nil;

  os_signpost_interval_begin(log, signpost, "Markdown reconcile views");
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
  os_signpost_interval_end(log, signpost, "Markdown reconcile views");
  [self setNeedsLayout];
}

#pragma mark - Layout

/** Stacks the segments the way EnrichedMarkdown's computeSegmentLayoutForWidth does. */
- (CGFloat)measureSegmentsForWidth:(CGFloat)width
{
  UIContentSizeCategory contentSize = self.traitCollection.preferredContentSizeCategory;
  if (_segmentLayoutWidth == width && [_segmentLayoutContentSize isEqualToString:contentSize]) {
    return _segmentLayoutHeight;
  }

  CGFloat y = 0;
  _segmentFrames.resize(_segmentViews.count);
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
    } else if ([segment isKindOfClass:[TableContainerView class]]) {
      y += _config.tableMarginTop;
      height = [(TableContainerView *)segment measureHeight:width];
      CGFloat overhang = MAX(_config.tableHorizontalOverflow, 0);
      x = -overhang;
      segmentWidth = width + overhang * 2;
    } else if ([segment isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      y += _config.codeBlockMarginTop;
      height = [(ENRMCodeBlockContainerView *)segment measureHeight:width];
    } else if ([segment isKindOfClass:[ENRMBlockquoteContainerView class]]) {
      y += _config.blockquoteMarginTop;
      height = [(ENRMBlockquoteContainerView *)segment measureHeight:width];
    }
    _segmentFrames[index] = CGRectMake(x, y, segmentWidth, height);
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
  _segmentLayoutWidth = width;
  _segmentLayoutHeight = y;
  _segmentLayoutContentSize = contentSize;
  return y;
}

- (CGSize)measuredSizeForWidth:(CGFloat)width
{
  [self renderIfNeeded];
  if (_segmentViews.count == 0 || width <= 0) {
    return CGSizeMake(width, 0);
  }
  os_log_t log = T3MarkdownPerformanceLog();
  os_signpost_id_t signpost = os_signpost_id_make_with_pointer(log, (__bridge const void *)self);
  os_signpost_interval_begin(log, signpost, "Markdown measure");
  CGFloat height = [self measureSegmentsForWidth:width];
  os_signpost_interval_end(log, signpost, "Markdown measure");
  CGFloat scale = UIScreen.mainScreen.scale;
  return CGSizeMake(width, ceil(height * scale) / scale);
}

- (void)layoutSubviews
{
  [super layoutSubviews];
  [self renderIfNeeded];
  CGFloat previousHeight = _lastLaidOutHeight;
  _lastLaidOutHeight = self.bounds.size.height;
  if (self.bounds.size.width > 0 && _segmentViews.count > 0) {
    [self measureSegmentsForWidth:self.bounds.size.width];
    for (NSUInteger index = 0; index < _segmentViews.count; index++) {
      UIView *segment = _segmentViews[index];
      CGRect frame = _segmentFrames[index];
      if (!CGRectEqualToRect(segment.frame, frame)) {
        segment.frame = frame;
      }
    }
    // Text draws only its on-screen part and starts following scrolling when it first works that
    // out while in a window. Expanding a clipped container also reveals previously hidden tiles.
    if (self.window != nil) {
      if (self.bounds.size.height > previousHeight + 0.5 && previousHeight > 0) {
        [self refreshTextSegments];
      } else {
        [self updateDrawnSegments];
      }
    }
  }
}

- (void)didMoveToWindow
{
  [super didMoveToWindow];
  [self observeGeometry];
  if (self.window == nil) {
    return;
  }
  [self refreshTextSegments];
}

- (void)dealloc
{
  for (CALayer *layer in _observedLayers) {
    [layer removeObserver:self forKeyPath:@"position" context:kT3MarkdownGeometryContext];
    [layer removeObserver:self forKeyPath:@"bounds" context:kT3MarkdownGeometryContext];
  }
}

/// Text follows its scroll view's bounds, but a list also moves or resizes cells (e.g. expanding a
/// collapsed description) without scrolling. Observing position and bounds up to the scroll view
/// keeps the drawn tiles synced across layout changes.
- (void)observeGeometry
{
  for (CALayer *layer in _observedLayers) {
    [layer removeObserver:self forKeyPath:@"position" context:kT3MarkdownGeometryContext];
    [layer removeObserver:self forKeyPath:@"bounds" context:kT3MarkdownGeometryContext];
  }
  NSMutableArray<CALayer *> *layers = [NSMutableArray array];
  if (self.window != nil) {
    for (UIView *view = self; view != nil && ![view isKindOfClass:[UIScrollView class]]; view = view.superview) {
      [layers addObject:view.layer];
    }
  }
  _observedLayers = layers;
  for (CALayer *layer in layers) {
    [layer addObserver:self forKeyPath:@"position" options:0 context:kT3MarkdownGeometryContext];
    [layer addObserver:self forKeyPath:@"bounds" options:0 context:kT3MarkdownGeometryContext];
  }
}

- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary<NSKeyValueChangeKey, id> *)change
                       context:(void *)context
{
  if (context != kT3MarkdownGeometryContext) {
    [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
    return;
  }
  [self updateDrawnSegments];
}

- (void)updateDrawnSegments
{
  for (UIView *segment in _segmentViews) {
    if ([segment isKindOfClass:[EnrichedMarkdownInternalText class]]) {
      EnrichedMarkdownInternalText *text = (EnrichedMarkdownInternalText *)segment;
      text.visibleArea = _visibleArea;
      [text updateViewport];
    } else {
      T3UpdateNestedTextViewports(segment, _visibleArea, NO);
    }
  }
}

- (void)refreshTextSegments
{
  for (UIView *segment in _segmentViews) {
    if ([segment isKindOfClass:[EnrichedMarkdownInternalText class]]) {
      EnrichedMarkdownInternalText *text = (EnrichedMarkdownInternalText *)segment;
      text.visibleArea = _visibleArea;
      [text refreshAfterWindowAttach];
    } else {
      T3UpdateNestedTextViewports(segment, _visibleArea, YES);
    }
  }
}

#pragma mark - ENRMImageLayoutObserver

- (void)imageAttachmentDidResolveLayout
{
  _segmentLayoutWidth = 0;
  [self setNeedsLayout];
  if (self.onContentSizeInvalidated) {
    self.onContentSizeInvalidated();
  }
}

@end
