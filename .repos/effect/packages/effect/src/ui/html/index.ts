/**
 * The HTML vocabulary, browser host, browser router, server renderer, and
 * the Commands, Subscriptions and services of the live document for
 * `effect/ui`.
 *
 * `HtmlCommand` holds the Commands that take a ref, and `HtmlSubscription`
 * the Subscriptions to the page (document, window, animation frames), as
 * opposed to one element's events. Anything that is neither, or that groups
 * several kinds around one browser feature, is its own module, such as
 * `HtmlFiles`, `HtmlImages`, `HtmlKeyboard` or `Canvas`.
 *
 * @stability unstable
 * @since 4.2.0
 */

// @barrel(!(HtmlServerHttp|HtmlServerVite|MarkdownVite|*.d).ts): Auto-generated exports. Do not edit manually.

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as BrowserHost from "./BrowserHost.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as BrowserRouter from "./BrowserRouter.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as Canvas from "./Canvas.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as Html from "./Html.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as HtmlCommand from "./HtmlCommand.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as HtmlFiles from "./HtmlFiles.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as HtmlHead from "./HtmlHead.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as HtmlHydrate from "./HtmlHydrate.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as HtmlImages from "./HtmlImages.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as HtmlKeyboard from "./HtmlKeyboard.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as HtmlScheduler from "./HtmlScheduler.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as HtmlServer from "./HtmlServer.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as HtmlSubscription from "./HtmlSubscription.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as Markdown from "./Markdown.ts"

/**
 * @stability unstable
 * @since 4.2.0
 */
export * as MarkdownParser from "./MarkdownParser.ts"
