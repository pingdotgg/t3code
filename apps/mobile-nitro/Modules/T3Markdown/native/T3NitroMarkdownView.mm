#import "T3NitroMarkdownView.h"

#import "ENRMBlockSlotRevealController.h"
#import "ENRMBlockSlotSegmentView.h"
#import "ENRMBlockquoteContainerView.h"
#import "ENRMCodeBlockContainerView.h"
#import "ENRMDynamicBlockProps.h"
#import "ENRMFeatureFlags.h"
#import "ENRMImageAttachment.h"
#import "ENRMLinkContextMenus.h"
#import "ENRMLinkRegexConfig.h"
#import "ENRMListContainerView.h"
#import "ENRMMarkdownParser.h"
#import "ENRMMarkdownTextView.h"
#import "ENRMSpoilerTapUtils.h"
#import "ENRMStreamingEffects.h"
#import "ENRMStreamingPacer.h"
#import "ENRMTextInteractionUtils.h"
#import "ENRMTextRenderer.h"
#import "ENRMVisibleArea.h"
#import "EditMenuUtils.h"
#import "EnrichedMarkdownInternalText.h"
#import "LinkTapUtils.h"
#import "MarkdownASTNode.h"
#import "MarkdownExtractor.h"
#import "MarkdownASTSerializer.h"
#import "ParagraphStyleUtils.h"
#import "RenderedMarkdownSegment.h"
#import "SegmentReconciler.h"
#import "SegmentRenderer.h"
#import "SegmentViewRegistry.h"
#import "StreamingMarkdownFilter.h"
#import "StyleConfig.h"
#import "TableContainerView.h"
#import "TaskListTapUtils.h"
#if ENRICHED_MARKDOWN_MATH
#import "ENRMLatexErrorCoordinator.h"
#import "ENRMMathContainerView.h"
#endif
#if ENRICHED_MARKDOWN_VIDEO
#import "ENRMVideoContainerView.h"
#endif
#import <React/RCTUtils.h>
#import <os/signpost.h>
#include <vector>

// The pinned containers copy these caches; their rendered AST must retain document-local aliases.
@protocol T3MarkdownBlockCopyCache <NSObject>
@property (nonatomic, copy) NSString *cachedMarkdown;
@property (nonatomic, copy) NSString *cachedLinkedPlainText;
@end
@interface ENRMListContainerView (T3MarkdownBlockCopyCache) <T3MarkdownBlockCopyCache>
@end
@interface ENRMBlockquoteContainerView (T3MarkdownBlockCopyCache) <T3MarkdownBlockCopyCache>
@end

static MarkdownASTNode *T3CopyWithDestinations(MarkdownASTNode *node,
                                              NSDictionary<NSString *, NSString *> *destinations,
                                              BOOL *changed)
{
  MarkdownASTNode *copy = [[MarkdownASTNode alloc] initWithType:node.type];
  copy.content = node.content;
  copy.attributes = [node.attributes mutableCopy];
  if (node.type == MarkdownNodeTypeLink) {
    NSString *destination = destinations[node.attributes[@"url"]];
    if (destination != nil) {
      copy.attributes[@"url"] = destination;
      *changed = YES;
    }
  }
  for (MarkdownASTNode *child in node.children) {
    [copy addChild:T3CopyWithDestinations(child, destinations, changed)];
  }
  return copy;
}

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
  if (T3String(entry[@"destination"]).length > 0) {
    return nil;
  }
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

static NSDictionary<NSString *, NSString *> *T3LinkDestinations(id value)
{
  NSMutableDictionary *targets = [NSMutableDictionary dictionary];
  if ([value isKindOfClass:[NSArray class]]) {
    for (id entry in (NSArray *)value) {
      if (![entry isKindOfClass:[NSDictionary class]]) continue;
      NSString *alias = T3String(entry[@"url"]);
      NSString *destination = T3String(entry[@"destination"]);
      if (alias.length > 0 && destination.length > 0) targets[alias] = destination;
    }
  }
  return targets;
}

static BOOL T3NodeContainsListImage(MarkdownASTNode *node, BOOL withinList)
{
  withinList = withinList || node.type == MarkdownNodeTypeOrderedList || node.type == MarkdownNodeTypeUnorderedList;
  if (withinList && node.type == MarkdownNodeTypeImage) {
    return YES;
  }
  for (MarkdownASTNode *child in node.children) {
    if (T3NodeContainsListImage(child, withinList)) {
      return YES;
    }
  }
  return NO;
}

static BOOL T3SegmentsContainListImages(NSArray<ENRMRenderedSegment *> *segments)
{
  for (ENRMRenderedSegment *segment in segments) {
    MarkdownASTNode *node = segment.kind == ENRMSegmentKindList ? segment.listSegment.node
                            : segment.kind == ENRMSegmentKindBlockquote ? segment.blockquoteSegment.blockquoteNode : nil;
    if (node != nil && T3NodeContainsListImage(node, NO)) {
      return YES;
    }
  }
  return NO;
}

/** Detached, already-laid-out segment views for a non-streaming markdown document. */
@interface T3MarkdownWarmEntry : NSObject {
@public
  std::vector<CGRect> segmentFrames;
}
@property (nonatomic, copy) NSString *docKey;
@property (nonatomic, strong) NSMutableArray<UIView *> *views;
@property (nonatomic, strong) NSMutableArray<NSNumber *> *signatures;
@property (nonatomic, strong) StyleConfig *config;
@property (nonatomic, assign) CGFloat layoutWidth;
@property (nonatomic, assign) CGFloat layoutHeight;
@property (nonatomic, copy, nullable) UIContentSizeCategory layoutContentSize;
@property (nonatomic, assign) BOOL containsListImages;
@end

@implementation T3MarkdownWarmEntry
@end

static const NSUInteger kT3WarmCacheLimit = 32;
static const NSUInteger kT3TextViewPoolLimit = 6;
static const NSUInteger kT3BlockViewPoolLimit = 3;

/** A parsed style JSON. Views showing the same style share it, and the configs derived from it. */
@interface T3MarkdownStyle : NSObject
@property (nonatomic, strong) StyleConfig *config;
@property (nonatomic, strong, nullable) ENRMLinkRegexConfig *inlineCodeLinkRegex;
@property (nonatomic, copy) NSDictionary<NSString *, NSString *> *labels;
/** The config with a document's link variants in front, by its links JSON. */
@property (nonatomic, strong) NSCache<NSString *, StyleConfig *> *linkConfigs;
/** Parsed + rendered segments for non-streaming documents, keyed by linksJSON + markdown. */
@property (nonatomic, strong) NSCache<NSString *, NSArray<ENRMRenderedSegment *> *> *renderedSegments;
/** Bounded LRU of detached, already-laid-out segment view arrays for instant scrollback reuse. */
@property (nonatomic, strong) NSMutableArray<T3MarkdownWarmEntry *> *warmEntries;
/** Idle segment view pools for zero-allocation cold cell binds. */
@property (nonatomic, strong) NSMutableArray<EnrichedMarkdownInternalText *> *textViewPool;
@property (nonatomic, strong) NSMutableArray<ENRMCodeBlockContainerView *> *codeBlockPool;
@property (nonatomic, strong) NSMutableArray<TableContainerView *> *tablePool;
@property (nonatomic, strong) NSMutableArray<ENRMBlockquoteContainerView *> *blockquotePool;
@property (nonatomic, strong) NSMutableArray<ENRMListContainerView *> *listPool;
#if ENRICHED_MARKDOWN_MATH
@property (nonatomic, strong) NSMutableArray<ENRMMathContainerView *> *mathPool;
#endif
- (BOOL)hasWarmEntryForKey:(NSString *)docKey;
- (nullable T3MarkdownWarmEntry *)takeWarmEntryForKey:(NSString *)docKey;
- (void)storeWarmEntry:(T3MarkdownWarmEntry *)entry;
- (BOOL)poolsCanSupplySegments:(NSArray<ENRMRenderedSegment *> *)segments config:(StyleConfig *)config;
- (void)recycleSegmentView:(UIView *)view;
- (void)purgePools;
@end

@implementation T3MarkdownStyle

- (instancetype)init
{
  if (self = [super init]) {
    _renderedSegments = [NSCache new];
    _renderedSegments.countLimit = 128;
    _warmEntries = [NSMutableArray arrayWithCapacity:kT3WarmCacheLimit];
    _textViewPool = [NSMutableArray arrayWithCapacity:kT3TextViewPoolLimit];
    _codeBlockPool = [NSMutableArray arrayWithCapacity:kT3BlockViewPoolLimit];
    _tablePool = [NSMutableArray arrayWithCapacity:kT3BlockViewPoolLimit];
    _blockquotePool = [NSMutableArray arrayWithCapacity:kT3BlockViewPoolLimit];
    _listPool = [NSMutableArray arrayWithCapacity:kT3BlockViewPoolLimit];
#if ENRICHED_MARKDOWN_MATH
    _mathPool = [NSMutableArray arrayWithCapacity:kT3BlockViewPoolLimit];
#endif
    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(purgePools)
                                                 name:UIApplicationDidReceiveMemoryWarningNotification
                                               object:nil];
  }
  return self;
}

- (void)dealloc
{
  [[NSNotificationCenter defaultCenter] removeObserver:self];
}

- (void)purgePools
{
  [_warmEntries removeAllObjects];
  [_textViewPool removeAllObjects];
  [_codeBlockPool removeAllObjects];
  [_tablePool removeAllObjects];
  [_blockquotePool removeAllObjects];
  [_listPool removeAllObjects];
#if ENRICHED_MARKDOWN_MATH
  [_mathPool removeAllObjects];
#endif
}

- (BOOL)hasWarmEntryForKey:(NSString *)docKey
{
  for (T3MarkdownWarmEntry *entry in _warmEntries) {
    if ([entry.docKey isEqualToString:docKey]) {
      return YES;
    }
  }
  return NO;
}

- (nullable T3MarkdownWarmEntry *)takeWarmEntryForKey:(NSString *)docKey
{
  for (NSUInteger i = _warmEntries.count; i > 0; i--) {
    T3MarkdownWarmEntry *entry = _warmEntries[i - 1];
    if ([entry.docKey isEqualToString:docKey]) {
      [_warmEntries removeObjectAtIndex:i - 1];
      return entry;
    }
  }
  return nil;
}

- (BOOL)poolsCanSupplySegments:(NSArray<ENRMRenderedSegment *> *)segments config:(StyleConfig *)config
{
  NSUInteger needText = 0, needCode = 0, needTable = 0, needQuote = 0, needList = 0, needMath = 0;
  for (ENRMRenderedSegment *segment in segments) {
    switch (segment.kind) {
      case ENRMSegmentKindText: needText++; break;
      case ENRMSegmentKindCodeBlock: needCode++; break;
      case ENRMSegmentKindTable: needTable++; break;
      case ENRMSegmentKindBlockquote: needQuote++; break;
      case ENRMSegmentKindList:
        needList++;
        break;
#if ENRICHED_MARKDOWN_MATH
      case ENRMSegmentKindMath: needMath++; break;
#endif
      case ENRMSegmentKindBlockSlot:
#if ENRICHED_MARKDOWN_VIDEO
      case ENRMSegmentKindVideo:
#endif
        return NO;
      default: break;
    }
  }
#if ENRICHED_MARKDOWN_MATH
  if (_mathPool.count < needMath) {
    return NO;
  }
#else
  (void)needMath;
#endif
  if (_textViewPool.count < needText || _codeBlockPool.count < needCode || _tablePool.count < needTable ||
      _blockquotePool.count < needQuote || _listPool.count < needList) {
    return NO;
  }
  for (ENRMBlockquoteContainerView *view in _blockquotePool) {
    if (needQuote > 0 && view.config == config) {
      needQuote--;
    }
  }
  for (ENRMListContainerView *view in _listPool) {
    if (needList > 0 && view.config == config) {
      needList--;
    }
  }
  return needQuote == 0 && needList == 0;
}

- (void)storeWarmEntry:(T3MarkdownWarmEntry *)entry
{
  if (entry.docKey.length == 0 || entry.views.count == 0) {
    return;
  }
  for (NSUInteger i = _warmEntries.count; i > 0; i--) {
    if ([_warmEntries[i - 1].docKey isEqualToString:entry.docKey]) {
      [_warmEntries removeObjectAtIndex:i - 1];
      break;
    }
  }
  [_warmEntries addObject:entry];
  while (_warmEntries.count > kT3WarmCacheLimit) {
    T3MarkdownWarmEntry *evicted = _warmEntries.firstObject;
    [_warmEntries removeObjectAtIndex:0];
    for (UIView *view in evicted.views) {
      [self recycleSegmentView:view];
    }
  }
}

