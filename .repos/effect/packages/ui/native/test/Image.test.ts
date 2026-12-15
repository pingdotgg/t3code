import { Image } from "@effect/ui-native/kit/Image"
import { ImageBackground } from "@effect/ui-native/kit/ImageBackground"
import * as Native from "@effect/ui-native/Native"
import * as NativeHost from "@effect/ui-native/NativeHost"
import * as Schema from "effect/Schema"
import * as Renderer from "effect/ui/Renderer"
import * as UiSchema from "effect/ui/UiSchema"
import { type PackagerAsset, registerAsset } from "react-native/asset-registry"
import { assert, describe, it } from "vitest"
import * as FakeFabric from "./utils/FakeFabric.ts"

const state = {
  scriptURL: null as string | null,
  dimensions: { window: { scale: 1 } } as Record<string, unknown>
}

const module = (name: string) =>
  name === "SourceCode"
    ? { getConstants: () => ({ scriptURL: state.scriptURL }) }
    : name === "DeviceInfo"
    ? { getConstants: () => ({ Dimensions: state.dimensions }) }
    : undefined

const Mode = Schema.Literals([
  "asset",
  "inline",
  "clear",
  "undefKey",
  "acceptHeader",
  "multi"
])

const Message = UiSchema.TaggedEnum({
  SetMode: { mode: Mode },
  Bump: {},
  Event: { label: Schema.String }
})

