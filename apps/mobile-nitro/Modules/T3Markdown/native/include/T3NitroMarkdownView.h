#pragma once
#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

/**
 * The enriched-markdown renderer without React Native: parses the markdown, renders its segments
 * (text, tables, code blocks, quotes) and stacks them. Setters only mark the content stale; it is
 * parsed and rendered once, on the next measure or layout, so `measuredSizeForWidth:` is current
 * right after any setter.
 */
@interface T3NitroMarkdownView : UIView

@property (nonatomic, copy) NSString *markdown;
@property (nonatomic, assign) BOOL streaming;
/** A line break inside a paragraph is drawn as one (the parser's `hardSoftBreaks`). */
@property (nonatomic, assign) BOOL preserveSoftBreaks;
/** `$…$` stays as typed instead of being typeset (the parser's `latexMath`, off). */
@property (nonatomic, assign) BOOL literalMath;
/** `~text~` strikes through as on GitHub (a file or forge body); off, a single `~` is text. */
@property (nonatomic, assign) BOOL singleTildeStrikethrough;

/**
 * Flat StyleConfig keys (`paragraphFontSize`, `codeBlockBackgroundColor`, ...); colors as `#RRGGBB[AA]`.
 * Also `codeBlockSyntaxColors`, `linkVariants` (as in `applyLinksJSON:`), `inlineCodeLinkPattern`
 * (an inline code span it matches whole becomes a link to its text) and `linkMenu` (`open`, `copy`,
 * `share` labels of a link's long-press menu).
 */
- (void)applyStyleJSON:(NSString *)json NS_SWIFT_NAME(applyStyleJSON(_:));

/**
 * This document's own link variants, tried before the style's: `[{url, color, fontFamily,
 * icon, iconTint, pill: {label, radius, paddingHorizontal, paddingVertical}}]`. A pill entry
 * shows `pill.label` and `icon` in place of the link's text; any other entry puts `icon` before it.
 * Icons are paths relative to the module's bundled `icons` folder.
 */
- (void)applyLinksJSON:(NSString *)json NS_SWIFT_NAME(applyLinksJSON(_:));
/** Links' own long-press menus: `[{ url, items: [{ id, label, icon?, disabled? }] }]`. */
- (void)applyLinkMenusJSON:(NSString *)json NS_SWIFT_NAME(applyLinkMenusJSON(_:));

/**
 * Active block slots and their reserved heights in points as JSON (`{"slotId": 120}`).
 * Empty string clears active block slots.
 */
- (void)applyBlockSlotsJSON:(NSString *)json NS_SWIFT_NAME(applyBlockSlotsJSON(_:));

- (CGSize)measuredSizeForWidth:(CGFloat)width NS_SWIFT_NAME(measuredSize(forWidth:));
/** The width the text needs when laid out in `width`; `width` itself for anything but plain text. */
- (CGFloat)contentWidthForWidth:(CGFloat)width NS_SWIFT_NAME(contentWidth(forWidth:));

/**
 * Pre-parses and renders a non-streaming document on a background queue, then builds its warm
 * segment views during idle main-thread frames when `isIdle` returns YES.
 */
+ (void)prewarmMarkdown:(NSString *)markdown
              styleJSON:(NSString *)styleJSON
              linksJSON:(NSString *)linksJSON
                  width:(CGFloat)width
singleTildeStrikethrough:(BOOL)singleTildeStrikethrough
                 isIdle:(BOOL (^)(void))isIdle
    NS_SWIFT_NAME(prewarm(markdown:styleJSON:linksJSON:width:singleTildeStrikethrough:isIdle:));

/** The content changed height without a setter (a code block's wrap toggled, an image loaded). */
@property (nonatomic, copy, nullable) void (^onContentSizeInvalidated)(void);

@property (nonatomic, readonly) NSString *citationText;
@property (nonatomic, copy, nullable) NSString *citeLabel;
@property (nonatomic, copy, nullable) void (^onCite)(NSString *text, double start, double end);
/** A link tapped or opened from its menu; without it, web links open in Safari. */
@property (nonatomic, copy, nullable) void (^onLinkPress)(NSString *url);
/** An item of a link's own menu (`applyLinkMenusJSON:`) chosen, by its id. */
@property (nonatomic, copy, nullable) void (^onLinkMenuAction)(NSString *url, NSString *itemId);
/** An image tapped; without it, images are not tappable. */
@property (nonatomic, copy, nullable) void (^onImagePress)(NSString *url);
/** A GFM task-list checkbox toggled. */
@property (nonatomic, copy, nullable) void (^onTaskListItemPress)(NSInteger index, BOOL checked, NSString *text);
/** Emits laid-out block slot frames as JSON (`[{"id":"...","y":0,"height":120}]`). */
@property (nonatomic, copy, nullable) void (^onBlockSlotsLayout)(NSString *layoutJSON);

@end

NS_ASSUME_NONNULL_END
