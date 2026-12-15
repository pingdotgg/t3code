/**
 * Installs React Native loader hooks and globals before Vitest starts
 * in each worker.
 *
 * @internal
 */
import * as Crypto from "node:crypto"
import * as Fs from "node:fs"
import * as Module from "node:module"
import * as Path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// A file of `react-native` or an `@react-native/*` package, not of a
// package nested inside one.
const native = /[\\/]node_modules[\\/](?:react-native(?:-macos)?|@react-native[\\/][^\\/]+)[\\/](?!node_modules[\\/])/

const options = new URL(import.meta.url).searchParams
const platform = options.get("platform") ?? "ios"
const cache = options.get("cache") ?? undefined
const root = options.get("root") ?? process.cwd()
// Bump when the compiled output changes.
const version = "1"

const isFile = (path: string) => Fs.statSync(path, { throwIfNoEntry: false })?.isFile() === true

let compiler: ((source: string, file: string) => string) | undefined

const compilerOf = () => {
  if (compiler !== undefined) return compiler
  const require = Module.createRequire(import.meta.url)
  let removeTypes: (source: string, options: object) => { toString(): string }
  let transform: (source: string, options: object) => { code: string }
  try {
    removeTypes = require("flow-remove-types")
    transform = require("sucrase").transform
  } catch (cause) {
    throw new Error(
      "NativeVitest needs flow-remove-types and sucrase to load React Native. Install both as dev dependencies.",
      { cause }
    )
  }
  return compiler = (source, file) =>
    transform(removeTypes(source, { all: true }).toString(), {
      transforms: ["imports"],
      filePath: file,
      preserveDynamicImport: true
    }).code
}

const compile = (file: string): string => {
  const { mtimeMs, size } = Fs.statSync(file)
  const cached = cache === undefined ? undefined : Path.join(
    cache,
    Crypto.createHash("sha1")
      .update(`${version}\0${file}\0${mtimeMs}\0${size}`)
      .digest("hex") + ".js"
  )
  if (cached !== undefined) {
    try {
      return Fs.readFileSync(cached, "utf8")
    } catch {
      // A missing or unreadable cache entry falls back to compilation.
    }
  }
  const code = compilerOf()(Fs.readFileSync(file, "utf8"), file)
  if (cached !== undefined) {
    // Rename atomically so other workers never read a partial file.
    Fs.mkdirSync(cache!, { recursive: true })
    const temp = `${cached}.${process.pid}.${Math.random()}`
    Fs.writeFileSync(temp, code)
    Fs.renameSync(temp, cached)
  }
  return code
}

const variants = [`.${platform}.js`, ".native.js"]
const relative = [...variants, ".js", "", "/index.js"]

const pick = (base: string, suffixes: ReadonlyArray<string>) => {
  for (const suffix of suffixes) {
    if (isFile(base + suffix)) return pathToFileURL(base + suffix).href
  }
}

// react-native-macos stands in for react-native, as its CLI has Metro do.
const fork = platform === "macos" ? "react-native-macos" : undefined
const app = pathToFileURL(Path.join(root, "package.json")).href

const isNative = (url: string) => url.startsWith("file:") && native.test(url) && url.endsWith(".js")

const install = () => {
  if (typeof Module.registerHooks !== "function") {
    throw new Error("NativeVitest needs Node 22.15 or later.")
  }
  const g = globalThis as any
  g.__DEV__ ??= true
  g.nativeModuleProxy ??= {}
  const constants = { getConstants: () => ({}) }
  g.__turboModuleProxy ??= (name: string) => name === "PlatformConstants" ? constants : null
  Module.registerHooks({
    resolve(specifier, context, next) {
      const parent = context.parentURL
      if (
        specifier[0] === "." && parent !== undefined && native.test(parent)
      ) {
        const url = pick(
          Path.resolve(Path.dirname(fileURLToPath(parent)), specifier),
          relative
        )
        if (url !== undefined) return { url, shortCircuit: true }
      }
      const found = fork !== undefined && /^react-native(?:\/|$)/.test(specifier)
        ? next(specifier.replace("react-native", fork), {
          ...context,
          parentURL: app
        })
        : next(specifier, context)
      const url = isNative(found.url)
        ? pick(fileURLToPath(found.url).slice(0, -3), variants)
        : undefined
      return url === undefined ? found : { ...found, url }
    },
    load(url, context, next) {
      return isNative(url)
        ? {
          format: "commonjs",
          source: compile(fileURLToPath(url)),
          shortCircuit: true
        }
        : next(url, context)
    }
  })
}

install()
