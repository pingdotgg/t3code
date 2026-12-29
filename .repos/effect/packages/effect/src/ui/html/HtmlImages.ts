/**
 * The image loader, for loading an image the page doesn't show yet.
 *
 * @stability unstable
 * @since 4.2.0
 */
import type * as Context from "../../Context.ts"
import * as Effect from "../../Effect.ts"
import * as images from "./internal/images.ts"

/**
 * An image to load, as the `<img>` attributes of the same names.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface ImageSource {
  readonly src?: string | undefined
  readonly srcSet?: string | undefined
  readonly sizes?: string | undefined
  readonly crossOrigin?: "anonymous" | "use-credentials" | undefined
  readonly referrerPolicy?: string | undefined
}

/**
 * Loads images the page doesn't show, such as to show an `<img>` only once
 * its source has loaded.
 *
 * **Details**
 *
 * `load` settles with `"loaded"` or `"error"`, and interrupting it drops
 * the load. `BrowserHost.layer` provides one that loads in a detached
 * `<img>` of its document. The default never settles, so on a host without
 * a document an image stays loading. A test settles loads with `TestImages`
 * from `effect/ui/html/testing`.
 *
 * @stability unstable
 * @category services
 * @since 4.2.0
 */
export interface Images {
  readonly load: (source: ImageSource) => Effect.Effect<"loaded" | "error">
}

/**
 * The image loader. It defaults to one whose loads never settle.
 *
 * @stability unstable
 * @category references
 * @since 4.2.0
 */
export const Images: Context.Reference<Images> = images.Images

images.load((document, source) =>
  Effect.callback((resume) => {
    const image = document.createElement("img")
    const settle = (status: "loaded" | "error") => resume(Effect.succeed(status))
    if (source.referrerPolicy !== undefined) {
      image.referrerPolicy = source.referrerPolicy
    }
    image.crossOrigin = source.crossOrigin ?? null
    if (source.sizes !== undefined) image.sizes = source.sizes
    if (source.srcSet !== undefined) image.srcset = source.srcSet
    if (source.src !== undefined) image.src = source.src
    if (image.complete) {
      return settle(image.naturalWidth > 0 ? "loaded" : "error")
    }
    image.onload = () => settle("loaded")
    image.onerror = () => settle("error")
    return Effect.sync(() => {
      image.onload = null
      image.onerror = null
    })
  })
)
