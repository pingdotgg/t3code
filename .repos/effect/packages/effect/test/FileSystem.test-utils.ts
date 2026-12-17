import { assert, expect, it } from "@effect/vitest"
import { Array, ByteSize, Cause, IgnoreFile, Option, PathFilter, Result } from "effect"
import * as Effect from "effect/Effect"
import * as Fs from "effect/FileSystem"
import * as Glob from "effect/Glob"
import type * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"

export interface TestLayerOptions {
  /** Whether writable access to a directory is supported. Deno's open-based access check rejects directories. Defaults to `true`. */
  readonly accessOnDirectory?: boolean
  /** Whether a scoped temporary file removes its containing directory. Deno removes only the file. Defaults to `true`. */
  readonly tempFileScopedRemovesDirectory?: boolean
  /** Whether `open` can refuse to follow a symlink at the final path component. Defaults to `true`. */
  readonly noFollow?: boolean
}

const posix = (path: string) => path.replaceAll("\\", "/")

const makeFilter = ([format, source]: readonly ["gitignore" | "dockerignore", string]) =>
  format === "gitignore" ? IgnoreFile.gitignore(source) : Result.getOrThrow(IgnoreFile.dockerignore(source))

const runWith = <E>(layer: Layer.Layer<Fs.FileSystem, E>) => <E2, A>(self: Effect.Effect<A, E2, Fs.FileSystem>) =>
  Effect.runPromise(Effect.provide(self, layer))