- (void)recycleSegmentView:(UIView *)view
{
  if ([view isKindOfClass:[EnrichedMarkdownInternalText class]]) {
    if (_textViewPool.count < kT3TextViewPoolLimit) {
      [_textViewPool addObject:(EnrichedMarkdownInternalText *)view];
    }
  } else if ([view isKindOfClass:[ENRMCodeBlockContainerView class]]) {
    if (_codeBlockPool.count < kT3BlockViewPoolLimit) {
      [_codeBlockPool addObject:(ENRMCodeBlockContainerView *)view];
    }
  } else if ([view isKindOfClass:[TableContainerView class]]) {
    if (_tablePool.count < kT3BlockViewPoolLimit) {
      [_tablePool addObject:(TableContainerView *)view];
    }
  } else if ([view isKindOfClass:[ENRMListContainerView class]]) {
    if (_listPool.count < kT3BlockViewPoolLimit) {
      [_listPool addObject:(ENRMListContainerView *)view];
    }
  } else if ([view isKindOfClass:[ENRMBlockquoteContainerView class]]) {
    if (_blockquotePool.count < kT3BlockViewPoolLimit) {
      [_blockquotePool addObject:(ENRMBlockquoteContainerView *)view];
    }
  }
#if ENRICHED_MARKDOWN_MATH
  else if ([view isKindOfClass:[ENRMMathContainerView class]]) {
    if (_mathPool.count < kT3BlockViewPoolLimit) {
      [_mathPool addObject:(ENRMMathContainerView *)view];
    }
  }
#endif
}

+ (nullable instancetype)styleForJSON:(NSString *)json
{
  static NSCache<NSString *, T3MarkdownStyle *> *styles;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    styles = [NSCache new];
    styles.countLimit = 16;
  });
  CGFloat fontScale = RCTFontSizeMultiplier();
  NSString *cacheKey = [NSString stringWithFormat:@"%.4f\x1F%@", fontScale, json];
  T3MarkdownStyle *cached = [styles objectForKey:cacheKey];
  if (cached != nil) {
    return cached;
  }
  NSDictionary *style = T3ParseJSON(json);
  if (![style isKindOfClass:[NSDictionary class]]) {
    return nil;
  }
  T3MarkdownStyle *result = [[T3MarkdownStyle alloc] init];
  StyleConfig *config = [[StyleConfig alloc] init];
  [config setFontScaleMultiplier:fontScale];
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
  [styles setObject:result forKey:cacheKey];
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
  id entries = T3ParseJSON(linksJSON);
  NSArray<LinkVariantConfig *> *variants = T3LinkVariants(entries);
  NSArray<LinkVariantConfig *> *all = [variants arrayByAddingObjectsFromArray:_config.linkVariants ?: @[]];
  NSMutableArray<LinkVariantConfig *> *mapped = [NSMutableArray array];
  NSMutableSet<NSString *> *plainAliases = [NSMutableSet set];
  if ([entries isKindOfClass:[NSArray class]]) {
    for (id entry in (NSArray *)entries) {
      if (![entry isKindOfClass:[NSDictionary class]]) continue;
      if ([entry[@"preserveLabel"] isKindOfClass:[NSNumber class]] && [entry[@"preserveLabel"] boolValue]) {
        NSString *alias = T3String(entry[@"url"]);
        if (alias.length > 0) [plainAliases addObject:alias];
      }
    }
  }
  NSDictionary<NSString *, NSString *> *destinations = T3LinkDestinations(entries);
  [destinations enumerateKeysAndObjectsUsingBlock:^(NSString *alias, NSString *destination, BOOL *stop) {
    for (LinkVariantConfig *variant in all) {
      NSRegularExpression *pattern = [NSRegularExpression regularExpressionWithPattern:variant.pattern options:0 error:nil];
      if ([pattern firstMatchInString:destination options:0 range:NSMakeRange(0, destination.length)] == nil) continue;
      LinkVariantConfig *copy = [[LinkVariantConfig alloc] init];
      copy.pattern = [NSString stringWithFormat:@"^%@$", [NSRegularExpression escapedPatternForString:alias]];
      copy.color = variant.color;
      copy.underline = variant.underline;
      copy.fontFamily = variant.fontFamily;
      copy.pill = [plainAliases containsObject:alias] ? nil : variant.pill;
      copy.inlineIcon = [plainAliases containsObject:alias] ? nil : variant.inlineIcon;
      [mapped addObject:copy];
      break;
    }
  }];
  StyleConfig *config = _config;
  if (variants.count > 0 || mapped.count > 0 || destinations.count > 0) {
    config = [_config copy];
    [config setLinkVariants:[mapped arrayByAddingObjectsFromArray:all]];
  }
  [_linkConfigs setObject:config forKey:linksJSON];
  return config;
}

/** The document's `textLinkPattern` entry: plain text the parser links, such as a `$skill` mention. */
- (nullable ENRMLinkRegexConfig *)textLinkRegexForLinksJSON:(NSString *)linksJSON
{
  // Checked on the string first: nearly every document has none, and parsed entries are not kept.
  if (linksJSON.length == 0 || ![linksJSON containsString:@"textLinkPattern"]) {
    return nil;
  }
  id entries = T3ParseJSON(linksJSON);
  if (![entries isKindOfClass:[NSArray class]]) {
    return nil;
  }
  for (id entry in (NSArray *)entries) {
    if (![entry isKindOfClass:[NSDictionary class]]) {
      continue;
    }
    NSString *pattern = T3String(entry[@"textLinkPattern"]);
    if (pattern.length > 0) {
      return [ENRMLinkRegexConfig cachedConfigWithPattern:pattern caseInsensitive:NO dotAll:NO];
    }
  }
  return nil;
}

@end

static ENRMListContainerView *T3ListViewForSegment(ENRMRenderedSegment *segment, T3MarkdownStyle *style,
                                                   StyleConfig *config, CGFloat width,
                                                   NSWritingDirection layoutDirection)
{
  ENRMListContainerView *view = nil;
  for (NSUInteger index = style.listPool.count; index > 0; index--) {
    ENRMListContainerView *candidate = style.listPool[index - 1];
    if (candidate.config == config) {
      view = candidate;
      [style.listPool removeObjectAtIndex:index - 1];
      break;
    }
  }
  // Descendant registries retain the config used to create the list.
  if (view == nil) {
    view = [[ENRMListContainerView alloc] initWithConfig:config];
  }
  ENRMSetWritingDirection(view, ENRMWritingDirectionModeFirstStrong, layoutDirection);
  view.allowFontScaling = YES;
  view.lineBreakStrategy = NSLineBreakStrategyNone;
  view.preparedOuterWidth = width;
  [view applyListSegment:segment.listSegment];
  return view;
}

static ENRMBlockquoteContainerView *T3BlockquoteViewForSegment(ENRMRenderedSegment *segment, T3MarkdownStyle *style,
                                                              StyleConfig *config, CGFloat width,
                                                              NSWritingDirection layoutDirection)
{
  ENRMBlockquoteContainerView *view = nil;
  for (NSUInteger index = style.blockquotePool.count; index > 0; index--) {
    ENRMBlockquoteContainerView *candidate = style.blockquotePool[index - 1];
    if (candidate.config == config) {
      view = candidate;
      [style.blockquotePool removeObjectAtIndex:index - 1];
      break;
    }
  }
  if (view == nil) {
    view = [[ENRMBlockquoteContainerView alloc] initWithConfig:config];
  }
  ENRMSetWritingDirection(view, ENRMWritingDirectionModeFirstStrong, layoutDirection);
  view.allowFontScaling = YES;
  view.lineBreakStrategy = NSLineBreakStrategyNone;
  view.preparedOuterWidth = width;
  [view applyBlockquoteNode:segment.blockquoteSegment.blockquoteNode
            taskIndexOffset:segment.blockquoteSegment.taskIndexOffset];
  return view;
}

@interface T3NitroMarkdownView () <ENRMImageLayoutObserver, UITextViewDelegate, ENRMLinkContextMenuSource>
+ (nullable T3MarkdownWarmEntry *)buildWarmEntryForSegments:(NSArray<ENRMRenderedSegment *> *)segments
                                                     docKey:(NSString *)docKey
                                                      style:(T3MarkdownStyle *)style
                                                     config:(StyleConfig *)config
                                                      width:(CGFloat)width
                                            layoutDirection:(NSWritingDirection)layoutDirection;
@end

@implementation T3NitroMarkdownView {
  ENRMMarkdownParser *_parser;
  ENRMMd4cFlags *_flags;
  NSString *_styleJSON;
  T3MarkdownStyle *_style;
  NSString *_linksJSON;
  NSDictionary<NSString *, NSString *> *_linkDestinations;
  NSString *_linkMenusJSON;
  // By pattern, then by item title: the id JS gave each item of a link's own menu.
  NSDictionary<NSString *, NSDictionary<NSString *, NSString *> *> *_linkMenuItemIds;
  NSString *_blockSlotsJSON;
  NSSet<NSString *> *_activeBlockSlotIds;
  NSDictionary<NSString *, NSNumber *> *_blockSlotHeights;
  ENRMBlockSlotRevealController *_blockSlotReveal;
  NSString *_lastEmittedBlockSlotsLayoutJSON;
  StyleConfig *_config;
  ENRMDynamicBlockProps *_dynamicBlockProps;
  ENRMLinkContextMenus *_linkMenus;
  ENRMSegmentViewRegistry *_registry;
  NSMutableArray<UIView *> *_segmentViews;
  NSMutableArray<NSNumber *> *_segmentSignatures;
  ENRMCodeBlockSegment *_pendingCodeBlockSegment;
  ENRMStreamingPacer *_pacer;
  NSString *_pacedMarkdown;
  BOOL _streamEnding;
#if ENRICHED_MARKDOWN_MATH
  ENRMLatexErrorCoordinator *_latexErrorCoordinator;
#endif
  NSWritingDirection _layoutDirection;
  BOOL _recreateSegments;
  BOOL _needsRender;
  NSString *_renderedDocKey;
  BOOL _renderedWasStreaming;
  CGFloat _segmentLayoutWidth;
  BOOL _renderedContainsListImages;
  CGFloat _segmentLayoutHeight;
  UIContentSizeCategory _segmentLayoutContentSize;
  std::vector<CGRect> _segmentFrames;
  ENRMVisibleArea *_visibleArea;
  NSArray<CALayer *> *_observedLayers;
  __weak UICollectionViewCell *_enclosingCell;
  __weak UIScrollView *_enclosingScrollView;
  CGFloat _lastLaidOutHeight;
  CGFloat _lastViewportScrollY;
  BOOL _viewportSettled;
  BOOL _needsSegmentViewportSync;
}

static void *kT3MarkdownGeometryContext = &kT3MarkdownGeometryContext;
static CGFloat sLastMeasuredWidth = 0;

/** In front of the cache key of a document rendered with its soft breaks kept. */
static NSString *const kT3SoftBreaksKeyMarker = @"\x1E";
/** In front of the cache key of a document rendered with its math left as source. */
static NSString *const kT3LiteralMathKeyMarker = @"\x1F";

static NSString *T3DocumentCacheKey(NSString *markdown, NSString *linksJSON)
{
  if (linksJSON.length == 0) {
    return markdown;
  }
  return [NSString stringWithFormat:@"%@\x1F%@", linksJSON, markdown];
}

// ENRMTapRecognizer is UITapGestureRecognizer, and a text view holds UIKit's own, so this view's
// recognizer is found by name. Matching by class retargeted one of UIKit's instead: a tap on a
// link then never reached textTapped:, and UIKit acted on the link by itself.
static NSString *const T3TextTapRecognizerName = @"T3MarkdownTextTap";

static void T3BindTextTapRecognizer(EnrichedMarkdownInternalText *view, id target, SEL action)
{
  for (UIGestureRecognizer *recognizer in view.textView.gestureRecognizers) {
    if ([recognizer.name isEqualToString:T3TextTapRecognizerName]) {
      [recognizer removeTarget:nil action:NULL];
      if (target != nil && action != NULL) {
        [recognizer addTarget:target action:action];
      }
      return;
    }
  }
  if (target != nil && action != NULL) {
    ENRMTapRecognizer *tap = [[ENRMTapRecognizer alloc] initWithTarget:target action:action];
    tap.name = T3TextTapRecognizerName;
    [view.textView addGestureRecognizer:tap];
  }
}

