#pragma once
#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

/**
 * The enriched-markdown renderer without React Native: parses the markdown, renders its segments
 * (text, tables, code blocks, quotes) and stacks them. Renders synchronously when the markdown,
 * style or streaming state changes, so `measuredSizeForWidth:` is current right after a setter.
 */
@interface T3NitroMarkdownView : UIView

@property (nonatomic, copy) NSString *markdown;
@property (nonatomic, assign) BOOL streaming;

/** Flat StyleConfig keys (`paragraphFontSize`, `codeBlockBackgroundColor`, ...); colors as `#RRGGBB[AA]`. */
- (void)applyStyleJSON:(NSString *)json NS_SWIFT_NAME(applyStyleJSON(_:));

- (CGSize)measuredSizeForWidth:(CGFloat)width NS_SWIFT_NAME(measuredSize(forWidth:));

/** The content changed height without a setter (a code block's wrap toggled, an image loaded). */
@property (nonatomic, copy, nullable) void (^onContentSizeInvalidated)(void);

@end

NS_ASSUME_NONNULL_END