export const testLayer = <E>(layer: Layer.Layer<Fs.FileSystem, E>, options: TestLayerOptions = {}) => {
  const runPromise = runWith(layer)

  it("readFile", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      const data = yield* fs.readFile(`${__dirname}/fixtures/text.txt`)
      const text = new TextDecoder().decode(data)
      expect(text.trim()).toEqual("lorem ipsum dolar sit amet")
    })))

  it("makeTempDirectory", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      let dir = ""
      yield* Effect.scoped(Effect.gen(function*() {
        dir = yield* fs.makeTempDirectory()
        const stat = yield* fs.stat(dir)
        expect(stat.type).toEqual("Directory")
      }))
      const stat = yield* fs.stat(dir)
      expect(stat.type).toEqual("Directory")
    })))

  it("makeTempDirectoryScoped", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      let dir = ""
      yield* Effect.scoped(
        Effect.gen(function*() {
          dir = yield* fs.makeTempDirectoryScoped()
          const stat = yield* fs.stat(dir)
          expect(stat.type).toEqual("Directory")
        })
      )
      const error = yield* Effect.flip(fs.stat(dir))
      assert(error.reason._tag === "NotFound")
    })))

  it("makeTempDirectoryScoped tolerates an already removed directory", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      const result = yield* Effect.scoped(Effect.gen(function*() {
        const dir = yield* fs.makeTempDirectoryScoped()
        yield* fs.remove(dir, { recursive: true })
        return "body succeeded"
      }))
      expect(result).toEqual("body succeeded")
    })))

  it("lstat does not follow symbolic links", () =>
    runPromise(Effect.scoped(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const link = `${directory}/link`
      yield* fs.writeFileString(`${directory}/target`, "")
      yield* fs.symlink(`${directory}/target`, link)
      expect((yield* fs.stat(link)).type).toEqual("File")
      expect((yield* fs.lstat(link)).type).toEqual("SymbolicLink")
    }))))

  it.skipIf(options.accessOnDirectory === false)(
    "access on a writable directory",
    () =>
      runPromise(Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        yield* Effect.scoped(Effect.gen(function*() {
          const dir = yield* fs.makeTempDirectoryScoped()
          yield* fs.access(dir, { writable: true })
        }))
      }))
  )

  it("makeTempFileScoped cleans up", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      yield* Effect.scoped(Effect.gen(function*() {
        const root = yield* fs.makeTempDirectoryScoped()
        let file = ""
        let dir = ""
        yield* Effect.scoped(Effect.gen(function*() {
          file = yield* fs.makeTempFileScoped({ directory: root })
          const separator = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"))
          assert(separator > 0, "Expected temp file path to contain a directory separator")
          dir = file.slice(0, separator)
          const stat = yield* fs.stat(dir)
          expect(stat.type).toEqual("Directory")
        }))
        const fileError = yield* Effect.flip(fs.stat(file))
        assert(fileError.reason._tag === "NotFound")
        if (options.tempFileScopedRemovesDirectory !== false) {
          const directoryError = yield* Effect.flip(fs.stat(dir))
          assert(directoryError.reason._tag === "NotFound")
        }
      }))
    })))

  it("makeTempFileScoped tolerates an already removed directory", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      const result = yield* Effect.scoped(Effect.gen(function*() {
        const root = yield* fs.makeTempDirectoryScoped()
        const file = yield* fs.makeTempFileScoped({ directory: root })
        const separator = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"))
        yield* fs.remove(file.slice(0, separator), { recursive: true })
        return "body succeeded"
      }))
      expect(result).toEqual("body succeeded")
    })))

  it("truncate", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      const file = yield* fs.makeTempFile()

      const text = "hello world"
      yield* fs.writeFile(file, new TextEncoder().encode(text))

      const before = yield* Effect.map(fs.readFile(file), (_) => new TextDecoder().decode(_))
      expect(before).toEqual(text)

      yield* fs.truncate(file, 5)
      const truncated = yield* Effect.map(fs.readFile(file), (_) => new TextDecoder().decode(_))
      expect(truncated).toEqual("hello")

      yield* fs.truncate(file)

      const after = yield* Effect.map(fs.readFile(file), (_) => new TextDecoder().decode(_))
      expect(after).toEqual("")
    })))

  it("writeFile with r+ overwrites without truncating", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      const path = yield* fs.makeTempFile()

      yield* fs.writeFileString(path, "abcdef")
      yield* fs.writeFileString(path, "xy", { flag: "r+" })

      assert.strictEqual(yield* fs.readFileString(path), "xycdef")
    })))

  it("writeFile with empty data honors the flag", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      const path = yield* fs.makeTempFile()

      yield* fs.writeFileString(path, "abc")
      yield* fs.writeFileString(path, "")
      assert.strictEqual(yield* fs.readFileString(path), "")

      yield* fs.writeFileString(path, "abc")
      yield* fs.writeFileString(path, "", { flag: "r+" })
      assert.strictEqual(yield* fs.readFileString(path), "abc")
    })))

  it("writeFile with r rejects writes", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      const path = yield* fs.makeTempFile()

      const error = yield* fs.writeFileString(path, "data", { flag: "r" }).pipe(Effect.flip)

      assert(error.reason._tag !== "BadArgument")
      assert.strictEqual(error.reason.method, "writeFile")
      assert.strictEqual(error.reason.pathOrDescriptor, path)
      assert.strictEqual(yield* fs.readFileString(path), "")
    })))

  it("writeFile with a appends", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      const path = yield* fs.makeTempFile()

      yield* fs.writeFileString(path, "abc")
      yield* fs.writeFileString(path, "def", { flag: "a" })

      assert.strictEqual(yield* fs.readFileString(path), "abcdef")
    })))

  it("writeFile with wx exclusively creates", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      const root = yield* fs.makeTempDirectory()
      const path = `${root}/file.txt`

      yield* fs.writeFileString(path, "first", { flag: "wx" })
      yield* fs.writeFileString(path, "second", { flag: "wx" }).pipe(Effect.flip)

      assert.strictEqual(yield* fs.readFileString(path), "first")
    })))

  it("copy with overwrite false preserves an existing destination", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem
      const root = yield* fs.makeTempDirectory()
      const source = `${root}/source.txt`
      const destination = `${root}/destination.txt`
      yield* fs.writeFileString(source, "source")
      yield* fs.writeFileString(destination, "destination")

      const result = yield* Effect.result(fs.copy(source, destination, { overwrite: false }))

      if (Result.isFailure(result)) {
        assert(result.failure.reason._tag === "AlreadyExists")
        assert.strictEqual(result.failure.reason.method, "copy")
        assert.strictEqual(result.failure.reason.pathOrDescriptor, source)
      }
      assert.strictEqual(yield* fs.readFileString(source), "source")
      assert.strictEqual(yield* fs.readFileString(destination), "destination")
    })))

  it("should track the cursor position when reading", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem

      yield* Effect.gen(function*() {
        let text: string
        const file = yield* fs.open(`${__dirname}/fixtures/text.txt`)

        text = yield* file.readAlloc(5).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((_) => new TextDecoder().decode(_))
        )
        expect(text).toBe("lorem")

        yield* file.seek(BigInt(7), "current")
        text = yield* file.readAlloc(5).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((_) => new TextDecoder().decode(_))
        )
        expect(text).toBe("dolar")

        yield* file.seek(BigInt(1), "current")
        text = yield* file.readAlloc(8).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((_) => new TextDecoder().decode(_))
        )
        expect(text).toBe("sit amet")

        yield* file.seek(BigInt(0), "start")
        text = yield* file.readAlloc(11).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((_) => new TextDecoder().decode(_))
        )
        expect(text).toBe("lorem ipsum")

        text = yield* fs.stream(`${__dirname}/fixtures/text.txt`, {
          offset: ByteSize.bytes(6),
          bytesToRead: ByteSize.bytes(5)
        }).pipe(
          Stream.map((_) => new TextDecoder().decode(_)),
          Stream.runCollect,
          Effect.map(Array.join(""))
        )
        expect(text).toBe("ipsum")
      }).pipe(
        Effect.scoped
      )
    })))

  it.each([
    { chunkSize: 1.5, bytesToRead: undefined },
    { chunkSize: NaN, bytesToRead: undefined },
    { chunkSize: 1.5, bytesToRead: 0 },
    { chunkSize: NaN, bytesToRead: 0 }
  ])(
    "rejects stream chunkSize $chunkSize with bytesToRead $bytesToRead",
    ({ bytesToRead, chunkSize }) =>
      runPromise(Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const chunks: Array<Uint8Array> = []
        const stream = fs.stream(`${__dirname}/fixtures/text.txt`, { bytesToRead, chunkSize })
        const exit = yield* Effect.exit(stream.pipe(
          Stream.tap((chunk) => Effect.sync(() => chunks.push(chunk))),
          Stream.runDrain
        ))

        assert.deepStrictEqual(chunks, [])
        assert.strictEqual(exit._tag, "Failure")
        if (exit._tag === "Failure") {
          assert.isTrue(Cause.hasDies(exit.cause))
          assert.isFalse(Cause.hasFails(exit.cause))
          assert.instanceOf(Cause.squash(exit.cause), RangeError)
        }
      }))
  )

  it("should return a numeric byte count when reading", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem

      yield* Effect.gen(function*() {
        const file = yield* fs.open(`${__dirname}/fixtures/text.txt`)
        const buffer = new Uint8Array(5)

        assert.strictEqual(yield* file.read(buffer), 5)
        assert.strictEqual(new TextDecoder().decode(buffer), "lorem")
      }).pipe(Effect.scoped)
    })))

  it("should read from a backwards seek", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem

      yield* Effect.gen(function*() {
        const file = yield* fs.open(`${__dirname}/fixtures/text.txt`)

        const first = yield* file.readAlloc(5).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((_) => new TextDecoder().decode(_))
        )
        expect(first).toBe("lorem")

        yield* file.seek(BigInt(-3), "current")
        const second = yield* file.readAlloc(3).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((_) => new TextDecoder().decode(_))
        )
        expect(second).toBe("rem")
      }).pipe(
        Effect.scoped
      )
    })))

  it.each([
    { offset: BigInt(-1), from: "start" as const },
    { offset: BigInt(-3), from: "start" as const },
    { offset: BigInt(-6), from: "current" as const },
    { offset: BigInt(-8), from: "current" as const }
  ])(
    "should reject seeks before the start of the file ($offset from $from)",
    ({ from, offset }) =>
      runPromise(Effect.gen(function*() {
        const fs = yield* Fs.FileSystem

        yield* Effect.gen(function*() {
          const file = yield* fs.open(`${__dirname}/fixtures/text.txt`)
          const buffer = new Uint8Array(5)
          assert.strictEqual(yield* file.read(buffer), 5)
          assert.strictEqual(new TextDecoder().decode(buffer), "lorem")

          const result = yield* Effect.result(file.seek(offset, from))
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: {
              _tag: "PlatformError",
              reason: { _tag: "BadArgument", module: "FileSystem", method: "seek" }
            }
          })
          assert.strictEqual(yield* file.seek(BigInt(0), "current"), BigInt(5))
          assert.strictEqual(yield* file.read(buffer), 5)
          assert.strictEqual(new TextDecoder().decode(buffer), " ipsu")
          assert.strictEqual(yield* file.seek(BigInt(0), "current"), BigInt(10))

          assert.strictEqual(yield* file.seek(BigInt(-10), "current"), BigInt(0))
          assert.strictEqual(yield* file.read(buffer), 5)
          assert.strictEqual(new TextDecoder().decode(buffer), "lorem")
        }).pipe(Effect.scoped)
      }))
  )

  it.each([-1, 1.5, NaN, Infinity, Number.MAX_VALUE])(
    "readAlloc(%s) fails with BadArgument without moving the cursor",
    (size) =>
      runPromise(Effect.gen(function*() {
        const fs = yield* Fs.FileSystem

        yield* Effect.gen(function*() {
          const file = yield* fs.open(`${__dirname}/fixtures/text.txt`)
          const first = yield* file.readAlloc(6).pipe(Effect.flatMap(Effect.fromOption))
          assert.strictEqual(new TextDecoder().decode(first), "lorem ")

          const exit = yield* Effect.exit(file.readAlloc(size))
          const position = yield* file.seek(BigInt(0), "current")
          const next = yield* file.readAlloc(5).pipe(Effect.flatMap(Effect.fromOption))

          assert.strictEqual(position, BigInt(6))
          assert.strictEqual(new TextDecoder().decode(next), "ipsum")
          assert(exit._tag === "Failure")
          assert.isFalse(Cause.hasDies(exit.cause))
          const error = Cause.findErrorOption(exit.cause)
          assert(Option.isSome(error))
          assert.strictEqual(error.value._tag, "PlatformError")
          assert.strictEqual(error.value.reason._tag, "BadArgument")
          assert.strictEqual(error.value.reason.module, "FileSystem")
          assert.strictEqual(error.value.reason.method, "readAlloc")
        }).pipe(Effect.scoped)
      }))
  )

  it("readAlloc(0) returns None without moving the cursor", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem

      yield* Effect.gen(function*() {
        const file = yield* fs.open(`${__dirname}/fixtures/text.txt`)
        const first = yield* file.readAlloc(6).pipe(Effect.flatMap(Effect.fromOption))
        assert.strictEqual(new TextDecoder().decode(first), "lorem ")

        assert.deepStrictEqual(yield* file.readAlloc(0), Option.none())
        assert.strictEqual(yield* file.seek(BigInt(0), "current"), BigInt(6))

        const next = yield* file.readAlloc(5).pipe(Effect.flatMap(Effect.fromOption))
        assert.strictEqual(new TextDecoder().decode(next), "ipsum")
      }).pipe(Effect.scoped)
    })))

  it("should read sequentially without an intervening seek", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem

      yield* Effect.gen(function*() {
        const file = yield* fs.open(`${__dirname}/fixtures/text.txt`)

        const first = yield* file.readAlloc(5).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((_) => new TextDecoder().decode(_))
        )
        expect(first).toBe("lorem")

        const second = yield* file.readAlloc(6).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((_) => new TextDecoder().decode(_))
        )
        expect(second).toBe(" ipsum")
      }).pipe(
        Effect.scoped
      )
    })))

  it("should track the cursor position when writing", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem

      yield* Effect.gen(function*() {
        let text: string
        const path = yield* fs.makeTempFileScoped()
        const file = yield* fs.open(path, { flag: "w+" })

        assert.strictEqual(yield* file.write(new TextEncoder().encode("lorem ipsum")), 11)
        yield* file.write(new TextEncoder().encode(" "))
        yield* file.write(new TextEncoder().encode("dolor sit amet"))
        text = yield* fs.readFileString(path)
        expect(text).toBe("lorem ipsum dolor sit amet")

        yield* file.seek(BigInt(-4), "current")
        yield* file.write(new TextEncoder().encode("hello world"))
        text = yield* fs.readFileString(path)
        expect(text).toBe("lorem ipsum dolor sit hello world")

        yield* file.seek(BigInt(6), "start")
        yield* file.write(new TextEncoder().encode("blabl"))
        text = yield* fs.readFileString(path)
        expect(text).toBe("lorem blabl dolor sit hello world")
      }).pipe(
        Effect.scoped
      )
    })))

  it.each(["write", "writeAll"] as const)(
    "%s writes a buffer view at the cursor after a backward seek",
    (method) =>
      runPromise(
        Effect.gen(function*() {
          const fs = yield* Fs.FileSystem
          const path = yield* fs.makeTempFileScoped()
          const file = yield* fs.open(path, { flag: "w+" })
          yield* file.writeAll(new TextEncoder().encode("abcdefghij"))
          yield* file.seek(BigInt(-7), "current")
          yield* file[method](new TextEncoder().encode("__XYZ12_").subarray(2, 7))

          assert.strictEqual(yield* fs.readFileString(path), "abcXYZ12ij")
          assert.strictEqual(yield* file.seek(BigInt(0), "current"), BigInt(8))
          assert.strictEqual((yield* file.stat).size, BigInt(10))
        }).pipe(Effect.scoped)
      )
  )

  it("should maintain a read cursor in append mode", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem

      yield* Effect.gen(function*() {
        let text: string
        const path = yield* fs.makeTempFileScoped()
        const file = yield* fs.open(path, { flag: "a+" })

        yield* file.write(new TextEncoder().encode("foo"))
        yield* file.seek(BigInt(0), "start")

        yield* file.write(new TextEncoder().encode("bar"))
        text = yield* fs.readFileString(path)
        expect(text).toBe("foobar")

        text = yield* file.readAlloc(3).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((_) => new TextDecoder().decode(_))
        )
        expect(text).toBe("foo")

        yield* file.write(new TextEncoder().encode("baz"))
        text = yield* fs.readFileString(path)
        expect(text).toBe("foobarbaz")

        text = yield* file.readAlloc(6).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((_) => new TextDecoder().decode(_))
        )
        expect(text).toBe("barbaz")
      }).pipe(
        Effect.scoped
      )
    })))

  it("should restore the read cursor after an append write", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem

      yield* Effect.gen(function*() {
        const path = yield* fs.makeTempFileScoped()
        const file = yield* fs.open(path, { flag: "a+" })

        yield* file.write(new TextEncoder().encode("foo"))
        yield* file.seek(BigInt(0), "start")

        const first = yield* file.readAlloc(1).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((_) => new TextDecoder().decode(_))
        )
        expect(first).toBe("f")

        yield* file.write(new TextEncoder().encode("bar"))
        const second = yield* file.readAlloc(2).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((_) => new TextDecoder().decode(_))
        )
        expect(second).toBe("oo")
      }).pipe(
        Effect.scoped
      )
    })))

  it("should keep the current cursor if truncating doesn't affect it", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem

      yield* Effect.gen(function*() {
        const path = yield* fs.makeTempFileScoped()
        const file = yield* fs.open(path, { flag: "w+" })

        yield* file.write(new TextEncoder().encode("lorem ipsum dolor sit amet"))
        yield* file.seek(BigInt(6), "start")
        yield* file.truncate(11)

        const cursor = yield* file.seek(BigInt(0), "current")
        assert.strictEqual(cursor, BigInt(6))
      }).pipe(
        Effect.scoped
      )
    })))

  it("should update the current cursor if truncating affects it", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem

      yield* Effect.gen(function*() {
        const path = yield* fs.makeTempFileScoped()
        const file = yield* fs.open(path, { flag: "w+" })

        yield* file.write(new TextEncoder().encode("lorem ipsum dolor sit amet"))
        yield* file.truncate(11)

        const cursor = yield* file.seek(BigInt(0), "current")
        assert.strictEqual(cursor, BigInt(11))
      }).pipe(
        Effect.scoped
      )
    })))

  it("should read from the clamped cursor after truncating", () =>
    runPromise(Effect.gen(function*() {
      const fs = yield* Fs.FileSystem

      yield* Effect.gen(function*() {
        const path = yield* fs.makeTempFileScoped()
        const file = yield* fs.open(path, { flag: "w+" })

        yield* file.write(new TextEncoder().encode("abcdefghij"))
        yield* file.truncate(5)
        yield* fs.writeFile(path, new TextEncoder().encode("xyz"), { flag: "a" })

        const text = yield* file.readAlloc(3).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((_) => new TextDecoder().decode(_))
        )
        expect(text).toBe("xyz")
      }).pipe(
        Effect.scoped
      )
    })))

  it("noFollow rejects symlinks or fails explicitly when unsupported", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()
        const path = `${directory}/target`
        yield* fs.writeFileString(path, "target")
        if (options.noFollow !== false) {
          yield* fs.open(path, { noFollow: true })
          yield* fs.symlink(path, `${directory}/link`)
        }
        const result = yield* Effect.result(fs.open(
          options.noFollow === false ? path : `${directory}/link`,
          { noFollow: true }
        ))
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { reason: { _tag: options.noFollow === false ? "BadArgument" : "BadResource" } }
        })
      }).pipe(Effect.scoped)
    ))

  it("concurrent positional reads preserve the cursor", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const file = yield* fs.open(`${__dirname}/fixtures/text.txt`)
        yield* file.seek(BigInt(6), "start")
        const buffer = new Uint8Array(5)
        const [count, allocated] = yield* Effect.all([
          file.read(buffer, { position: BigInt(12) }),
          file.readAlloc(4, { position: BigInt(18) }).pipe(Effect.flatMap(Effect.fromOption))
        ], { concurrency: "unbounded" })
        assert.strictEqual(count, 5)
        assert.strictEqual(new TextDecoder().decode(buffer), "dolar")
        assert.strictEqual(new TextDecoder().decode(allocated), "sit ")
        const next = yield* file.readAlloc(5).pipe(Effect.flatMap(Effect.fromOption))
        assert.strictEqual(new TextDecoder().decode(next), "ipsum")
      }).pipe(Effect.scoped)
    ))

  it.each(["read", "readAlloc"] as const)(
    "%s rejects a negative position",
    (method) =>
      runPromise(
        Effect.gen(function*() {
          const fs = yield* Fs.FileSystem
          const file = yield* fs.open(`${__dirname}/fixtures/text.txt`)
          const result = yield* Effect.result(
            method === "read"
              ? Effect.asVoid(file.read(new Uint8Array(1), { position: BigInt(-1) }))
              : Effect.asVoid(file.readAlloc(1, { position: BigInt(-1) }))
          )
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { reason: { _tag: "BadArgument", method } }
          })
        }).pipe(Effect.scoped)
      )
  )

  it("makeDirectory requires parents unless recursive", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        const directory = `${root}/a/b`
        const file = `${root}/file`

        expect(yield* Effect.flip(fs.makeDirectory(directory))).toMatchObject({
          reason: { _tag: "NotFound", method: "makeDirectory", pathOrDescriptor: directory }
        })
        yield* fs.makeDirectory(directory, { recursive: true })
        yield* fs.makeDirectory(directory, { recursive: true })
        expect(yield* Effect.flip(fs.makeDirectory(directory))).toMatchObject({
          reason: { _tag: "AlreadyExists", method: "makeDirectory", pathOrDescriptor: directory }
        })

        yield* fs.writeFileString(file, "content")
        expect(yield* Effect.flip(fs.makeDirectory(file, { recursive: true }))).toMatchObject({
          reason: { _tag: "AlreadyExists", method: "makeDirectory", pathOrDescriptor: file }
        })
      }).pipe(Effect.scoped)
    ))

  it("remove deletes empty directories, requires recursive for non-empty ones and force for missing paths", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        const directory = `${root}/directory`
        const file = `${root}/file`
        yield* fs.makeDirectory(directory)
        yield* fs.writeFileString(`${directory}/file`, "content")
        yield* fs.writeFileString(file, "content")

        expect(yield* Effect.flip(fs.remove(directory))).toMatchObject({
          reason: { _tag: "DirectoryNotEmpty", method: "remove", pathOrDescriptor: directory }
        })
        assert.strictEqual(yield* fs.readFileString(`${directory}/file`), "content")
        yield* fs.remove(`${directory}/`, { recursive: true })
        assert.isFalse(yield* fs.exists(directory))

        yield* fs.makeDirectory(directory)
        yield* fs.remove(directory)
        assert.isFalse(yield* fs.exists(directory))

        expect(yield* Effect.flip(fs.remove(directory))).toMatchObject({
          reason: { _tag: "NotFound", method: "remove", pathOrDescriptor: directory }
        })
        yield* fs.remove(directory, { force: true })

        yield* Effect.flip(fs.remove(`${file}/`))
        assert.strictEqual(yield* fs.readFileString(file), "content")
      }).pipe(Effect.scoped)
    ))

  it("copy duplicates directory trees with relative symlinks and replaces files when overwrite is true", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        const source = `${root}/source`
        const destination = `${root}/destination.txt`
        yield* fs.makeDirectory(`${source}/nested`, { recursive: true })
        yield* fs.writeFileString(`${source}/nested/file.txt`, "source")
        yield* fs.symlink("file.txt", `${source}/nested/link`)
        yield* fs.writeFileString(destination, "destination")

        yield* fs.copy(source, `${root}/copy/`)
        yield* fs.copy(`${source}/nested/file.txt`, destination, { overwrite: true })
        yield* fs.remove(source, { recursive: true })

        assert.strictEqual(yield* fs.readFileString(`${root}/copy/nested/file.txt`), "source")
        assert.strictEqual(yield* fs.readLink(`${root}/copy/nested/link`), "file.txt")
        assert.strictEqual(yield* fs.readFileString(`${root}/copy/nested/link`), "source")
        assert.strictEqual(yield* fs.readFileString(destination), "source")

        const missing = `${root}/missing`
        expect(yield* Effect.flip(fs.copy(missing, destination, { overwrite: true }))).toMatchObject({
          reason: { _tag: "NotFound", method: "copy", pathOrDescriptor: missing }
        })
        assert.strictEqual(yield* fs.readFileString(destination), "source")
      }).pipe(Effect.scoped)
    ))

  it("rename moves directories and replaces existing files", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(`${root}/source`)
        yield* fs.writeFileString(`${root}/source/file.txt`, "content")
        yield* fs.writeFileString(`${root}/existing.txt`, "existing")

        yield* fs.rename(`${root}/source/`, `${root}/moved/`)
        yield* fs.rename(`${root}/moved/file.txt`, `${root}/existing.txt`)

        assert.isFalse(yield* fs.exists(`${root}/source`))
        assert.isFalse(yield* fs.exists(`${root}/moved/file.txt`))
        assert.strictEqual(yield* fs.readFileString(`${root}/existing.txt`), "content")

        const missing = `${root}/missing`
        expect(yield* Effect.flip(fs.rename(missing, `${root}/existing.txt`))).toMatchObject({
          reason: { _tag: "NotFound", method: "rename", pathOrDescriptor: missing }
        })
        assert.strictEqual(yield* fs.readFileString(`${root}/existing.txt`), "content")
      }).pipe(Effect.scoped)
    ))

  it.each(
    [
      { flag: "r", initial: "seed", creates: false, readable: true, writable: false, expected: "seed" },
      { flag: "r+", initial: "seed", creates: false, readable: true, writable: true, expected: "xeed" },
      { flag: "w", initial: "", creates: true, readable: false, writable: true, expected: "x" },
      { flag: "wx", initial: undefined, creates: true, readable: false, writable: true, expected: "x" },
      { flag: "w+", initial: "", creates: true, readable: true, writable: true, expected: "x" },
      { flag: "wx+", initial: undefined, creates: true, readable: true, writable: true, expected: "x" },
      { flag: "a", initial: "seed", creates: true, readable: false, writable: true, expected: "seedx" },
      { flag: "ax", initial: undefined, creates: true, readable: false, writable: true, expected: "x" },
      { flag: "a+", initial: "seed", creates: true, readable: true, writable: true, expected: "seedx" },
      { flag: "ax+", initial: undefined, creates: true, readable: true, writable: true, expected: "x" }
    ] as const
  )(
    "open with the $flag flag",
    ({ creates, expected, flag, initial, readable, writable }) =>
      runPromise(
        Effect.gen(function*() {
          const fs = yield* Fs.FileSystem
          const root = yield* fs.makeTempDirectoryScoped()
          const existing = `${root}/existing`
          const missing = `${root}/missing`
          yield* fs.writeFileString(existing, "seed")

          if (initial === undefined) {
            expect(yield* Effect.flip(fs.open(existing, { flag }))).toMatchObject({
              reason: { _tag: "AlreadyExists", method: "open", pathOrDescriptor: existing }
            })
          }
          if (!creates) {
            expect(yield* Effect.flip(fs.open(missing, { flag }))).toMatchObject({
              reason: { _tag: "NotFound", method: "open", pathOrDescriptor: missing }
            })
          }

          const path = initial === undefined ? missing : existing
          const file = yield* fs.open(path, { flag })
          assert.strictEqual(yield* fs.readFileString(path), initial ?? "")

          const write = yield* Effect.result(file.writeAll(new TextEncoder().encode("x")))
          assert.strictEqual(Result.isSuccess(write), writable)
          assert.strictEqual(yield* fs.readFileString(path), expected)

          yield* file.seek(BigInt(0), "start")
          const read = yield* Effect.result(file.readAlloc(1))
          assert.strictEqual(Result.isSuccess(read), readable)
        }).pipe(Effect.scoped)
      )
  )

  it("normalizes NotFound errors for missing paths", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        const missing = `${root}/missing`
        const destination = `${root}/destination`
        const operations: Record<string, Effect.Effect<unknown, unknown>> = {
          access: fs.access(missing),
          chmod: fs.chmod(missing, 0o600),
          chown: fs.chown(missing, 0, 0),
          copy: fs.copy(missing, destination),
          copyFile: fs.copyFile(missing, destination),
          link: fs.link(missing, destination),
          readDirectory: fs.readDirectory(missing),
          readFile: fs.readFile(missing),
          readLink: fs.readLink(missing),
          realPath: fs.realPath(missing),
          stat: fs.stat(missing),
          truncate: fs.truncate(missing)
        }

        for (const [method, operation] of Object.entries(operations)) {
          expect(yield* Effect.flip(operation)).toMatchObject({
            reason: { _tag: "NotFound", method, pathOrDescriptor: missing }
          })
        }
      }).pipe(Effect.scoped)
    ))

  it("reports BadResource when a file is used as a directory", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        const file = `${root}/file`
        const child = `${file}/child`
        yield* fs.writeFileString(file, "content")

        expect(yield* Effect.flip(fs.readDirectory(file))).toMatchObject({
          reason: { _tag: "BadResource", method: "readDirectory", pathOrDescriptor: file }
        })
        expect(yield* Effect.flip(fs.writeFileString(child, "child"))).toMatchObject({
          reason: { _tag: "BadResource", method: "writeFile", pathOrDescriptor: child }
        })
        expect(yield* Effect.flip(fs.stat(child))).toMatchObject({
          reason: { _tag: "BadResource", method: "stat", pathOrDescriptor: child }
        })
        assert.strictEqual(yield* fs.readFileString(file), "content")
      }).pipe(Effect.scoped)
    ))

  it("zero-fills files extended by truncate or writes past the end", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const path = yield* fs.makeTempFileScoped()
        yield* fs.writeFileString(path, "abc")

        yield* fs.truncate(path, 4)
        assert.deepStrictEqual(yield* fs.readFile(path), new Uint8Array([97, 98, 99, 0]))

        const file = yield* fs.open(path, { flag: "r+" })
        yield* file.truncate(5)
        assert.deepStrictEqual(yield* fs.readFile(path), new Uint8Array([97, 98, 99, 0, 0]))

        yield* file.seek(BigInt(6), "start")
        yield* file.writeAll(new Uint8Array([42]))

        assert.deepStrictEqual(yield* fs.readFile(path), new Uint8Array([97, 98, 99, 0, 0, 0, 42]))
      }).pipe(Effect.scoped)
    ))

  it("scoped temporary resources honor prefixes and are removed when the scope fails", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        let directory = ""
        let file = ""

        const error = yield* Effect.gen(function*() {
          directory = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: "directory-" })
          file = yield* fs.makeTempFileScoped({ directory: root, prefix: "file-", suffix: ".txt" })
          yield* fs.writeFileString(`${directory}/file.txt`, "content")
          return yield* Effect.fail("boom")
        }).pipe(Effect.scoped, Effect.flip)

        assert.strictEqual(error, "boom")
        assert.isTrue(posix(directory).startsWith(`${posix(root)}/directory-`))
        assert.isTrue(posix(file).startsWith(`${posix(root)}/file-`))
        assert.isTrue(file.endsWith(".txt"))
        assert.isFalse(yield* fs.exists(directory))
        assert.isFalse(yield* fs.exists(file))
      }).pipe(Effect.scoped)
    ))

  it("stream emits nothing past the end and reports open failures", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        const empty = `${root}/empty`
        const populated = `${root}/populated`
        const missing = `${root}/missing`
        yield* fs.writeFileString(empty, "")
        yield* fs.writeFileString(populated, "content")

        assert.deepStrictEqual(yield* Stream.runCollect(fs.stream(empty)), [])
        assert.deepStrictEqual(yield* Stream.runCollect(fs.stream(populated, { offset: ByteSize.bytes(20) })), [])
        expect(yield* Effect.flip(Stream.runDrain(fs.stream(missing)))).toMatchObject({
          reason: { _tag: "NotFound", method: "open", pathOrDescriptor: missing }
        })
      }).pipe(Effect.scoped)
    ))

  it("sink truncates by default and appends with the a flag", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const path = yield* fs.makeTempFileScoped()
        yield* fs.writeFileString(path, "old content")

        yield* Stream.run(Stream.make(new TextEncoder().encode("new")), fs.sink(path))
        assert.strictEqual(yield* fs.readFileString(path), "new")

        yield* Stream.run(Stream.make(new TextEncoder().encode(" appended")), fs.sink(path, { flag: "a" }))
        assert.strictEqual(yield* fs.readFileString(path), "new appended")
      }).pipe(Effect.scoped)
    ))

  it("link and symlink resolve to the target file", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        const target = `${root}/target`
        const hard = `${root}/hard`
        const relative = `${root}/relative`
        const absolute = `${root}/absolute`
        const loop = `${root}/loop-a`
        yield* fs.writeFileString(target, "content")

        yield* fs.link(target, hard)
        yield* fs.writeFileString(hard, "linked")
        assert.strictEqual(yield* fs.readFileString(target), "linked")

        yield* fs.symlink("target", relative)
        yield* fs.symlink(target, absolute)
        assert.strictEqual(yield* fs.readLink(relative), "target")
        assert.strictEqual(yield* fs.readLink(absolute), target)
        assert.strictEqual(yield* fs.realPath(relative), yield* fs.realPath(target))
        assert.strictEqual(yield* fs.realPath(absolute), yield* fs.realPath(target))
        assert.strictEqual(yield* fs.readFileString(relative), "linked")

        yield* fs.symlink("loop-b", loop)
        yield* fs.symlink("loop-a", `${root}/loop-b`)
        expect(yield* Effect.flip(fs.realPath(loop))).toMatchObject({
          reason: { method: "realPath", pathOrDescriptor: loop }
        })
      }).pipe(Effect.scoped)
    ))

  it("utimes sets timestamps and copy with preserveTimestamps keeps mtime", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        const source = `${root}/source`
        const destination = `${root}/destination`
        const atime = new Date("2001-02-03T04:05:06.000Z")
        const mtime = new Date("2002-03-04T05:06:07.000Z")
        yield* fs.writeFileString(source, "content")

        yield* fs.utimes(source, atime, mtime)
        const info = yield* fs.stat(source)
        assert.deepStrictEqual(info.atime, Option.some(atime))
        assert.deepStrictEqual(info.mtime, Option.some(mtime))

        yield* fs.copy(source, destination, { preserveTimestamps: true })
        assert.deepStrictEqual((yield* fs.stat(destination)).mtime, Option.some(mtime))
      }).pipe(Effect.scoped)
    ))

  it("glob drops paths a `!` pattern excludes", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(`${root}/src`)
        yield* fs.writeFileString(`${root}/src/index.ts`, "")
        yield* fs.writeFileString(`${root}/src/index.test.ts`, "")
        yield* fs.writeFileString(`${root}/src/readme.md`, "")

        const matches = yield* fs.glob(["**/*.ts", "!**/*.test.ts"], { root })

        assert.strictEqual(matches.length, 1)
        assert.isTrue(posix(matches[0]).endsWith("src/index.ts"))
      }).pipe(Effect.scoped)
    ))

  it("readDirectoryEntries reports the type of each entry itself", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(`${dir}/directory`)
        yield* fs.writeFileString(`${dir}/file`, "")
        yield* fs.symlink(`${dir}/directory`, `${dir}/link`)
        const entries = yield* fs.readDirectoryEntries(dir)
        expect([...entries].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
          { name: "directory", type: "Directory" },
          { name: "file", type: "File" },
          { name: "link", type: "SymbolicLink" }
        ])
      }).pipe(Effect.scoped)
    ))

  testGlob(layer)
}