static void T3SyncTextSegmentViewport(EnrichedMarkdownInternalText *text, ENRMVisibleArea *area, BOOL forceLayout,
                                      BOOL refresh)
{
  text.visibleArea = area;
  // Prewarmed views have their frame set off-window, so layoutSubviews never ran and
  // ENRMTextViewport._contentFrame (and UITextView's canvas) can still be uninitialized.
  if (forceLayout || (text.bounds.size.width > 0 && text.textView.bounds.size.width <= 0)) {
    [text setNeedsLayout];
    [text layoutIfNeeded];
    [text.textView setNeedsLayout];
    [text.textView layoutIfNeeded];
  }
  if (refresh) {
    [text refreshAfterWindowAttach];
  } else {
    [text updateViewport];
  }
}

static void T3SyncCodeBlockViewport(ENRMCodeBlockContainerView *codeBlock, ENRMVisibleArea *area, BOOL forceLayout)
{
  BOOL needsLayout = forceLayout;
  if (!needsLayout && codeBlock.bounds.size.width > 0) {
    for (UIView *subview in codeBlock.subviews) {
      if ([subview isKindOfClass:[UIScrollView class]]) {
        if (subview.bounds.size.width <= 0) {
          needsLayout = YES;
        }
        break;
      }
    }
  }
  if (needsLayout) {
    [codeBlock setNeedsLayout];
    [codeBlock layoutIfNeeded];
    for (UIView *subview in codeBlock.subviews) {
      if ([subview isKindOfClass:[UIScrollView class]]) {
        for (UIView *content in subview.subviews) {
          [content setNeedsLayout];
          [content layoutIfNeeded];
        }
        break;
      }
    }
  }
  [codeBlock updateViewportInVisibleArea:area];
}

static void T3UpdateNestedViewports(UIView *view, ENRMVisibleArea *area, BOOL forceLayout, BOOL refresh)
{
  if ([view isKindOfClass:[ENRMCodeBlockContainerView class]]) {
    T3SyncCodeBlockViewport((ENRMCodeBlockContainerView *)view, area, forceLayout);
    return;
  }
  if (forceLayout && [view isKindOfClass:[ENRMContainerNodeView class]]) {
    [view setNeedsLayout];
    [view layoutIfNeeded];
  }
  for (UIView *subview in view.subviews) {
    if ([subview isKindOfClass:[EnrichedMarkdownInternalText class]]) {
      T3SyncTextSegmentViewport((EnrichedMarkdownInternalText *)subview, area, forceLayout, refresh);
    } else if ([subview isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      T3SyncCodeBlockViewport((ENRMCodeBlockContainerView *)subview, area, forceLayout);
    } else if (![subview isKindOfClass:[UITextView class]]) {
      T3UpdateNestedViewports(subview, area, forceLayout, refresh);
    }
  }
}

- (instancetype)initWithFrame:(CGRect)frame
{
  if (self = [super initWithFrame:frame]) {
    _markdown = @"";
    _linksJSON = @"";
    _linkMenusJSON = @"";
    _linkMenuItemIds = @{};
    _blockSlotsJSON = @"";
    _parser = [[ENRMMarkdownParser alloc] init];
    _flags = [ENRMMd4cFlags defaultFlags];
    _flags.admonitions = NO;
#if ENRICHED_MARKDOWN_MATH
    _flags.latexMath = YES;
#else
    _flags.latexMath = NO;
#endif
    _flags.preserveWindowsPaths = YES;
    _dynamicBlockProps = [[ENRMDynamicBlockProps alloc] init];
    _dynamicBlockProps.enableLinkPreview = YES;
    _linkMenus = [[ENRMLinkContextMenus alloc] init];
    __weak T3NitroMarkdownView *weakSelf = self;
    _linkMenus.onPress = ^(NSString *url, NSString *pattern, NSString *itemText) {
      [weakSelf linkMenuItem:itemText pressedForURL:url pattern:pattern];
    };
    _visibleArea = [[ENRMVisibleArea alloc] initWithView:self onChange:^{ [weakSelf updateDrawnSegmentsFromScroll]; }];
    _segmentViews = [NSMutableArray array];
    _segmentSignatures = [NSMutableArray array];
    _layoutDirection = UIApplication.sharedApplication.userInterfaceLayoutDirection ==
                               UIUserInterfaceLayoutDirectionRightToLeft
                           ? NSWritingDirectionRightToLeft
                           : NSWritingDirectionLeftToRight;
    self.backgroundColor = UIColor.clearColor;
    [self configureRegistry];
    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(contentSizeCategoryDidChange:)
                                                 name:UIContentSizeCategoryDidChangeNotification
                                               object:nil];
  }
  return self;
}

- (BOOL)fadesArrivals
{
  return _streaming && !ENRMShouldReduceMotion();
}

- (void)animateBlockViewIfNeeded:(UIView *)view
{
  if (![self fadesArrivals]) {
    return;
  }
  view.alpha = 0.0;
  [UIView animateWithDuration:0.20 animations:^{ view.alpha = 1.0; }];
}

- (void)configureStreamingEffectsOfTextSegment:(EnrichedMarkdownInternalText *)view
{
  ENRMMarkdownTextView *textView = (ENRMMarkdownTextView *)view.textView;
  if (_streaming || _streamEnding) {
    [textView.streamingEffects configureType:ENRMStreamingEffectFade
                                    duration:0.20
                                      length:0
                                  startColor:nil
                                    endColor:nil];
  } else {
    [textView.streamingEffects reset];
  }
  [textView streamingEffectsChanged];
}

- (void)animateTextView:(EnrichedMarkdownInternalText *)view fromTailStart:(NSUInteger)tailStart
{
  if (!_streaming && !_streamEnding) {
    return;
  }
  ENRMMarkdownTextView *textView = (ENRMMarkdownTextView *)view.textView;
  ENRMStreamingEffects *effects = textView.streamingEffects;
  CFTimeInterval now = CACurrentMediaTime();
  NSString *text = textView.textStorage.string;
  [effects noteArrivalIn:text from:tailStart to:text.length at:now];
  if (_streamEnding) {
    [effects finishAt:now];
  }
  [textView streamingEffectsChanged];
}

- (void)finishStreamingAnimations
{
  [_blockSlotReveal cancel];
  if (_blockSlotReveal != nil) {
    [_blockSlotReveal applyToSegments:_segmentViews slotViews:@[]];
  }
  CFTimeInterval now = CACurrentMediaTime();
  for (UIView *segment in _segmentViews) {
    if ([segment isKindOfClass:[EnrichedMarkdownInternalText class]]) {
      ENRMMarkdownTextView *textView = (ENRMMarkdownTextView *)((EnrichedMarkdownInternalText *)segment).textView;
      [textView.streamingEffects finishAt:now];
      [textView streamingEffectsChanged];
    } else if ([segment isKindOfClass:[TableContainerView class]]) {
      [(TableContainerView *)segment finishRowFade];
      [segment.layer removeAllAnimations];
      segment.alpha = 1.0;
    } else {
      [segment.layer removeAllAnimations];
      segment.alpha = 1.0;
    }
  }
}

- (void)stepBlockSlotReveal
{
  if (_blockSlotReveal != nil) {
    [_blockSlotReveal applyToSegments:_segmentViews slotViews:@[]];
  }
  _segmentLayoutWidth = 0;
  [self setNeedsLayout];
  if (self.onContentSizeInvalidated) {
    self.onContentSizeInvalidated();
  }
}

- (void)contentSizeCategoryDidChange:(NSNotification *)notification
{
  if (_styleJSON.length == 0) {
    return;
  }
  T3MarkdownStyle *previous = _style;
  [self applyStyleJSON:_styleJSON];
  if (_style != previous && self.onContentSizeInvalidated) {
    self.onContentSizeInvalidated();
  }
}

- (BOOL)toggleTaskAtIndex:(NSInteger)index checked:(BOOL)checked text:(NSString *)text
{
  if (_streaming || _pacedMarkdown != nil || _needsRender) {
    return NO;
  }
  NSString *updated = toggleTaskListItemAtIndexWithFlags(_markdown, index, checked, _flags, YES);
  if ([updated isEqualToString:_markdown]) {
    return NO;
  }
  _markdown = updated;
  // The target changes state after this callback; its old document must not keep that view.
  _renderedDocKey = nil;
  [self setNeedsRender];
  [self renderIfNeeded];
  [self emitTaskListItemPress:index checked:checked text:text];
  if (self.onContentSizeInvalidated) {
    self.onContentSizeInvalidated();
  }
  return YES;
}

- (void)resolveBlockCopyDestinations:(id<T3MarkdownBlockCopyCache>)container
{
  NSString *markdown = container.cachedMarkdown;
  if (_linkDestinations.count == 0 ||
      (![markdown containsString:@"t3-video:"] && ![markdown containsString:@"t3-file:"])) return;
  ENRMMd4cFlags *copyFlags = [_flags copy];
  // The serializer already escaped literal path backslashes for CommonMark.
  copyFlags.preserveWindowsPaths = NO;
  MarkdownASTNode *parsed = [_parser parseMarkdown:markdown flags:copyFlags isGFM:YES];
  BOOL changed = NO;
  MarkdownASTNode *copy = T3CopyWithDestinations(parsed, _linkDestinations, &changed);
  if (changed) {
    container.cachedMarkdown = markdownFromASTNode(copy);
    container.cachedLinkedPlainText = plainTextWithMarkdownLinksFromASTNode(copy);
  }
}

