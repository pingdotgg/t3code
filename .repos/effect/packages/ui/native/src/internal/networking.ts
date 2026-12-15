import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Result from "effect/Result"

/**
 * A `fetch`-backed fake of native `Networking`. Android takes a request ID
 * and requires a body content type; iOS returns the ID. Only text responses
 * stream incrementally. Invalid UTF-8 is dropped on iOS and replaced on
 * Android.
 *
 * @internal
 */
export const make = (
  ios: boolean,
  emit: (event: string, payload: ReadonlyArray<unknown>) => void,
  fetch: () => typeof globalThis.fetch
) => {
  const controllers = new Map<number, AbortController>()
  let nextId = 1
  // Register the controller before iOS's callback can abort the request.
  const send = async (id: number, query: Query) => {
    const { method, url, headers, data, responseType } = query
    const controller = controllers.get(id)!
    const complete = (error: string | null) =>
      emit("didCompleteNetworkResponse", ios ? [id, error, false] : [id, error])
    try {
      const signal = controller.signal
      signal.throwIfAborted()
      const response = await fetch()(url, {
        method,
        headers,
        body: bodyOf(method, headers, data, ios),
        signal
      })
      // A `setFetch` body may ignore the signal; cancel its reader explicitly.
      const reader = response.body?.getReader()
      const cancel = () => void reader?.cancel().catch(() => {})
      signal.addEventListener("abort", cancel)
      try {
        if (signal.aborted) cancel()
        signal.throwIfAborted()
        emit("didReceiveNetworkResponse", [
          id,
          response.status,
          Object.fromEntries(response.headers),
          response.url
        ])
        const incremental = responseType === "text" && query.incrementalUpdates
        let decoder = new TextDecoder("utf-8", { fatal: ios })
        const chunks: Array<Uint8Array> = []
        let loaded = 0
        const total = Number(response.headers.get("content-length") ?? -1)
        for (;;) {
          const next = await reader?.read()
          if (next === undefined || next.done) break
          const bytes = next.value
          loaded += bytes.length
          if (!incremental) {
            chunks.push(bytes)
            continue
          }
          let text: string
          try {
            text = decoder.decode(bytes, { stream: true })
          } catch {
            decoder = new TextDecoder("utf-8", { fatal: true })
            continue
          }
          if (text !== "") {
            emit("didReceiveNetworkIncrementalData", [id, text, loaded, total])
          }
        }
        signal.throwIfAborted()
        if (!incremental) {
          const bytes = new Uint8Array(loaded)
          chunks.reduce((offset, chunk) => {
            bytes.set(chunk, offset)
            return offset + chunk.length
          }, 0)
          emit("didReceiveNetworkData", [
            id,
            responseType === "base64"
              ? Base64.encode(bytes)
              : new TextDecoder().decode(bytes)
          ])
        }
      } finally {
        signal.removeEventListener("abort", cancel)
        reader?.releaseLock()
      }
      complete(null)
    } catch (error) {
      complete(
        controller.signal.aborted
          ? ios ? "cancelled" : "Canceled"
          : String((error as Error)?.message ?? error)
      )
    } finally {
      controllers.delete(id)
    }
  }
  const listeners = { addListener: () => {}, removeListeners: () => {} }
  const abortRequest = (id: number) => controllers.get(id)?.abort()
  return ios
    ? {
      ...listeners,
      abortRequest,
      sendRequest: (query: Query, callback: (id: number) => void) => {
        const id = nextId++
        queueMicrotask(() => {
          controllers.set(id, new AbortController())
          callback(id)
          send(id, query)
        })
      }
    }
    : {
      ...listeners,
      abortRequest,
      sendRequest: (
        method: string,
        url: string,
        id: number,
        headers: ReadonlyArray<readonly [string, string]>,
        data: Record<string, any>,
        responseType: string,
        incrementalUpdates: boolean
      ) => {
        controllers.set(id, new AbortController())
        send(id, {
          method,
          url,
          headers: Object.fromEntries(headers),
          data,
          responseType,
          incrementalUpdates
        })
      }
    }
}

// Keep Node's FormData for fetch uploads.
const NodeFormData = globalThis.FormData

/**
 * Mimics React Native's `FormData`, preserving file parts' `{ uri, name,
 * type }` for `getParts` instead of coercing them to strings.
 */
class FormData {
  readonly _parts: Array<[string, any]> = []
  append(key: string, value: any) {
    this._parts.push([key, value])
  }
  getAll(key: string) {
    return this._parts.filter(([name]) => name === key).map(([, v]) => v)
  }
  getParts() {
    return this._parts.map(([fieldName, value]) => {
      const headers: Record<string, string> = {
        "content-disposition": `form-data; name="${fieldName}"`
      }
      if (typeof value === "object" && value !== null) {
        if (typeof value.name === "string") {
          headers["content-disposition"] += `; filename="${encodeURIComponent(value.name.replace(/\//g, "_"))}"`
        }
        if (typeof value.type === "string") headers["content-type"] = value.type
        return { ...value, headers, fieldName }
      }
      return { string: String(value), headers, fieldName }
    })
  }
}

let installs = 0
let saved: unknown

/**
 * Installs the fake `FormData` until the last overlapping scope closes.
 *
 * @internal
 */
export const installFormData = Effect.acquireRelease(
  Effect.sync(() => {
    if (installs++ === 0) {
      saved = globalThis.FormData
      ;(globalThis as any).FormData = FormData
    }
  }),
  () =>
    Effect.sync(() => {
      if (--installs === 0) (globalThis as any).FormData = saved
    })
)

interface Query {
  readonly method: string
  readonly url: string
  readonly headers: Record<string, string>
  readonly data: Record<string, any>
  readonly responseType: string
  readonly incrementalUpdates: boolean
}

const bodyOf = (
  method: string,
  headers: Record<string, string>,
  data: Record<string, any>,
  ios: boolean
): BodyInit | null => {
  if (/^(?:get|head)$/i.test(method)) return null
  if (data.formData !== undefined) {
    const form = new NodeFormData()
    for (const part of data.formData) {
      if (typeof part.string !== "string") {
        throw new Error(
          `The fake Networking module can't read the file at ${part.uri}`
        )
      }
      form.append(part.fieldName, part.string)
    }
    return form
  }
  if (data.string === undefined && data.base64 === undefined) return null
  if (
    !ios &&
    !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")
  ) {
    throw new Error("Payload is set but no content-type header specified")
  }
  return data.string ??
    (Result.getOrThrow(Base64.decode(data.base64)) as Uint8Array<ArrayBuffer>)
}