export const testGlob = <E>(layer: Layer.Layer<Fs.FileSystem, E>) => {
  const runPromise = runWith(layer)

  const globFixture = Effect.gen(function*() {
    const fs = yield* Fs.FileSystem
    const root = yield* fs.makeTempDirectoryScoped()
    for (const directory of ["src/sub", "a", "b", ".hidden", "node_modules/pkg"]) {
      yield* fs.makeDirectory(`${root}/${directory}`, { recursive: true })
    }
    for (
      const file of [
        "README.md",
        ".env",
        "src/index.ts",
        "src/sub/deep.ts",
        "src/sub/deep.js",
        "a/x.ts",
        "b/y.ts",
        ".hidden/secret.ts",
        "node_modules/pkg/index.ts"
      ]
    ) {
      yield* fs.writeFileString(`${root}/${file}`, "")
    }
    return root
  })

  it.each<{
    readonly pattern: string
    readonly exclude?: ReadonlyArray<string>
    readonly dot?: boolean
    readonly filter?: readonly ["gitignore" | "dockerignore", string]
    readonly expected: ReadonlyArray<string>
  }>([
    {
      pattern: "**/*.ts",
      expected: ["a/x.ts", "b/y.ts", "node_modules/pkg/index.ts", "src/index.ts", "src/sub/deep.ts"]
    },
    { pattern: ".*", expected: [".env", ".hidden"] },
    { pattern: "src/**", expected: ["src", "src/index.ts", "src/sub", "src/sub/deep.js", "src/sub/deep.ts"] },
    { pattern: "*/", expected: ["a", "b", "node_modules", "src"] },
    { pattern: "{a,b}/*.ts", expected: ["a/x.ts", "b/y.ts"] },
    { pattern: "src/index.ts", expected: ["src/index.ts"] },
    { pattern: "readme.*", expected: [] },
    { pattern: "**/.", expected: [] },
    { pattern: "src/index.ts/.", expected: [] },
    { pattern: "src/.", expected: ["src"] },
    {
      pattern: "**/*.ts",
      exclude: ["node_modules"],
      dot: true,
      expected: [".hidden/secret.ts", "a/x.ts", "b/y.ts", "src/index.ts", "src/sub/deep.ts"]
    },
    { pattern: "*", exclude: ["**/src/", "**/README.md/"], expected: ["README.md", "a", "b", "node_modules"] },
    // the root is never a result; use `exists` to check it
    { pattern: ".", expected: [] },
    // `filter` expectations: BuildKit's walk (tonistiigi/fsutil@ca65610) and `git check-ignore --no-index`
    {
      pattern: "**/*.ts",
      dot: true,
      filter: ["dockerignore", "node_modules\n.hidden\n!node_modules/pkg/index.ts\n"],
      expected: ["a/x.ts", "b/y.ts", "node_modules/pkg/index.ts", "src/index.ts", "src/sub/deep.ts"]
    },
    {
      pattern: "**/*.ts",
      dot: true,
      filter: ["dockerignore", "node_modules\nsrc\n!**/index.ts\n"],
      expected: [".hidden/secret.ts", "a/x.ts", "b/y.ts", "node_modules/pkg/index.ts", "src/index.ts"]
    },
    {
      pattern: "**/*.ts",
      dot: true,
      filter: ["dockerignore", "src\n!src/index.ts\nsrc\n"],
      expected: [".hidden/secret.ts", "a/x.ts", "b/y.ts", "node_modules/pkg/index.ts", "src/index.ts"]
    },
    {
      pattern: "**/*.ts",
      dot: true,
      filter: ["gitignore", "node_modules\n!node_modules/pkg/index.ts\n"],
      expected: [".hidden/secret.ts", "a/x.ts", "b/y.ts", "src/index.ts", "src/sub/deep.ts"]
    },
    {
      pattern: "**/*.ts",
      exclude: ["node_modules"],
      filter: ["gitignore", "a\n!.hidden/secret.ts\n!node_modules/pkg/index.ts\n"],
      expected: ["b/y.ts", "src/index.ts", "src/sub/deep.ts"]
    },
    { pattern: "*", dot: true, filter: ["gitignore", "/*/\n!/src/\n"], expected: [".env", "README.md", "src"] },
    // the later exclusion outranks the inclusion
    {
      pattern: "*",
      exclude: ["**/src/", "**/README.md/"],
      filter: ["gitignore", "!src\n"],
      expected: ["README.md", "a", "b", "node_modules"]
    },
    // the exception is not a plain prefix of `node_modules/pkg`, so it must be
    // read. fsutil strips both trailing globs here and drops the file.
    {
      pattern: "node_modules/**",
      dot: true,
      filter: ["dockerignore", "node_modules\n!node_modules/*/**\n"],
      expected: ["node_modules/pkg/index.ts"]
    }
  ])(
    "glob $pattern (exclude: $exclude, dot: $dot, filter: $filter)",
    ({ dot, exclude, expected, filter, pattern }) =>
      runPromise(
        Effect.gen(function*() {
          const fs = yield* Fs.FileSystem
          const root = yield* globFixture
          // `exclude` patterns become `PathFilter.exclude` rules after the parsed ones
          const parsed = filter && makeFilter(filter)
          const excluded = exclude && PathFilter.make(exclude.map((pattern) => PathFilter.exclude(pattern)))
          const combined = parsed && excluded ? PathFilter.concat(parsed, excluded) : parsed ?? excluded
          const selection = dot === undefined ? pattern : PathFilter.select(pattern, { dot })
          const input = combined ? PathFilter.restrict(selection, combined) : selection
          expect(yield* fs.glob(input, { root })).toEqual(expected)
        }).pipe(Effect.scoped)
      )
  )

  it("glob applies dot per rule and lists every path for an empty filter", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* globFixture
        // rules match dot names unless told otherwise; strings do not
        expect(yield* fs.glob(PathFilter.select([PathFilter.include("**/*.ts")]), { root })).toEqual([
          ".hidden/secret.ts",
          "a/x.ts",
          "b/y.ts",
          "node_modules/pkg/index.ts",
          "src/index.ts",
          "src/sub/deep.ts"
        ])
        expect(yield* fs.glob(PathFilter.empty, { root })).toEqual([
          ".env",
          ".hidden",
          ".hidden/secret.ts",
          "README.md",
          "a",
          "a/x.ts",
          "b",
          "b/y.ts",
          "node_modules",
          "node_modules/pkg",
          "node_modules/pkg/index.ts",
          "src",
          "src/index.ts",
          "src/sub",
          "src/sub/deep.js",
          "src/sub/deep.ts"
        ])
      }).pipe(Effect.scoped)
    ))

  it("glob restricts a selection without the restriction adding paths", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* globFixture
        // the selection does not bypass the `node_modules` barrier
        expect(yield* fs.glob(PathFilter.restrict("**/*.ts", IgnoreFile.gitignore("node_modules\n")), { root }))
          .toEqual(["a/x.ts", "b/y.ts", "src/index.ts", "src/sub/deep.ts"])
        // a probed literal still has its ancestors evaluated
        expect(yield* fs.glob(PathFilter.restrict("src/*.ts", [PathFilter.exclude("src")]), { root })).toEqual([])
      }).pipe(Effect.scoped)
    ))

  it("glob converts an iterable input once per call", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* globFixture
        // running the effect again does not consume a one-shot iterable again
        const walk = fs.glob(
          (function*() {
            yield "src/index.ts"
          })(),
          { root }
        )
        expect(yield* walk).toEqual(["src/index.ts"])
        expect(yield* walk).toEqual(["src/index.ts"])
        // a later call sees a changed iterable
        const patterns = new Set(["src/index.ts"])
        expect(yield* fs.glob(patterns, { root })).toEqual(["src/index.ts"])
        patterns.delete("src/index.ts")
        patterns.add("a/x.ts")
        expect(yield* fs.glob(patterns, { root })).toEqual(["a/x.ts"])
      }).pipe(Effect.scoped)
    ))

  it("glob returns absolute paths for an absolute pattern, whatever the root", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = posix(yield* globFixture)
        const pattern = `${Glob.escape(root)}/src/**`
        const expected = [
          `${root}/src`,
          `${root}/src/index.ts`,
          `${root}/src/sub`,
          `${root}/src/sub/deep.js`,
          `${root}/src/sub/deep.ts`
        ]
        expect(yield* fs.glob(pattern)).toEqual(expected)
        expect(yield* fs.glob(pattern, { root: `${root}/a` })).toEqual(expected)
        // the part after the literal prefix keeps its positive, relative meaning
        yield* fs.makeDirectory(`${root}/!src`)
        yield* fs.writeFileString(`${root}/!src/wanted.ts`, "")
        expect(yield* fs.glob(`${Glob.escape(root)}/!src/*.ts`)).toEqual([`${root}/!src/wanted.ts`])
        // Windows cannot create a directory named `C:`
        if (globalThis.process?.platform !== "win32") {
          yield* fs.makeDirectory(`${root}/C:`)
          yield* fs.writeFileString(`${root}/C:/file.ts`, "")
          expect(yield* fs.glob(`${Glob.escape(root)}/C:/*`)).toEqual([`${root}/C:/file.ts`])
        }
      }).pipe(Effect.scoped)
    ))

  it("glob returns paths relative to an absolute root, without the root itself", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = posix(yield* globFixture)
        expect(yield* fs.glob("**/*.ts", { root: `${root}/src` })).toEqual(["index.ts", "sub/deep.ts"])
        expect(yield* fs.glob("**", { root: `${root}/src` })).toEqual([
          "index.ts",
          "sub",
          "sub/deep.js",
          "sub/deep.ts"
        ])
      }).pipe(Effect.scoped)
    ))

  it("glob resolves .. segments in root", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* globFixture
        expect(yield* fs.glob("*.ts", { root: `${root}/src/../a` })).toEqual(["x.ts"])
      }).pipe(Effect.scoped)
    ))

  it("glob returns an empty array for a missing root", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        expect(yield* fs.glob("**", { root: `${root}/missing` })).toEqual([])
      }).pipe(Effect.scoped)
    ))

  it("glob includes a dangling symlink named by a literal or wildcard", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        yield* fs.symlink(`${root}/missing`, `${root}/dangling`)
        assert.deepStrictEqual(yield* fs.glob("dangling", { root }), ["dangling"])
        assert.deepStrictEqual(yield* fs.glob("dang*", { root }), ["dangling"])
      }).pipe(Effect.scoped)
    ))

  it("glob follows a named symlink but not through **", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(`${root}/target`)
        yield* fs.writeFileString(`${root}/target/file.ts`, "")
        yield* fs.writeFileString(`${root}/target/other.ts`, "")
        yield* fs.symlink(`${root}/target`, `${root}/link`)
        // a link back to the root would loop if `**` followed it
        yield* fs.symlink(root, `${root}/target/loop`)
        expect(yield* fs.glob("**", { root })).toEqual([
          "link",
          "target",
          "target/file.ts",
          "target/loop",
          "target/other.ts"
        ])
        expect(yield* fs.glob("link/*.ts", { root })).toEqual(["link/file.ts", "link/other.ts"])
        // each rule follows the link only through its own explicit segments
        expect(yield* fs.glob(["link/file.ts", "**/*.ts"], { root })).toEqual([
          "link/file.ts",
          "target/file.ts",
          "target/other.ts"
        ])
        // the link itself is not a directory
        expect(yield* fs.glob("link/", { root })).toEqual([])
        // a restriction can supply `link` as a probed name, but `**` still does not follow it
        expect(yield* fs.glob(PathFilter.restrict(["link/file.ts", "**/*.ts"], "link/*"), { root })).toEqual([
          "link/file.ts"
        ])
      }).pipe(Effect.scoped)
    ))

  it("glob filter evaluates directory rules against the entry's own type", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(`${root}/target`)
        yield* fs.writeFileString(`${root}/target/file.ts`, "")
        yield* fs.symlink(`${root}/target`, `${root}/link`)
        const filter = IgnoreFile.gitignore("link/\ntarget/\n")
        expect(yield* fs.glob(PathFilter.restrict("**", filter), { root })).toEqual(["link"])
        const pattern = PathFilter.make([PathFilter.exclude("link/")])
        expect(yield* fs.glob(PathFilter.restrict("**", pattern), { root })).toEqual([
          "link",
          "target",
          "target/file.ts"
        ])
        // literal segments are probed with `stat`, which follows the link
        expect(yield* fs.glob(PathFilter.restrict("link", filter), { root })).toEqual(["link"])
        expect(yield* fs.glob(PathFilter.restrict("link/file.ts", filter), { root })).toEqual(["link/file.ts"])
      }).pipe(Effect.scoped)
    ))

  it("glob dies on a UNC path, a .. segment or an escaped separator", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = posix(yield* globFixture)
        yield* fs.makeDirectory(`${root}/a/b`)
        yield* fs.writeFileString(`${root}/a/b/file.ts`, "")
        for (
          const pattern of [
            "//server/share",
            "../a/*.ts",
            "src/../a/*.ts",
            "src\\/index.ts",
            // an escaped separator in an absolute pattern's literal prefix
            `${Glob.escape(root)}/a\\/b/file.ts`,
            // compiling discards a branch with `.` after `**`, which must not hide it
            "{**/src\\/index.ts/.,README.md}"
          ]
        ) {
          const exit = yield* Effect.exit(fs.glob(pattern, { root }))
          assert.strictEqual(exit._tag, "Failure", pattern)
          if (exit._tag === "Failure") {
            assert.isTrue(Cause.hasDies(exit.cause), pattern)
          }
        }
      }).pipe(Effect.scoped)
    ))

  it("glob filter reaches inclusions below inherited exclusions, with or without hints", () =>
    runPromise(
      Effect.gen(function*() {
        const fs = yield* Fs.FileSystem
        const root = yield* globFixture
        // every top-level entry is excluded; only node_modules can hold the inclusion
        for (const hint of [false, true]) {
          const filter = PathFilter.make([
            PathFilter.exclude({
              match: (path: string) => !path.includes("/"),
              matchesBelow: hint ? (directory) => directory === "" : undefined
            }, { subtree: "inherit" }),
            PathFilter.include({
              match: (path: string) => path === "node_modules/pkg/index.ts",
              matchesBelow: hint
                ? (directory) => directory === "" || "node_modules/pkg/index.ts".startsWith(`${directory}/`)
                : undefined
            })
          ])
          expect(yield* fs.glob(PathFilter.restrict("**/*.ts", filter), { root })).toEqual([
            "node_modules/pkg/index.ts"
          ])
        }
        const scoped = PathFilter.make([
          PathFilter.exclude("*", { subtree: "inherit" }),
          PathFilter.include("index.ts", { scope: "node_modules/pkg" })
        ])
        expect(yield* fs.glob(PathFilter.restrict("**/*.ts", scoped), { root })).toEqual(["node_modules/pkg/index.ts"])
      }).pipe(Effect.scoped)
    ))
}
