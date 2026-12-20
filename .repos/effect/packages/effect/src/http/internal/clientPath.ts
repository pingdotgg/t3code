import * as Context from "../../Context.ts"
import * as Redactable from "../../Redactable.ts"
import { stripSearchAndHash } from "./urlParams.ts"

/**
 * The path of the request a client executes. `sent` and `redacted` are set
 * when it has redacted params. `template` and `path`, the declared path and
 * that path with its params filled in, are set only for the endpoint request
 * itself.
 *
 * @internal
 */
export interface ClientPath {
  readonly sent?: string | undefined
  readonly redacted?: string | undefined
  readonly template?: string | undefined
  readonly path?: string | undefined
}

/** @internal */
export const CurrentClientPath = Context.Reference<ClientPath | undefined>(
  "effect/http/internal/clientPath/CurrentClientPath",
  { defaultValue: () => undefined }
)

/** @internal */
export const currentClientPath = (): ClientPath | undefined =>
  Context.get((globalThis as any)[Redactable.currentFiberTypeId]?.context ?? Context.empty(), CurrentClientPath)

/**
 * Replaces the path of a URL with its redacted form. A pathname that does not
 * match the expected sent pathname is replaced by `/REDACTED`.
 *
 * @internal
 */
export const redactClientPath = (url: string, path: ClientPath): string => {
  if (path.redacted === undefined) return url
  const head = stripSearchAndHash(url)
  const origin = /^[a-z][a-z\d+.-]*:\/\/[^/]*/i.exec(head)?.[0] ?? ""
  const pathname = head.slice(origin.length)
  if (pathname === path.redacted) return url
  const tail = url.slice(head.length)
  return origin + (pathname === path.sent ? path.redacted : "/REDACTED") + tail
}

/**
 * The declared path of a request, while its URL still ends with the path the
 * client built. Base URL prefixes keep it, path rewrites drop it.
 *
 * @internal
 */
export const urlTemplate = (url: string, path: ClientPath | undefined): string | undefined =>
  path?.template !== undefined && stripSearchAndHash(url).endsWith(path.path!) ? path.template : undefined

/** @internal */
export const withoutTemplate = (path: ClientPath | undefined): ClientPath | undefined =>
  path?.template === undefined ? path : { sent: path.sent, redacted: path.redacted }