- (void)configureNestedContainer:(ENRMContainerNodeView *)container
{
  __weak T3NitroMarkdownView *weakSelf = self;
  for (UIView *view in ENRMDescendantSegmentViews(@[ container ])) {
    if ([view isKindOfClass:ENRMListContainerView.class] || [view isKindOfClass:ENRMBlockquoteContainerView.class]) {
      [self resolveBlockCopyDestinations:(id<T3MarkdownBlockCopyCache>)view];
    }
    if ([view conformsToProtocol:@protocol(ENRMNestedSegmentHost)]) {
      id<ENRMNestedSegmentHost> host = (id<ENRMNestedSegmentHost>)view;
      host.dynamicProps = _dynamicBlockProps;
      host.selectionMenuDelegate = self;
      host.onLinkPress = ^(NSString *url) { [weakSelf emitLinkPress:url]; };
      host.onImagePress = ^(NSString *url, NSString *altText) { [weakSelf emitImagePress:url]; };
      host.onCopyPress = ^(NSString *code, NSString *language) { UIPasteboard.generalPasteboard.string = code; };
      host.onTaskListItemPress = ^BOOL(NSInteger index, BOOL checked, NSString *text) {
        return [weakSelf toggleTaskAtIndex:index checked:checked text:text];
      };
    } else if ([view isKindOfClass:[TableContainerView class]]) {
      ((TableContainerView *)view).dynamicProps = _dynamicBlockProps;
    } else if ([view isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      ((ENRMCodeBlockContainerView *)view).dynamicProps = _dynamicBlockProps;
    }
#if ENRICHED_MARKDOWN_MATH
    else if ([view isKindOfClass:[ENRMMathContainerView class]]) {
      ((ENRMMathContainerView *)view).dynamicProps = _dynamicBlockProps;
    }
#endif
#if ENRICHED_MARKDOWN_VIDEO
    else if ([view isKindOfClass:[ENRMVideoContainerView class]]) {
      ((ENRMVideoContainerView *)view).dynamicProps = _dynamicBlockProps;
    }
#endif
  }
}

- (void)attachSegmentView:(UIView *)view
{
  __weak T3NitroMarkdownView *weakSelf = self;
  if ([view isKindOfClass:[EnrichedMarkdownInternalText class]]) {
    EnrichedMarkdownInternalText *text = (EnrichedMarkdownInternalText *)view;
    if (text.config != _config) {
      text.config = _config;
    }
    text.visibleArea = _visibleArea;
    text.textView.delegate = self;
    T3BindTextTapRecognizer(text, self, @selector(textTapped:));
    [self configureStreamingEffectsOfTextSegment:text];
  } else if ([view isKindOfClass:[TableContainerView class]]) {
    TableContainerView *table = (TableContainerView *)view;
    if (table.config != _config) {
      table.config = _config;
    }
    table.dynamicProps = _dynamicBlockProps;
    table.onLinkPress = ^(NSString *url) { [weakSelf emitLinkPress:url]; };
    table.onImagePress = ^(NSString *url, NSString *altText) { [weakSelf emitImagePress:url]; };
  } else if ([view isKindOfClass:[ENRMCodeBlockContainerView class]]) {
    ENRMCodeBlockContainerView *codeBlock = (ENRMCodeBlockContainerView *)view;
    if (codeBlock.config != _config) {
      codeBlock.config = _config;
    }
    codeBlock.dynamicProps = _dynamicBlockProps;
    codeBlock.onCopyPress = ^(NSString *code, NSString *language) {
      UIPasteboard.generalPasteboard.string = code;
    };
    [codeBlock updateViewportInVisibleArea:_visibleArea];
  } else if ([view isKindOfClass:[ENRMContainerNodeView class]]) {
    ENRMContainerNodeView *container = (ENRMContainerNodeView *)view;
    if (container.config != _config) {
      container.config = _config;
    }
    [self configureNestedContainer:container];
  }
#if ENRICHED_MARKDOWN_MATH
  else if ([view isKindOfClass:[ENRMMathContainerView class]]) {
    ENRMMathContainerView *math = (ENRMMathContainerView *)view;
    if (math.config != _config) {
      math.config = _config;
    }
    math.dynamicProps = _dynamicBlockProps;
  }
#endif
#if ENRICHED_MARKDOWN_VIDEO
  else if ([view isKindOfClass:[ENRMVideoContainerView class]]) {
    ENRMVideoContainerView *video = (ENRMVideoContainerView *)view;
    if (video.config != _config) {
      video.config = _config;
    }
    video.dynamicProps = _dynamicBlockProps;
  }
#endif
}

- (void)detachSegmentView:(UIView *)view
{
  [view removeFromSuperview];
  if ([view isKindOfClass:[EnrichedMarkdownInternalText class]]) {
    EnrichedMarkdownInternalText *text = (EnrichedMarkdownInternalText *)view;
    text.visibleArea = nil;
    text.textView.delegate = nil;
    T3BindTextTapRecognizer(text, nil, NULL);
    ENRMMarkdownTextView *textView = (ENRMMarkdownTextView *)text.textView;
    [textView.streamingEffects reset];
    [textView streamingEffectsChanged];
  } else if ([view isKindOfClass:[TableContainerView class]]) {
    TableContainerView *table = (TableContainerView *)view;
    table.onLinkPress = nil;
    table.onImagePress = nil;
  } else if ([view isKindOfClass:[ENRMCodeBlockContainerView class]]) {
    ENRMCodeBlockContainerView *codeBlock = (ENRMCodeBlockContainerView *)view;
    codeBlock.onCopyPress = nil;
  } else if ([view isKindOfClass:[ENRMContainerNodeView class]]) {
    for (UIView *child in ENRMDescendantSegmentViews(@[ view ])) {
      if ([child conformsToProtocol:@protocol(ENRMNestedSegmentHost)]) {
        id<ENRMNestedSegmentHost> host = (id<ENRMNestedSegmentHost>)child;
        host.selectionMenuDelegate = nil;
        host.onLinkPress = nil;
        host.onImagePress = nil;
        host.onCopyPress = nil;
        host.onTaskListItemPress = nil;
      }
    }
  }
#if ENRICHED_MARKDOWN_MATH
  else if ([view isKindOfClass:[ENRMMathContainerView class]]) {
    ENRMMathContainerView *math = (ENRMMathContainerView *)view;
    math.onLatexError = nil;
  }
#endif
}

- (void)stashCurrentSegmentsInWarmCache
{
  if (_style == nil || _renderedWasStreaming || _activeBlockSlotIds.count > 0 || _renderedDocKey.length == 0 ||
      _segmentViews.count == 0 || _segmentLayoutWidth <= 0) {
    return;
  }
  for (UIView *view in _segmentViews) {
    if ([view isKindOfClass:[ENRMBlockSlotSegmentView class]]) {
      return;
    }
#if ENRICHED_MARKDOWN_VIDEO
    if ([view isKindOfClass:[ENRMVideoContainerView class]]) {
      return;
    }
#endif
  }
  T3MarkdownWarmEntry *entry = [[T3MarkdownWarmEntry alloc] init];
  entry.docKey = _renderedDocKey;
  entry.views = _segmentViews;
  entry.signatures = _segmentSignatures;
  entry.config = _config;
  entry.layoutWidth = _segmentLayoutWidth;
  entry.containsListImages = _renderedContainsListImages;
  entry.layoutHeight = _segmentLayoutHeight;
  entry.layoutContentSize = _segmentLayoutContentSize;
  entry->segmentFrames = _segmentFrames;
  for (UIView *view in _segmentViews) {
    [self detachSegmentView:view];
  }
  [_style storeWarmEntry:entry];
  _segmentViews = [NSMutableArray array];
  _segmentSignatures = [NSMutableArray array];
  _segmentFrames.clear();
  _renderedDocKey = nil;
  _segmentLayoutWidth = 0;
  _segmentLayoutHeight = 0;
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
                            EnrichedMarkdownInternalText *view = nil;
                            if (strongSelf->_style.textViewPool.count > 0) {
                              view = strongSelf->_style.textViewPool.lastObject;
                              [strongSelf->_style.textViewPool removeLastObject];
                            } else {
                              view = [[EnrichedMarkdownInternalText alloc] initWithConfig:strongSelf->_config];
                            }
                            [strongSelf attachSegmentView:view];
                            CGFloat preparedWidth =
                                strongSelf.bounds.size.width > 0 ? strongSelf.bounds.size.width : sLastMeasuredWidth;
                            if (preparedWidth > 0) {
                              [view prepareForWidth:preparedWidth];
                            }
                            [strongSelf configureTextView:view withResult:segment.textResult];
                            [strongSelf animateTextView:view fromTailStart:0];
                            return view;
                          }
                          updateView:^(UIView *view, ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            if (strongSelf == nil) {
                              return;
                            }
                            EnrichedMarkdownInternalText *text = (EnrichedMarkdownInternalText *)view;
                            NSUInteger tailStart = text.textView.textStorage.length;
                            text.config = strongSelf->_config;
                            [strongSelf configureTextView:text withResult:segment.textResult];
                            [strongSelf animateTextView:text fromTailStart:tailStart];
                          }]];

  [handlers addObject:[ENRMSegmentViewHandler handlerWithKind:ENRMSegmentKindTable
                          matchesView:^BOOL(UIView *view, ENRMRenderedSegment *segment) {
                            return [view isKindOfClass:[TableContainerView class]];
                          }
                          createView:^UIView *(ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            TableContainerView *view = nil;
                            if (strongSelf->_style.tablePool.count > 0) {
                              view = strongSelf->_style.tablePool.lastObject;
                              [strongSelf->_style.tablePool removeLastObject];
                            } else {
                              view = [[TableContainerView alloc] initWithConfig:strongSelf->_config];
                              view.allowFontScaling = YES;
                              view.enableLinkPreview = YES;
                              ENRMSetWritingDirection(view, ENRMWritingDirectionModeFirstStrong,
                                                      strongSelf->_layoutDirection);
                            }
                            [strongSelf attachSegmentView:view];
                            [view applyTableNode:segment.tableSegment.tableNode];
                            [strongSelf animateBlockViewIfNeeded:view];
                            return view;
                          }
                          updateView:^(UIView *view, ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            TableContainerView *table = (TableContainerView *)view;
                            NSUInteger previousRows = table.rowCount;
                            NSArray<NSNumber *> *previousWidths = table.shownColumnWidths;
                            if (strongSelf != nil) {
                              table.config = strongSelf->_config;
                            }
                            [table applyTableNode:segment.tableSegment.tableNode];
                            if (strongSelf != nil && [strongSelf fadesArrivals]) {
                              [table animateNewRowsFromPreviousCount:previousRows duration:0.20];
                              [table animateColumnWidthsFrom:previousWidths duration:0.25];
                            }
                          }]];

#if ENRICHED_MARKDOWN_MATH
  [handlers addObject:[ENRMSegmentViewHandler handlerWithKind:ENRMSegmentKindMath
                          matchesView:^BOOL(UIView *view, ENRMRenderedSegment *segment) {
                            return [view isKindOfClass:[ENRMMathContainerView class]];
                          }
                          createView:^UIView *(ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            ENRMMathContainerView *view = nil;
                            if (strongSelf->_style.mathPool.count > 0) {
                              view = strongSelf->_style.mathPool.lastObject;
                              [strongSelf->_style.mathPool removeLastObject];
                            } else {
                              view = [[ENRMMathContainerView alloc] initWithConfig:strongSelf->_config];
                            }
                            [strongSelf attachSegmentView:view];
                            [view applyLatex:((ENRMMathSegment *)segment.mathSegment).latex];
                            [strongSelf animateBlockViewIfNeeded:view];
                            return view;
                          }
                          updateView:^(UIView *view, ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            ENRMMathContainerView *math = (ENRMMathContainerView *)view;
                            if (strongSelf != nil) {
                              math.config = strongSelf->_config;
                            }
                            [math applyLatex:((ENRMMathSegment *)segment.mathSegment).latex];
                          }]];
#endif

  [handlers addObject:[ENRMSegmentViewHandler handlerWithKind:ENRMSegmentKindCodeBlock
                          matchesView:^BOOL(UIView *view, ENRMRenderedSegment *segment) {
                            return [view isKindOfClass:[ENRMCodeBlockContainerView class]];
                          }
                          createView:^UIView *(ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            ENRMCodeBlockContainerView *view = nil;
                            if (strongSelf->_style.codeBlockPool.count > 0) {
                              view = strongSelf->_style.codeBlockPool.lastObject;
                              [strongSelf->_style.codeBlockPool removeLastObject];
                            } else {
                              view = [[ENRMCodeBlockContainerView alloc] initWithConfig:strongSelf->_config];
                            }
                            [strongSelf attachSegmentView:view];
                            view.pending = segment.codeBlockSegment == strongSelf->_pendingCodeBlockSegment;
                            [view applyCodeBlockNode:segment.codeBlockSegment.codeBlockNode];
                            [strongSelf animateBlockViewIfNeeded:view];
                            return view;
                          }
                          updateView:^(UIView *view, ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            ENRMCodeBlockContainerView *codeBlock = (ENRMCodeBlockContainerView *)view;
                            if (strongSelf != nil) {
                              codeBlock.config = strongSelf->_config;
                            }
                            codeBlock.pending =
                                strongSelf != nil && segment.codeBlockSegment == strongSelf->_pendingCodeBlockSegment;
                            [codeBlock applyCodeBlockNode:segment.codeBlockSegment.codeBlockNode];
                          }]];

  [handlers addObject:[ENRMSegmentViewHandler handlerWithKind:ENRMSegmentKindList
                          matchesView:^BOOL(UIView *view, ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *host = weakSelf;
                            return [view isKindOfClass:[ENRMListContainerView class]] &&
                                   ((ENRMListContainerView *)view).config == host->_config;
                          }
                          createView:^UIView *(ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *host = weakSelf;
                            CGFloat width = host.bounds.size.width > 0 ? host.bounds.size.width : sLastMeasuredWidth;
                            ENRMListContainerView *view = T3ListViewForSegment(segment, host->_style, host->_config,
                                                                               width, host->_layoutDirection);
                            [host attachSegmentView:view];
                            [host animateBlockViewIfNeeded:view];
                            return view;
                          }
                          updateView:^(UIView *view, ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *host = weakSelf;
                            ENRMListContainerView *list = (ENRMListContainerView *)view;
                            [list applyListSegment:segment.listSegment];
                            [host configureNestedContainer:list];
                          }]];

  [handlers addObject:[ENRMSegmentViewHandler handlerWithKind:ENRMSegmentKindBlockquote
                          matchesView:^BOOL(UIView *view, ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *host = weakSelf;
                            return [view isKindOfClass:[ENRMBlockquoteContainerView class]] &&
                                   ((ENRMBlockquoteContainerView *)view).config == host->_config;
                          }
                          createView:^UIView *(ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *host = weakSelf;
                            CGFloat width = host.bounds.size.width > 0 ? host.bounds.size.width : sLastMeasuredWidth;
                            ENRMBlockquoteContainerView *view = T3BlockquoteViewForSegment(
                                segment, host->_style, host->_config, width, host->_layoutDirection);
                            [host attachSegmentView:view];
                            [host animateBlockViewIfNeeded:view];
                            return view;
                          }
                          updateView:^(UIView *view, ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *host = weakSelf;
                            ENRMBlockquoteContainerView *quote = (ENRMBlockquoteContainerView *)view;
                            [quote applyBlockquoteNode:segment.blockquoteSegment.blockquoteNode
                                       taskIndexOffset:segment.blockquoteSegment.taskIndexOffset];
                            [host configureNestedContainer:quote];
                          }]];

  [handlers addObject:[ENRMSegmentViewHandler handlerWithKind:ENRMSegmentKindBlockSlot
                          matchesView:^BOOL(UIView *view, ENRMRenderedSegment *segment) {
                            return [view isKindOfClass:[ENRMBlockSlotSegmentView class]];
                          }
                          createView:^UIView *(ENRMRenderedSegment *segment) {
                            ENRMBlockSlotSegmentView *view = [[ENRMBlockSlotSegmentView alloc] init];
                            view.slotId = segment.blockSlotSegment.slotId;
                            view.kind = segment.blockSlotSegment.kind;
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            if (strongSelf != nil) {
                              view.slotHeight = strongSelf->_blockSlotHeights[view.slotId].doubleValue;
                            }
                            return view;
                          }
                          updateView:^(UIView *view, ENRMRenderedSegment *segment) {
                            ENRMBlockSlotSegmentView *slotView = (ENRMBlockSlotSegmentView *)view;
                            slotView.slotId = segment.blockSlotSegment.slotId;
                            slotView.kind = segment.blockSlotSegment.kind;
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            if (strongSelf != nil) {
                              slotView.slotHeight = strongSelf->_blockSlotHeights[slotView.slotId].doubleValue;
                            }
                          }]];