describe("Image and ImageBackground", () => {
  it("renders sources, defaults, Android headers, events and deduplicates inline objects", async () => {
    state.scriptURL = "http://localhost:8081/index.bundle?platform=android"
    state.dimensions = { windowPhysicalPixels: { scale: 2 } }
    const logo = registerAsset({
      httpServerLocation: "/assets/src/assets",
      width: 24,
      height: 24,
      scales: [1, 2, 3],
      hash: "abc123",
      name: "mark",
      type: "png"
    })
    const unsized = registerAsset({
      httpServerLocation: "/assets/src/assets",
      scales: [1],
      hash: "u1",
      name: "vec",
      type: "xml"
    })

    const Screen = Native.component({
      name: "Screen",
      model: Schema.Struct({
        mode: Mode,
        tick: Schema.Number,
        events: Schema.Array(Schema.String)
      }),
      message: Message
    }).make({
      init: () => ({ mode: "asset" as const, tick: 0, events: [] }),
      update: {
        SetMode: ($, { mode }) => $.evolve({ mode }),
        Bump: ($) => $.evolve({ tick: (n) => n + 1 }),
        Event: ($, { label }) => $.evolve({ events: (e) => [...e, label] })
      },
      view: (h, model) => {
        const img = model.mode === "asset"
          ? Image(h, { source: logo, blurRadius: 2 })
            .style({ width: 48, tintColor: "#111827" })
            .on("loadStart", Message.Event({ label: "start" }))
            .on(
              "progress",
              ({ loaded, total }) => Message.Event({ label: `progress:${loaded}/${total}` })
            )
            .on(
              "load",
              ({ source }) =>
                Message.Event({
                  label: `load:${source.width}x${source.height}`
                })
            )
            .on(
              "error",
              ({ error }) => Message.Event({ label: `error:${error ?? ""}` })
            )
            .on("loadEnd", Message.Event({ label: "end" }))
          : model.mode === "inline"
          ? Image(h, {
            source: {
              uri: "https://example.com/a.png",
              headers: { Authorization: "Bearer tok" }
            }
          }).style({ resizeMode: "contain", overflow: "visible" })
          : model.mode === "clear"
          ? Image(h, { source: "https://example.com/b.png" }).on(
            "press",
            Message.Bump()
          )
          : model.mode === "undefKey"
          ? Image(h, {
            source: { uri: "https://example.com/b.png", width: undefined }
          })
          : model.mode === "acceptHeader"
          ? Image(h, {
            source: {
              uri: "https://example.com/b.png",
              headers: { Accept: "image/webp" }
            }
          })
          : Image(h, {
            source: [
              unsized,
              { uri: "https://example.com/hi.png", width: 200, height: 100 }
            ]
          })
        return h.view.children(
          img,
          h.text.children(`${model.tick}:${model.events.join(",")}`)
        )
      }
    })

    const { fabric, find, printed, root, settle } = await FakeFabric.mount(
      (container) => Renderer.mount(Screen, {}, container),
      { color: (color) => `color:${String(color)}`, module }
    )

    const img = () => find(FakeFabric.byName("RCTImageView"))
    assert.deepStrictEqual(img().props.source, [{
      __packager_asset: true,
      uri: "http://localhost:8081/assets/src/assets/mark@2x.png?platform=android&hash=abc123",
      width: 24,
      height: 24,
      scale: 2
    }])
    assert.include(img().props, {
      width: 48,
      height: 24,
      resizeMode: "cover",
      overflow: "hidden",
      blurRadius: 2,
      tintColor: "color:#111827",
      shouldNotifyLoadEvents: true
    })

    fabric.emit(img(), "topLoadStart", {})
    fabric.emit(img(), "topProgress", { progress: 0.5, loaded: 5, total: 10 })
    fabric.emit(img(), "topLoad", {
      source: {
        uri: "http://localhost:8081/mark@2x.png",
        width: 48,
        height: 48
      }
    })
    fabric.emit(img(), "topError", { error: "404" })
    fabric.emit(img(), "topLoadEnd", {})
    await settle()
    assert.include(
      printed(),
      "0:start,progress:5/10,load:48x48,error:404,end"
    )

    // Inline source object sets Android headers and doesn't re-clone on unrelated re-render.
    root.send(Message.SetMode({ mode: "inline" }))
    await settle()
    assert.deepStrictEqual(img().props.headers, { Authorization: "Bearer tok" })
    assert.include(img().props, { resizeMode: "contain", overflow: "visible" })
    assert.isUndefined(img().props.shouldNotifyLoadEvents)

    const before = img()
    root.send(Message.Bump())
    await settle()
    assert.strictEqual(img(), before)

    // Clearing headers sends {}, removing overrides restores defaults, press alone skips load notifications.
    root.send(Message.SetMode({ mode: "clear" }))
    await settle()
    assert.deepStrictEqual(img().props.source, [{
      uri: "https://example.com/b.png"
    }])
    assert.deepStrictEqual(img().props.headers, {})
    assert.include(img().props, { resizeMode: "cover", overflow: "hidden" })
    assert.isUndefined(img().props.shouldNotifyLoadEvents)

    // Source equality checks key membership, not just key count.
    root.send(Message.SetMode({ mode: "undefKey" }))
    await settle()
    root.send(Message.SetMode({ mode: "acceptHeader" }))
    await settle()
    assert.deepStrictEqual(img().props.headers, { Accept: "image/webp" })

    // Multi-source candidates always carry numeric width/height for Android.
    root.send(Message.SetMode({ mode: "multi" }))
    await settle()
    assert.deepStrictEqual(img().props.source, [
      {
        __packager_asset: true,
        uri: "src_assets_vec",
        width: 0,
        height: 0,
        scale: 1
      },
      { uri: "https://example.com/hi.png", width: 200, height: 100 }
    ])
  })

  it("resolves assets for Android APK, Android file bundle, iOS bundle, and XML on dev server", () => {
    const resolve = (
      os: string,
      scriptURL: string | null,
      dimensions: Record<string, unknown>,
      asset: PackagerAsset | number
    ) => {
      state.scriptURL = scriptURL
      state.dimensions = dimensions
      const id = typeof asset === "number" ? asset : registerAsset(asset)
      const fabric = FakeFabric.make()
      const { host, root } = NativeHost.make({
        ui: fabric.ui,
        rootTag: 1,
        device: FakeFabric.device({ os, module })
      })
      const node = host.createElement("image", {})
      host.setProp(node, "source", id)
      host.insertBefore(root, node, undefined)
      host.commit!()
      return (FakeFabric.find(
        fabric.committed(),
        FakeFabric.byName("RCTImageView")
      )!.props.source as ReadonlyArray<Record<string, unknown>>)[0]!
    }

    assert.deepStrictEqual(
      resolve(
        "android",
        "assets://index.android.bundle",
        { windowPhysicalPixels: { scale: 3 } },
        {
          httpServerLocation: "/assets/src/my-icons",
          width: 32,
          height: 32,
          scales: [1, 2, 3],
          hash: "h1",
          name: "hero-logo.v2",
          type: "png"
        }
      ),
      {
        __packager_asset: true,
        uri: "src_myicons_herologov2",
        width: 32,
        height: 32,
        scale: 3
      }
    )

    assert.deepStrictEqual(
      resolve(
        "android",
        "file:///data/user/0/app/files/bundle/index.android.bundle",
        { windowPhysicalPixels: { scale: 2 } },
        {
          httpServerLocation: "/assets/src",
          width: 16,
          height: 16,
          scales: [1, 2, 3],
          hash: "h2",
          name: "logo",
          type: "png"
        }
      ),
      {
        __packager_asset: true,
        uri: "file:///data/user/0/app/files/bundle/drawable-xhdpi/src_logo.png",
        width: 16,
        height: 16,
        scale: 2
      }
    )

    assert.deepStrictEqual(
      resolve(
        "ios",
        "file:///var/containers/App/main.jsbundle",
        { window: { scale: 4 } },
        {
          httpServerLocation: "/assets/../shared",
          width: 20,
          height: 20,
          scales: [1, 2, 3],
          hash: "h3",
          name: "mark",
          type: "png"
        }
      ),
      {
        __packager_asset: true,
        uri: "file:///var/containers/App/assets/_shared/mark@3x.png",
        width: 20,
        height: 20,
        scale: 3
      }
    )

    assert.strictEqual(
      resolve(
        "android",
        "http://localhost:8081/index.bundle",
        { windowPhysicalPixels: { scale: 2 } },
        {
          httpServerLocation: "/assets/src",
          scales: [1],
          hash: "h4",
          name: "vec",
          type: "xml"
        }
      ).uri,
      "src_vec"
    )

    // One asset on two hosts resolves for each host's device.
    const shared = registerAsset({
      httpServerLocation: "/assets",
      width: 8,
      height: 8,
      scales: [1],
      hash: "h5",
      name: "shared",
      type: "png"
    })
    const apk = "assets://index.android.bundle"
    const scale = { window: { scale: 1 } }
    assert.strictEqual(resolve("android", apk, scale, shared).uri, "shared")
    assert.strictEqual(
      resolve("ios", null, scale, shared).uri,
      "file://assets/shared.png"
    )
  })

  it("renders ImageBackground with the image filling behind children", async () => {
    state.scriptURL = "assets://index.android.bundle"
    state.dimensions = { windowPhysicalPixels: { scale: 2 } }
    const bg = registerAsset({
      httpServerLocation: "/assets/src",
      width: 200,
      height: 100,
      scales: [1, 2],
      hash: "bg1",
      name: "bg",
      type: "png"
    })

    const Card = Native.component({
      name: "Card",
      model: Schema.Null,
      message: Schema.Never
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        ImageBackground(h, { source: bg, imageStyle: { opacity: 0.5 } })
          .style({ flex: 1 })
          .children(h.text.children("Over the image"))
    })

    const { find, printed } = await FakeFabric.mount(
      (container) => Renderer.mount(Card, {}, container),
      { module }
    )
    assert.strictEqual(
      printed(),
      "<RCTView><RCTImageView></><RCTText>Over the image</></>"
    )
    const image = find(FakeFabric.byName("RCTImageView"))
    assert.include(image.props, {
      position: "absolute",
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      opacity: 0.5
    })
    assert.isUndefined(image.props.width)
    assert.isUndefined(image.props.height)
  })
})
