import { MysqlClient } from "@effect/sql-mysql2"
import { Context, Effect, Layer, Redacted, String } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import { inject } from "vitest"

// A fresh database on the server started by vitest.globalSetup.ts.
export class MysqlDatabase extends Context.Service<MysqlDatabase, {
  readonly url: Redacted.Redacted
}>()("test/MysqlDatabase") {
  static readonly layer = Layer.effect(this)(
    Effect.gen(function*() {
      const url = new URL(inject("mysqlUrl"))
      const sql = yield* MysqlClient.make({ url: Redacted.make(url.toString()) })
      const database = `test_${crypto.randomUUID().replaceAll("-", "")}`
      yield* sql.unsafe(`CREATE DATABASE ${database}`)
      url.pathname = `/${database}`
      return { url: Redacted.make(url.toString()) }
    }).pipe(
      Effect.scoped,
      Effect.provide(Reactivity.layer)
    )
  )

  static clientWith = (options: { readonly maxConnections?: number }) =>
    Layer.unwrap(
      Effect.gen(function*() {
        const database = yield* MysqlDatabase
        return MysqlClient.layer({
          ...options,
          url: database.url
        })
      })
    )

  static client = this.clientWith({})

  static layerClient = this.client.pipe(Layer.provide(this.layer))

  static clientWithTransforms = Layer.unwrap(
    Effect.gen(function*() {
      const database = yield* MysqlDatabase
      return MysqlClient.layer({
        url: database.url,
        transformQueryNames: String.camelToSnake,
        transformResultNames: String.snakeToCamel
      })
    })
  )
}