#if ENRICHED_MARKDOWN_VIDEO
  [handlers addObject:[ENRMSegmentViewHandler handlerWithKind:ENRMSegmentKindVideo
                          matchesView:^BOOL(UIView *view, ENRMRenderedSegment *segment) {
                            return [view isKindOfClass:[ENRMVideoContainerView class]];
                          }
                          createView:^UIView *(ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            ENRMVideoContainerView *view =
                                [[ENRMVideoContainerView alloc] initWithConfig:strongSelf->_config];
                            [strongSelf attachSegmentView:view];
                            [view applyVideoNode:segment.videoSegment.videoNode];
                            [strongSelf animateBlockViewIfNeeded:view];
                            return view;
                          }
                          updateView:^(UIView *view, ENRMRenderedSegment *segment) {
                            T3NitroMarkdownView *strongSelf = weakSelf;
                            ENRMVideoContainerView *videoView = (ENRMVideoContainerView *)view;
                            if (strongSelf != nil) {
                              videoView.config = strongSelf->_config;
                            }
                            [videoView applyVideoNode:segment.videoSegment.videoNode];
                            [videoView reapplyStyle];
                          }]];
#endif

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

- (NSString *)linkDestination:(NSString *)url
{
  return _linkDestinations[url] ?: url;
}

- (void)emitLinkPress:(NSString *)url
{
  if (url.length == 0) {
    return;
  }
  if (_onLinkPress) {
    _onLinkPress(url);
    return;
  }
  NSURL *target = [NSURL URLWithString:[self linkDestination:url]];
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

- (void)emitTaskListItemPress:(NSInteger)index checked:(BOOL)checked text:(NSString *)text
{
  if (_onTaskListItemPress) {
    _onTaskListItemPress(index, checked, text ?: @"");
  }
}

- (void)textTapped:(ENRMTapRecognizer *)recognizer
{
  UITextView *textView = (UITextView *)recognizer.view;
  if (!_streaming &&
      handleTaskListTapWithSharedLogicWithFlags(
          textView, recognizer, &self->_markdown, self->_config, self->_flags, YES,
          ^(NSInteger index, BOOL checked, NSString *itemText) {
            [self emitTaskListItemPress:index checked:checked text:itemText];
          },
          ^(NSString *updatedMarkdown) {
            self->_markdown = [updatedMarkdown copy];
            [self setNeedsRender];
            [self renderIfNeeded];
            if (self.onContentSizeInvalidated) {
              self.onContentSizeInvalidated();
            }
          })) {
    return;
  }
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

- (void)linkMenuItem:(NSString *)itemText pressedForURL:(NSString *)url pattern:(NSString *)pattern
{
  NSDictionary<NSString *, NSString *> *itemIds = _linkMenuItemIds[pattern];
  if (itemIds != nil) {
    NSString *itemId = itemIds[itemText];
    if (itemId != nil && _onLinkMenuAction) {
      _onLinkMenuAction(url, itemId);
    }
    return;
  }
  if ([itemText isEqualToString:[_style label:@"openLink" fallback:@"Open link"]]) {
    [self emitLinkPress:url];
  } else if ([itemText isEqualToString:[_style label:@"copyLink" fallback:@"Copy link"]]) {
    UIPasteboard.generalPasteboard.string = [self linkDestination:url];
  } else {
    [self shareURL:url];
  }
}

- (void)shareURL:(NSString *)url
{
  url = [self linkDestination:url];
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

- (void)applyLinkMenusJSON:(NSString *)json
{
  if ([_linkMenusJSON isEqualToString:json]) {
    return;
  }
  _linkMenusJSON = [json copy];
  [self updateLinkMenus];
}

/** A link's own menu from `linkMenusJson` first, then Open, Copy and Share for every other link. */
- (void)updateLinkMenus
{
  NSMutableArray<ENRMLinkContextMenuEntry *> *entries = [NSMutableArray array];
  NSMutableDictionary<NSString *, NSDictionary<NSString *, NSString *> *> *itemIds = [NSMutableDictionary dictionary];
  id custom = _linkMenusJSON.length > 0 ? T3ParseJSON(_linkMenusJSON) : nil;
  if ([custom isKindOfClass:[NSArray class]]) {
    for (id value in (NSArray *)custom) {
      if (![value isKindOfClass:[NSDictionary class]]) {
        continue;
      }
      NSString *url = T3String(value[@"url"]);
      NSArray *itemValues = value[@"items"];
      if (url.length == 0 || ![itemValues isKindOfClass:[NSArray class]]) {
        continue;
      }
      NSMutableArray<ENRMLinkContextMenuItem *> *items = [NSMutableArray array];
      NSMutableDictionary<NSString *, NSString *> *ids = [NSMutableDictionary dictionary];
      for (id itemValue in itemValues) {
        if (![itemValue isKindOfClass:[NSDictionary class]]) {
          continue;
        }
        NSString *itemId = T3String(itemValue[@"id"]);
        NSString *label = T3String(itemValue[@"label"]);
        if (itemId.length == 0 || label.length == 0) {
          continue;
        }
        ENRMLinkContextMenuItem *menuItem = [[ENRMLinkContextMenuItem alloc] init];
        menuItem.text = label;
        menuItem.icon = T3String(itemValue[@"icon"]) ?: @"";
        menuItem.disabled = [itemValue[@"disabled"] boolValue];
        [items addObject:menuItem];
        ids[label] = itemId;
      }
      if (items.count == 0) {
        continue;
      }
      NSMutableArray<NSString *> *urls = [NSMutableArray arrayWithObject:url];
      [_linkDestinations enumerateKeysAndObjectsUsingBlock:^(NSString *alias, NSString *destination, BOOL *stop) {
        if ([destination isEqualToString:url]) [urls addObject:alias];
      }];
      for (NSString *menuURL in urls) {
        ENRMLinkContextMenuEntry *entry = [[ENRMLinkContextMenuEntry alloc] init];
        entry.pattern = [NSString stringWithFormat:@"^%@$", [NSRegularExpression escapedPatternForString:menuURL]];
        entry.items = items;
        [entries addObject:entry];
        itemIds[entry.pattern] = ids;
      }
    }
  }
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
  [entries addObject:entry];
  _linkMenuItemIds = itemIds;
  _linkMenus.entries = entries;
  _dynamicBlockProps.linkContextMenus = _linkMenus;
}

#pragma mark - UITextViewDelegate

// No `primaryActionForTextItem:` here, as in the fork's own views: a nil primary action makes UIKit
// present the link's menu on a tap. A tap is textTapped:'s; only a long press opens the menu.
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
  NSAttributedString *selection = textView.attributedText;
  if (_linkDestinations.count > 0) {
    NSMutableAttributedString *canonical = [selection mutableCopy];
    [selection enumerateAttribute:NSLinkAttributeName inRange:range options:0 usingBlock:^(id value, NSRange linkRange, BOOL *stop) {
      NSString *alias = [value isKindOfClass:[NSURL class]] ? [value absoluteString] : T3String(value);
      NSString *destination = alias.length > 0 ? self->_linkDestinations[alias] : nil;
      if (destination != nil) {
        [canonical addAttribute:NSLinkAttributeName value:destination range:linkRange];
      }
    }];
    selection = canonical;
  }
  NSString *markdown = extractMarkdownFromAttributedString(selection, range);
  return buildEditMenuForSelection(selection, range, markdown, _config, suggestedActions, nil,
                                   menuConfig, nil);
}

#pragma mark - Props

- (ENRMStreamingPacer *)ensurePacer
{
  if (_pacer == nil) {
    __weak T3NitroMarkdownView *weakSelf = self;
    _pacer = [[ENRMStreamingPacer alloc]
        initWithReveal:^(NSString *markdown) {
          T3NitroMarkdownView *strongSelf = weakSelf;
          if (strongSelf == nil) {
            return;
          }
          strongSelf->_pacedMarkdown = [markdown copy];
          [strongSelf setNeedsRender];
          [strongSelf renderIfNeeded];
          if (strongSelf.onContentSizeInvalidated) {
            strongSelf.onContentSizeInvalidated();
          }
        }
        done:^{
          T3NitroMarkdownView *strongSelf = weakSelf;
          if (strongSelf == nil) {
            return;
          }
          strongSelf->_streamEnding = YES;
          strongSelf->_pacedMarkdown = nil;
          [strongSelf finishStreamingAnimations];
          [strongSelf setNeedsRender];
          [strongSelf renderIfNeeded];
          strongSelf->_streamEnding = NO;
          if (strongSelf.onContentSizeInvalidated) {
            strongSelf.onContentSizeInvalidated();
          }
        }];
  }
  return _pacer;
}

- (void)setMarkdown:(NSString *)markdown
{
  if ([_markdown isEqualToString:markdown]) {
    return;
  }
  BOOL wasStreaming = _streaming;
  _markdown = [markdown copy];
  if (wasStreaming) {
    ENRMStreamingPacer *pacer = [self ensurePacer];
    [pacer updateMarkdown:_markdown streaming:YES smooth:!ENRMShouldReduceMotion()];
    _pacedMarkdown = [pacer.markdownToRender copy];
  } else if (_pacer != nil) {
    [_pacer reset];
    _pacedMarkdown = nil;
    _streamEnding = NO;
  }
  [self setNeedsRender];
}

- (void)setPreserveSoftBreaks:(BOOL)preserveSoftBreaks
{
  if (_preserveSoftBreaks == preserveSoftBreaks) {
    return;
  }
  _preserveSoftBreaks = preserveSoftBreaks;
  _flags.hardSoftBreaks = preserveSoftBreaks;
  _recreateSegments = YES;
  [self setNeedsRender];
  if (self.onContentSizeInvalidated) {
    self.onContentSizeInvalidated();
  }
}

- (void)setLiteralMath:(BOOL)literalMath
{
  if (_literalMath == literalMath) {
    return;
  }
  _literalMath = literalMath;
#if ENRICHED_MARKDOWN_MATH
  _flags.latexMath = !literalMath;
  _recreateSegments = YES;
  [self setNeedsRender];
  if (self.onContentSizeInvalidated) {
    self.onContentSizeInvalidated();
  }
#endif
}

- (void)setStreaming:(BOOL)streaming
{
  if (_streaming == streaming) {
    return;
  }
  _streaming = streaming;
  if (streaming) {
    ENRMStreamingPacer *pacer = [self ensurePacer];
    [pacer updateMarkdown:_markdown streaming:YES smooth:!ENRMShouldReduceMotion()];
    _pacedMarkdown = [pacer.markdownToRender copy];
    for (UIView *segment in _segmentViews) {
      if ([segment isKindOfClass:[EnrichedMarkdownInternalText class]]) {
        [self configureStreamingEffectsOfTextSegment:(EnrichedMarkdownInternalText *)segment];
      }
    }
  } else {
    if (_pacer != nil) {
      BOOL endedNow = [_pacer updateMarkdown:_markdown streaming:NO smooth:!ENRMShouldReduceMotion()];
      if (endedNow) {
        _pacedMarkdown = nil;
        _streamEnding = YES;
        [self finishStreamingAnimations];
      } else {
        _pacedMarkdown = [_pacer.markdownToRender copy];
      }
    } else {
      [self finishStreamingAnimations];
    }
  }
  [self setNeedsRender];
}

- (void)applyBlockSlotsJSON:(NSString *)json
{
  NSString *nextJSON = json ?: @"";
  if ([_blockSlotsJSON isEqualToString:nextJSON]) {
    return;
  }
  _blockSlotsJSON = [nextJSON copy];
  NSMutableSet<NSString *> *ids = [NSMutableSet set];
  NSMutableDictionary<NSString *, NSNumber *> *heights = [NSMutableDictionary dictionary];
  if (_blockSlotsJSON.length > 0) {
    id parsed = T3ParseJSON(_blockSlotsJSON);
    if ([parsed isKindOfClass:[NSDictionary class]]) {
      [(NSDictionary *)parsed enumerateKeysAndObjectsUsingBlock:^(id key, id value, BOOL *stop) {
        if ([key isKindOfClass:[NSString class]] && [value isKindOfClass:[NSNumber class]]) {
          [ids addObject:key];
          heights[key] = value;
        }
      }];
    }
  }
  BOOL idsChanged = ![ids isEqualToSet:(_activeBlockSlotIds ?: [NSSet set])];
  _activeBlockSlotIds = ids.count > 0 ? [ids copy] : nil;
  _blockSlotHeights = heights.count > 0 ? [heights copy] : nil;
  if (_activeBlockSlotIds.count > 0 && _blockSlotReveal == nil) {
    __weak T3NitroMarkdownView *weakSelf = self;
    _blockSlotReveal = [[ENRMBlockSlotRevealController alloc] initWithFrameHandler:^{
      [weakSelf stepBlockSlotReveal];
    }];
  }
  if (_blockSlotReveal != nil) {
    [_blockSlotReveal keepSlotIds:_activeBlockSlotIds ?: [NSSet set]];
  }
  if (idsChanged) {
    [self setNeedsRender];
  } else if (_segmentViews.count > 0) {
    ENRMApplyBlockSlotHeights(_segmentViews, _blockSlotHeights ?: @{});
    [_blockSlotReveal noteHeights:_blockSlotHeights ?: @{} inSegments:_segmentViews reveal:[self fadesArrivals]];
    [_blockSlotReveal applyToSegments:_segmentViews slotViews:@[]];
    _segmentLayoutWidth = 0;
    [self setNeedsLayout];
  }
}

- (void)applyStyleJSON:(NSString *)json
{
  _styleJSON = [json copy];
  T3MarkdownStyle *style = [T3MarkdownStyle styleForJSON:json];
  if (style == nil || style == _style) {
    return;
  }
  if (_style != nil) {
    // Theme/typography changed: old views carry the previous style's fonts and colors.
    [self stashCurrentSegmentsInWarmCache];
    _recreateSegments = YES;
  }
  _style = style;
  _dynamicBlockProps.copyLabel = [_style label:@"copy" fallback:@"Copy"];
  _dynamicBlockProps.copyAsMarkdownLabel = [_style label:@"copyAsMarkdown" fallback:@"Copy as Markdown"];
  [self updateLinkMenus];
  [self updateConfig];
}

- (void)applyLinksJSON:(NSString *)json
{
  if ([_linksJSON isEqualToString:json]) {
    return;
  }
  _linksJSON = [json copy];
  _linkDestinations = T3LinkDestinations(T3ParseJSON(json));
  [self updateLinkMenus];
  [self updateConfig];
}

- (void)updateConfig
{
  StyleConfig *config = [_style configForLinksJSON:_linksJSON];
  if (config == nil || config == _config) {
    return;
  }
  _config = config;
  if (_segmentViews.count > 0) _recreateSegments = YES;
  [self setNeedsRender];
}

#pragma mark - Rendering

- (void)setNeedsRender
{
  _needsRender = YES;
  _lastLaidOutHeight = 0;
  _viewportSettled = NO;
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
  _dynamicBlockProps.enableTaskListItemToggle = !_streaming && _pacedMarkdown == nil;
  if (_config == nil) {
    return;
  }
  os_log_t log = T3MarkdownPerformanceLog();
  os_signpost_id_t signpost = os_signpost_id_make_with_pointer(log, (__bridge const void *)self);

  NSString *sourceMarkdown = (_streaming || _pacedMarkdown != nil) ? (_pacedMarkdown ?: _markdown) : _markdown;
  NSString *docKey = (!_streaming && _pacedMarkdown == nil && _activeBlockSlotIds.count == 0)
                         ? T3DocumentCacheKey(sourceMarkdown, _linksJSON)
                         : nil;
  // The same text parses differently with soft breaks kept or math left as source, so each is
  // cached apart, under markers no other key starts with: a document that itself starts with one
  // is not cached.
  if (docKey != nil) {
    if ([docKey hasPrefix:kT3SoftBreaksKeyMarker] || [docKey hasPrefix:kT3LiteralMathKeyMarker]) {
      docKey = nil;
    } else {
      if (_literalMath) {
        docKey = [kT3LiteralMathKeyMarker stringByAppendingString:docKey];
      }
      if (_preserveSoftBreaks) {
        docKey = [kT3SoftBreaksKeyMarker stringByAppendingString:docKey];
      }
    }
  }

  // Fast path 1: same document already rendered in this view.
  if (docKey != nil && !_recreateSegments && !_renderedWasStreaming &&
      [_renderedDocKey isEqualToString:docKey] && _segmentViews.count > 0) {
    return;
  }

  // Fast path 2: warm segment-view tree for this exact non-streaming document (scrollback).
  if (docKey != nil && !_recreateSegments) {
    T3MarkdownWarmEntry *warm = [_style takeWarmEntryForKey:docKey];
    if (warm != nil) {
      [self stashCurrentSegmentsInWarmCache];
      for (UIView *view in _segmentViews) {
        [self detachSegmentView:view];
        [_style recycleSegmentView:view];
      }
      _segmentViews = warm.views;
      _segmentSignatures = warm.signatures;
      _segmentFrames = warm->segmentFrames;
      // Detached list images can resolve without reaching this host's layout observer.
      _segmentLayoutWidth = warm.containsListImages ? 0 : warm.layoutWidth;
      _renderedContainsListImages = warm.containsListImages;
      _segmentLayoutHeight = warm.layoutHeight;
      _segmentLayoutContentSize = warm.layoutContentSize;
      _pendingCodeBlockSegment = nil;
      _renderedDocKey = docKey;
      _renderedWasStreaming = NO;
      for (UIView *view in _segmentViews) {
        [self attachSegmentView:view];
        [self addSubview:view];
        [view setNeedsLayout];
      }
      _needsSegmentViewportSync = YES;
      [self setNeedsLayout];
      return;
    }
  }

  BOOL endsInsideOpenCodeFence = NO;
  NSString *renderable = (_streaming || _pacedMarkdown != nil)
                             ? ENRMRenderableMarkdownForStreaming(
                                   sourceMarkdown, _flags, ENRMTableStreamingModeProgressive,
                                   ENRMCodeBlockStreamingModeProgressive, ENRMMediaStreamingModeProgressive,
                                   /*tables*/ YES, &endsInsideOpenCodeFence, NULL)
                             : sourceMarkdown;

  NSArray<ENRMRenderedSegment *> *segments = nil;
  if (docKey != nil && renderable.length > 0) {
    segments = [_style.renderedSegments objectForKey:docKey];
  }
  if (segments == nil) {
    segments = @[];
    if (renderable.length > 0) {
      os_signpost_interval_begin(log, signpost, "Markdown parse");
      MarkdownASTNode *ast = [_parser parseMarkdown:renderable
                                              flags:_flags
                                              isGFM:YES
                                          linkRegex:[_style textLinkRegexForLinksJSON:_linksJSON]
                                inlineCodeLinkRegex:_style.inlineCodeLinkRegex
                                 activeBlockSlotIds:_activeBlockSlotIds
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
    if (docKey != nil && segments.count > 0) {
      [_style.renderedSegments setObject:segments forKey:docKey];
    }
  }

  // Only stash current views into warm cache when idle pools can supply the incoming segments
  // without allocating brand new UITextViews; otherwise reuse the attached views in place.
  if (!_recreateSegments && !_renderedWasStreaming && _renderedDocKey.length > 0 &&
      (docKey == nil || ![_renderedDocKey isEqualToString:docKey]) && _segmentLayoutWidth > 0 &&
      [_style poolsCanSupplySegments:segments config:_config]) {
    [self stashCurrentSegmentsInWarmCache];
  }

  _segmentLayoutWidth = 0;
  _renderedContainsListImages = T3SegmentsContainListImages(segments);

  ENRMRenderedSegment *last = segments.lastObject;
  _pendingCodeBlockSegment =
      (_streaming || _pacedMarkdown != nil) && endsInsideOpenCodeFence && last.kind == ENRMSegmentKindCodeBlock
          ? last.codeBlockSegment
          : nil;

  const BOOL reset = _recreateSegments;
  os_signpost_interval_begin(log, signpost, "Markdown reconcile views");
  ENRMSegmentReconciliationResult *result = [ENRMSegmentReconciler reconcileCurrentViews:_segmentViews
      currentSignatures:_segmentSignatures
      renderedSegments:segments
      reset:reset
      createView:^UIView *(ENRMRenderedSegment *segment) { return [self->_registry createViewForSegment:segment]; }
      updateView:^(UIView *view, ENRMRenderedSegment *segment) {
        [self->_registry updateView:view withSegment:segment];
      }
      attachView:^(UIView *view) { [self addSubview:view]; }
      removeView:^(UIView *view) {
        [self detachSegmentView:view];
        if (!reset) {
          [self->_style recycleSegmentView:view];
        }
      }
      matchesKind:^BOOL(UIView *view, ENRMRenderedSegment *segment) {
        return [self->_registry view:view matchesSegment:segment];
      }];
  _recreateSegments = NO;
  _segmentViews = result.views;
  _segmentSignatures = result.signatures;
  _renderedDocKey = docKey;
  _renderedWasStreaming = _streaming || _pacedMarkdown != nil;
  _streamEnding = NO;

  if (_blockSlotHeights.count > 0) {
    ENRMApplyBlockSlotHeights(_segmentViews, _blockSlotHeights);
    [_blockSlotReveal noteHeights:_blockSlotHeights inSegments:_segmentViews reveal:[self fadesArrivals]];
    [_blockSlotReveal applyToSegments:_segmentViews slotViews:@[]];
  }

  // A just-closed block keeps its view without an update; its pending state still changes.
  NSArray<UIView *> *descendants = ENRMDescendantSegmentViews(_segmentViews);
  UIView *pending =
      (_streaming || _pacedMarkdown != nil) && endsInsideOpenCodeFence ? descendants.lastObject : nil;
  for (UIView *segment in descendants) {
    if ([segment isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      ((ENRMCodeBlockContainerView *)segment).pending = segment == pending;
    }
  }
  os_signpost_interval_end(log, signpost, "Markdown reconcile views");
  _needsSegmentViewportSync = YES;
  [self setNeedsLayout];
}

#pragma mark - Layout

/** Stacks the segments the way EnrichedMarkdown's computeSegmentLayoutForWidth does. */
- (CGFloat)measureSegmentsForWidth:(CGFloat)width
{
  if (width > 0) {
    sLastMeasuredWidth = width;
  }
  UIContentSizeCategory contentSize = self.traitCollection.preferredContentSizeCategory;
  if (_segmentLayoutWidth > 0 && fabs(_segmentLayoutWidth - width) < 0.5 &&
      [_segmentLayoutContentSize isEqualToString:contentSize]) {
    return _segmentLayoutHeight;
  }

  CGFloat y = 0;
  _segmentFrames.resize(_segmentViews.count);
  NSMutableArray<NSDictionary *> *slotLayout = _onBlockSlotsLayout != nil ? [NSMutableArray array] : nil;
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
    }
#if ENRICHED_MARKDOWN_MATH
    else if ([segment isKindOfClass:[ENRMMathContainerView class]]) {
      y += _config.mathMarginTop;
      height = [(ENRMMathContainerView *)segment measureHeight:width];
    }
#endif
    else if ([segment isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      y += _config.codeBlockMarginTop;
      height = [(ENRMCodeBlockContainerView *)segment measureHeight:width];
    } else if ([segment isKindOfClass:[ENRMListContainerView class]]) {
      y += _config.listStyleMarginTop;
      height = [(ENRMListContainerView *)segment measureHeight:width];
    } else if ([segment isKindOfClass:[ENRMBlockquoteContainerView class]]) {
      y += _config.blockquoteMarginTop;
      height = [(ENRMBlockquoteContainerView *)segment measureHeight:width];
    } else if ([segment isKindOfClass:[ENRMBlockSlotSegmentView class]]) {
      ENRMBlockSlotSegmentView *slotView = (ENRMBlockSlotSegmentView *)segment;
      y += ENRMBlockSlotMarginTop(slotView.kind, _config);
      CGFloat reserved = [slotView measureHeight:width];
      height = slotView.revealedHeight > 0 ? slotView.revealedHeight : reserved;
      if (slotLayout != nil && slotView.slotId.length > 0) {
        [slotLayout addObject:@{@"id" : slotView.slotId, @"y" : @(y), @"height" : @(height)}];
      }
    }
#if ENRICHED_MARKDOWN_VIDEO
    else if ([segment isKindOfClass:[ENRMVideoContainerView class]]) {
      y += _config.videoMarginTop;
      height = [(ENRMVideoContainerView *)segment measureHeight:width];
    }
#endif
    _segmentFrames[index] = CGRectMake(x, y, segmentWidth, height);
    y += height;
    if (!addBottomMargin) {
      continue;
    }
    if ([segment isKindOfClass:[TableContainerView class]]) {
      y += _config.tableMarginBottom;
    }
#if ENRICHED_MARKDOWN_MATH
    else if ([segment isKindOfClass:[ENRMMathContainerView class]]) {
      y += _config.mathMarginBottom;
    }
#endif
    else if ([segment isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      y += _config.codeBlockMarginBottom;
    } else if ([segment isKindOfClass:[ENRMListContainerView class]]) {
      y += _config.listStyleMarginBottom;
    } else if ([segment isKindOfClass:[ENRMBlockquoteContainerView class]]) {
      y += _config.blockquoteMarginBottom;
    } else if ([segment isKindOfClass:[ENRMBlockSlotSegmentView class]]) {
      y += ENRMBlockSlotMarginBottom(((ENRMBlockSlotSegmentView *)segment).kind, _config);
    }
#if ENRICHED_MARKDOWN_VIDEO
    else if ([segment isKindOfClass:[ENRMVideoContainerView class]]) {
      y += _config.videoMarginBottom;
    }
#endif
  }
  if (slotLayout != nil) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:slotLayout options:0 error:nil];
    NSString *json = data != nil ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : @"[]";
    if (![_lastEmittedBlockSlotsLayoutJSON isEqualToString:json]) {
      _lastEmittedBlockSlotsLayoutJSON = json;
      if (_onBlockSlotsLayout != nil) {
        _onBlockSlotsLayout(json);
      }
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

- (CGFloat)contentWidthForWidth:(CGFloat)width
{
  [self renderIfNeeded];
  if (_segmentViews.count == 0 || width <= 0) {
    return width;
  }
  CGFloat height = [self measureSegmentsForWidth:width];
  CGFloat widest = 0;
  for (UIView *segment in _segmentViews) {
    // Only text knows a width narrower than the one it was offered.
    if (![segment isKindOfClass:[EnrichedMarkdownInternalText class]]) {
      return width;
    }
    UITextView *textView = ((EnrichedMarkdownInternalText *)segment).textView;
    CGRect used = [textView.layoutManager usedRectForTextContainer:textView.textContainer];
    UIEdgeInsets inset = textView.textContainerInset;
    widest = MAX(widest, CGRectGetMaxX(used) + inset.left + inset.right);
  }
  CGFloat scale = UIScreen.mainScreen.scale;
  CGFloat hugged = MIN(width, ceil(widest * scale) / scale + 1);
  // The used rect leaves out paragraph indents, so text may wrap again in the narrower width. The
  // caller sized the view for `width`; keep that width unless the text is exactly as tall here.
  if (hugged < width && fabs([self measureSegmentsForWidth:hugged] - height) > 0.5) {
    return width;
  }
  return hugged;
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
      } else if (_needsSegmentViewportSync) {
        [segment setNeedsLayout];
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
    _viewportSettled = NO;
    return;
  }
  _needsSegmentViewportSync = YES;
  [self updateDrawnSegments];
}

- (void)dealloc
{
  [_pacer reset];
  [_blockSlotReveal cancel];
  [[NSNotificationCenter defaultCenter] removeObserver:self];
  for (CALayer *layer in _observedLayers) {
    [layer removeObserver:self forKeyPath:@"position" context:kT3MarkdownGeometryContext];
    [layer removeObserver:self forKeyPath:@"bounds" context:kT3MarkdownGeometryContext];
    [layer removeObserver:self forKeyPath:@"hidden" context:kT3MarkdownGeometryContext];
  }
  if (NSThread.isMainThread) {
    [self stashCurrentSegmentsInWarmCache];
  }
}

/// Text follows its scroll view's bounds, but a list also moves or resizes cells (e.g. expanding a
/// collapsed description) without scrolling. Observing position, bounds and hidden up to the scroll
/// view keeps the drawn tiles synced across layout and cell-recycle visibility changes.
- (void)observeGeometry
{
  NSMutableArray<CALayer *> *layers = [NSMutableArray array];
  UICollectionViewCell *foundCell = nil;
  UIScrollView *foundScrollView = nil;
  if (self.window != nil) {
    for (UIView *view = self; view != nil; view = view.superview) {
      if ([view isKindOfClass:[UIScrollView class]]) {
        foundScrollView = (UIScrollView *)view;
        break;
      }
      if (foundCell == nil && [view isKindOfClass:[UICollectionViewCell class]]) {
        foundCell = (UICollectionViewCell *)view;
      }
      [layers addObject:view.layer];
    }
  }
  _enclosingCell = foundCell;
  _enclosingScrollView = foundScrollView;
  if ([_observedLayers isEqualToArray:layers]) {
    return;
  }
  for (CALayer *layer in _observedLayers) {
    [layer removeObserver:self forKeyPath:@"position" context:kT3MarkdownGeometryContext];
    [layer removeObserver:self forKeyPath:@"bounds" context:kT3MarkdownGeometryContext];
    [layer removeObserver:self forKeyPath:@"hidden" context:kT3MarkdownGeometryContext];
  }
  _observedLayers = layers;
  for (CALayer *layer in layers) {
    [layer addObserver:self forKeyPath:@"position" options:0 context:kT3MarkdownGeometryContext];
    [layer addObserver:self forKeyPath:@"bounds" options:0 context:kT3MarkdownGeometryContext];
    [layer addObserver:self forKeyPath:@"hidden" options:0 context:kT3MarkdownGeometryContext];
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
  if (self.window == nil || self.hidden || _enclosingCell.hidden) {
    _viewportSettled = NO;
    return;
  }
  [self updateDrawnSegments];
}

/// Throttled scroll KVO callback: ENRMVisibleAreaMargin is 600 pt and tiles step every 256 pt,
/// so skipping updates under 96 pt of scroll avoids 120 Hz KVO matrix work while keeping tiles warm.
- (void)updateDrawnSegmentsFromScroll
{
  if (self.window == nil || self.hidden || _enclosingCell.hidden) {
    _viewportSettled = NO;
    return;
  }
  UIScrollView *scrollView = _enclosingScrollView;
  if (_viewportSettled && !_needsSegmentViewportSync && scrollView != nil) {
    CGFloat scrollY = scrollView.contentOffset.y;
    if (fabs(scrollY - _lastViewportScrollY) < 96.0) {
      return;
    }
  }
  [self updateDrawnSegments];
}

- (void)updateDrawnSegments
{
  if (self.window == nil || _segmentViews.count == 0) {
    return;
  }
  if (self.hidden || _enclosingCell.hidden) {
    _viewportSettled = NO;
    return;
  }
  const BOOL forceLayout = _needsSegmentViewportSync;
  if (self.bounds.size.width > 0) {
    _needsSegmentViewportSync = NO;
  }
  if (_enclosingScrollView != nil) {
    _lastViewportScrollY = _enclosingScrollView.contentOffset.y;
    _viewportSettled = (self.bounds.size.width > 0);
  }
  for (UIView *segment in _segmentViews) {
    if ([segment isKindOfClass:[EnrichedMarkdownInternalText class]]) {
      T3SyncTextSegmentViewport((EnrichedMarkdownInternalText *)segment, _visibleArea, forceLayout, NO);
    } else if ([segment isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      T3SyncCodeBlockViewport((ENRMCodeBlockContainerView *)segment, _visibleArea, forceLayout);
    } else {
      T3UpdateNestedViewports(segment, _visibleArea, forceLayout, NO);
    }
  }
}

- (void)refreshTextSegments
{
  if (self.window == nil || _segmentViews.count == 0) {
    return;
  }
  if (self.hidden || _enclosingCell.hidden) {
    _viewportSettled = NO;
    return;
  }
  const BOOL forceLayout = _needsSegmentViewportSync;
  if (self.bounds.size.width > 0) {
    _needsSegmentViewportSync = NO;
  }
  if (_enclosingScrollView != nil) {
    _lastViewportScrollY = _enclosingScrollView.contentOffset.y;
    _viewportSettled = (self.bounds.size.width > 0);
  }
  for (UIView *segment in _segmentViews) {
    if ([segment isKindOfClass:[EnrichedMarkdownInternalText class]]) {
      T3SyncTextSegmentViewport((EnrichedMarkdownInternalText *)segment, _visibleArea, forceLayout, YES);
    } else if ([segment isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      T3SyncCodeBlockViewport((ENRMCodeBlockContainerView *)segment, _visibleArea, forceLayout);
    } else {
      T3UpdateNestedViewports(segment, _visibleArea, forceLayout, YES);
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

#pragma mark - Prewarming

static NSMutableSet<NSString *> *sPrewarmInFlightKeys;
static NSMutableArray<NSDictionary *> *sIdleWarmQueue;
static BOOL sIdleWarmScheduled = NO;

static void T3RunIdleWarmStep(void)
{
  if (sIdleWarmQueue.count == 0) {
    sIdleWarmScheduled = NO;
    return;
  }
  NSDictionary *task = sIdleWarmQueue.firstObject;
  BOOL (^check)(void) = task[@"isIdle"];
  if (check != nil && !check()) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(120 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
      T3RunIdleWarmStep();
    });
    return;
  }
  [sIdleWarmQueue removeObjectAtIndex:0];
  T3MarkdownStyle *taskStyle = task[@"style"];
  StyleConfig *taskConfig = task[@"config"];
  NSString *taskDocKey = task[@"docKey"];
  NSArray<ENRMRenderedSegment *> *taskSegments = task[@"segments"];
  CGFloat taskWidth = [task[@"width"] doubleValue];
  if (taskWidth <= 0) {
    taskWidth = sLastMeasuredWidth > 0 ? sLastMeasuredWidth : (UIScreen.mainScreen.bounds.size.width - 32.0);
  }
  NSWritingDirection taskDir = (NSWritingDirection)[task[@"layoutDirection"] integerValue];
  [sPrewarmInFlightKeys removeObject:taskDocKey];

  if (![taskStyle hasWarmEntryForKey:taskDocKey] && taskWidth > 0 && taskSegments.count > 0) {
    T3MarkdownWarmEntry *entry = [T3NitroMarkdownView buildWarmEntryForSegments:taskSegments
                                                                         docKey:taskDocKey
                                                                          style:taskStyle
                                                                         config:taskConfig
                                                                          width:taskWidth
                                                                layoutDirection:taskDir];
    if (entry != nil) {
      [taskStyle storeWarmEntry:entry];
    }
  }

  if (sIdleWarmQueue.count > 0) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(8 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
      T3RunIdleWarmStep();
    });
  } else {
    sIdleWarmScheduled = NO;
  }
}

+ (void)prewarmMarkdown:(NSString *)markdown
              styleJSON:(NSString *)styleJSON
              linksJSON:(NSString *)linksJSON
                  width:(CGFloat)width
                 isIdle:(BOOL (^)(void))isIdle
{
  if (markdown.length == 0 || styleJSON.length == 0) {
    return;
  }
  T3MarkdownStyle *style = [T3MarkdownStyle styleForJSON:styleJSON];
  if (style == nil) {
    return;
  }
  NSString *safeLinks = linksJSON ?: @"";
  NSString *docKey = T3DocumentCacheKey(markdown, safeLinks);
  if ([docKey hasPrefix:kT3SoftBreaksKeyMarker] || [docKey hasPrefix:kT3LiteralMathKeyMarker] ||
      [style hasWarmEntryForKey:docKey]) {
    return;
  }

  static dispatch_queue_t parseQueue;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    sPrewarmInFlightKeys = [NSMutableSet set];
    sIdleWarmQueue = [NSMutableArray array];
    dispatch_queue_attr_t attr =
        dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0);
    parseQueue = dispatch_queue_create("com.t3tools.t3markdown.prewarm", attr);
  });

  if ([sPrewarmInFlightKeys containsObject:docKey]) {
    return;
  }
  [sPrewarmInFlightKeys addObject:docKey];

  StyleConfig *config = [style configForLinksJSON:safeLinks];
  if (config == nil) {
    [sPrewarmInFlightKeys removeObject:docKey];
    return;
  }
  ENRMLinkRegexConfig *inlineCodeLinkRegex = style.inlineCodeLinkRegex;
  ENRMLinkRegexConfig *textLinkRegex = [style textLinkRegexForLinksJSON:safeLinks];
  NSWritingDirection layoutDirection =
      UIApplication.sharedApplication.userInterfaceLayoutDirection == UIUserInterfaceLayoutDirectionRightToLeft
          ? NSWritingDirectionRightToLeft
          : NSWritingDirectionLeftToRight;
  BOOL (^idleCheck)(void) = [isIdle copy];

  void (^enqueueIdleWarm)(NSArray<ENRMRenderedSegment *> *) = ^(NSArray<ENRMRenderedSegment *> *segments) {
    if (segments.count == 0 || [style hasWarmEntryForKey:docKey]) {
      [sPrewarmInFlightKeys removeObject:docKey];
      return;
    }
    if (sIdleWarmQueue.count >= kT3WarmCacheLimit) {
      NSDictionary *dropped = sIdleWarmQueue.firstObject;
      [sIdleWarmQueue removeObjectAtIndex:0];
      [sPrewarmInFlightKeys removeObject:dropped[@"docKey"]];
    }
    [sIdleWarmQueue addObject:@{
      @"style" : style,
      @"config" : config,
      @"docKey" : docKey,
      @"segments" : segments,
      @"width" : @(width),
      @"layoutDirection" : @(layoutDirection),
      @"isIdle" : idleCheck,
    }];
    if (!sIdleWarmScheduled) {
      sIdleWarmScheduled = YES;
      dispatch_async(dispatch_get_main_queue(), ^{
        T3RunIdleWarmStep();
      });
    }
  };

  NSArray<ENRMRenderedSegment *> *cachedSegments = [style.renderedSegments objectForKey:docKey];
  if (cachedSegments != nil) {
    enqueueIdleWarm(cachedSegments);
    return;
  }

  NSString *mdCopy = [markdown copy];
  dispatch_async(parseQueue, ^{
    NSArray<ENRMRenderedSegment *> *segments = nil;
    @autoreleasepool {
      segments = [style.renderedSegments objectForKey:docKey];
      if (segments == nil) {
        static ENRMMarkdownParser *bgParser;
        static ENRMMd4cFlags *bgFlags;
        static dispatch_once_t bgOnce;
        dispatch_once(&bgOnce, ^{
          bgParser = [[ENRMMarkdownParser alloc] init];
          bgFlags = [ENRMMd4cFlags defaultFlags];
          bgFlags.admonitions = NO;
#if ENRICHED_MARKDOWN_MATH
          bgFlags.latexMath = YES;
#else
          bgFlags.latexMath = NO;
#endif
          bgFlags.preserveWindowsPaths = YES;
        });
        MarkdownASTNode *ast = [bgParser parseMarkdown:mdCopy
                                                 flags:bgFlags
                                                 isGFM:YES
                                             linkRegex:textLinkRegex
                                   inlineCodeLinkRegex:inlineCodeLinkRegex
                                    activeBlockSlotIds:nil
                                        annotateImages:NO];
        if (ast != nil) {
          segments = ENRMRenderSegmentsFromAST(ast, config, /*allowTrailingMargin*/ NO, /*allowFontScaling*/ YES,
                                               /*maxFontSizeMultiplier*/ 0, NSLineBreakStrategyNone,
                                               /*blockquoteContent*/ NO, /*startingTaskIndex*/ 0);
          for (ENRMRenderedSegment *segment in segments) {
            if (segment.kind == ENRMSegmentKindText && segment.textResult) {
              ENRMApplyWritingDirectionMode(segment.textResult.attributedText, ENRMWritingDirectionModeFirstStrong,
                                            layoutDirection);
            }
          }
          if (segments.count > 0) {
            [style.renderedSegments setObject:segments forKey:docKey];
          }
        }
      }
    }
    dispatch_async(dispatch_get_main_queue(), ^{
      enqueueIdleWarm(segments ?: @[]);
    });
  });
}

+ (nullable T3MarkdownWarmEntry *)buildWarmEntryForSegments:(NSArray<ENRMRenderedSegment *> *)segments
                                                     docKey:(NSString *)docKey
                                                      style:(T3MarkdownStyle *)style
                                                     config:(StyleConfig *)config
                                                      width:(CGFloat)width
                                            layoutDirection:(NSWritingDirection)layoutDirection
{
  NSMutableArray<UIView *> *views = [NSMutableArray arrayWithCapacity:segments.count];
  NSMutableArray<NSNumber *> *signatures = [NSMutableArray arrayWithCapacity:segments.count];
  for (ENRMRenderedSegment *segment in segments) {
    UIView *view = nil;
    if (segment.kind == ENRMSegmentKindText && segment.textResult.attributedText != nil) {
      EnrichedMarkdownInternalText *textView = nil;
      if (style.textViewPool.count > 0) {
        textView = style.textViewPool.lastObject;
        [style.textViewPool removeLastObject];
        textView.config = config;
      } else {
        textView = [[EnrichedMarkdownInternalText alloc] initWithConfig:config];
      }
      textView.allowTrailingMargin = NO;
      textView.lastElementMarginBottom = segment.textResult.lastElementMarginBottom;
      textView.accessibilityInfo = segment.textResult.accessibilityInfo;
      textView.textView.selectable = YES;
      if (width > 0) {
        [textView prepareForWidth:width];
      }
      [textView applyAttributedText:segment.textResult.attributedText context:segment.textResult.context];
      textView.renderedRevision = segment.textResult.revision;
      view = textView;
    } else if (segment.kind == ENRMSegmentKindTable && segment.tableSegment != nil) {
      TableContainerView *tableView = nil;
      if (style.tablePool.count > 0) {
        tableView = style.tablePool.lastObject;
        [style.tablePool removeLastObject];
        tableView.config = config;
      } else {
        tableView = [[TableContainerView alloc] initWithConfig:config];
        tableView.allowFontScaling = YES;
        tableView.enableLinkPreview = YES;
        ENRMSetWritingDirection(tableView, ENRMWritingDirectionModeFirstStrong, layoutDirection);
      }
      [tableView applyTableNode:segment.tableSegment.tableNode];
      view = tableView;
    } else if (segment.kind == ENRMSegmentKindCodeBlock && segment.codeBlockSegment != nil) {
      ENRMCodeBlockContainerView *codeView = nil;
      if (style.codeBlockPool.count > 0) {
        codeView = style.codeBlockPool.lastObject;
        [style.codeBlockPool removeLastObject];
        codeView.config = config;
      } else {
        codeView = [[ENRMCodeBlockContainerView alloc] initWithConfig:config];
      }
      codeView.pending = NO;
      [codeView applyCodeBlockNode:segment.codeBlockSegment.codeBlockNode];
      view = codeView;
    } else if (segment.kind == ENRMSegmentKindList && segment.listSegment != nil) {
      view = T3ListViewForSegment(segment, style, config, width, layoutDirection);
    } else if (segment.kind == ENRMSegmentKindBlockquote && segment.blockquoteSegment != nil) {
      view = T3BlockquoteViewForSegment(segment, style, config, width, layoutDirection);
    }
#if ENRICHED_MARKDOWN_MATH
    else if (segment.kind == ENRMSegmentKindMath && segment.mathSegment != nil) {
      ENRMMathContainerView *mathView = nil;
      if (style.mathPool.count > 0) {
        mathView = style.mathPool.lastObject;
        [style.mathPool removeLastObject];
        mathView.config = config;
      } else {
        mathView = [[ENRMMathContainerView alloc] initWithConfig:config];
      }
      [mathView applyLatex:((ENRMMathSegment *)segment.mathSegment).latex];
      view = mathView;
    }
#endif
    else if (segment.kind == ENRMSegmentKindBlockSlot) {
      return nil;
    }
#if ENRICHED_MARKDOWN_VIDEO
    else if (segment.kind == ENRMSegmentKindVideo) {
      return nil;
    }
#endif
    if (view != nil) {
      [views addObject:view];
      [signatures addObject:@(segment.signature)];
    }
  }
  if (views.count == 0) {
    return nil;
  }

  for (UIView *view in ENRMDescendantSegmentViews(views)) {
    if ([view isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      ((ENRMCodeBlockContainerView *)view).pending = NO;
    }
  }

  T3MarkdownWarmEntry *entry = [[T3MarkdownWarmEntry alloc] init];
  entry.docKey = docKey;
  entry.views = views;
  entry.signatures = signatures;
  entry.config = config;
  entry.containsListImages = T3SegmentsContainListImages(segments);
  entry->segmentFrames.resize(views.count);

  CGFloat y = 0;
  const NSUInteger lastIndex = views.count - 1;
  for (NSUInteger index = 0; index < views.count; index++) {
    UIView *segment = views[index];
    const BOOL addBottomMargin = index != lastIndex;
    CGFloat height = 0;
    CGFloat x = 0;
    CGFloat segmentWidth = width;
    if ([segment isKindOfClass:[EnrichedMarkdownInternalText class]]) {
      EnrichedMarkdownInternalText *text = (EnrichedMarkdownInternalText *)segment;
      text.allowTrailingMargin = addBottomMargin;
      height = [text measureSize:width].height;
    } else if ([segment isKindOfClass:[TableContainerView class]]) {
      y += config.tableMarginTop;
      height = [(TableContainerView *)segment measureHeight:width];
      CGFloat overhang = MAX(config.tableHorizontalOverflow, 0);
      x = -overhang;
      segmentWidth = width + overhang * 2;
    }
#if ENRICHED_MARKDOWN_MATH
    else if ([segment isKindOfClass:[ENRMMathContainerView class]]) {
      y += config.mathMarginTop;
      height = [(ENRMMathContainerView *)segment measureHeight:width];
    }
#endif
    else if ([segment isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      y += config.codeBlockMarginTop;
      height = [(ENRMCodeBlockContainerView *)segment measureHeight:width];
    } else if ([segment isKindOfClass:[ENRMListContainerView class]]) {
      y += config.listStyleMarginTop;
      height = [(ENRMListContainerView *)segment measureHeight:width];
    } else if ([segment isKindOfClass:[ENRMBlockquoteContainerView class]]) {
      y += config.blockquoteMarginTop;
      height = [(ENRMBlockquoteContainerView *)segment measureHeight:width];
    }
    CGRect frame = CGRectMake(x, y, segmentWidth, height);
    entry->segmentFrames[index] = frame;
    segment.frame = frame;
    y += height;
    if (!addBottomMargin) {
      continue;
    }
    if ([segment isKindOfClass:[TableContainerView class]]) {
      y += config.tableMarginBottom;
    }
#if ENRICHED_MARKDOWN_MATH
    else if ([segment isKindOfClass:[ENRMMathContainerView class]]) {
      y += config.mathMarginBottom;
    }
#endif
    else if ([segment isKindOfClass:[ENRMCodeBlockContainerView class]]) {
      y += config.codeBlockMarginBottom;
    } else if ([segment isKindOfClass:[ENRMListContainerView class]]) {
      y += config.listStyleMarginBottom;
    } else if ([segment isKindOfClass:[ENRMBlockquoteContainerView class]]) {
      y += config.blockquoteMarginBottom;
    }
  }
  entry.layoutWidth = width;
  entry.layoutHeight = y;
  entry.layoutContentSize = UIApplication.sharedApplication.preferredContentSizeCategory;
  return entry;
}

@end
