// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { docxFixture, docxParagraph, zipFixture } from "../../testkit/docxFixture.ts";
import { extractedTextPath } from "../attachmentPaths.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "./DocumentText.ts";

vi.mock("node:child_process", { spy: true });

const layer = Layer.merge(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-document-text-" }),
  DocumentText.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

const xlsxFixture = (rows: string) =>
  zipFixture({
    "[Content_Types].xml":
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    "_rels/.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    "xl/workbook.xml":
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`,
  });

describe("DocumentText", () => {
  it.effect("extracts Office files as Markdown", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const path = NodePath.join(config.attachmentsDir, "report.docx");
      const row = (...cells: string[]) =>
        `<w:tr>${cells.map((cell) => `<w:tc>${docxParagraph(cell)}</w:tc>`).join("")}</w:tr>`;
      NodeFS.writeFileSync(
        path,
        docxFixture(`<w:tbl>${row("Item", "Total")}${row("North", "12")}</w:tbl>`),
      );
      expect(NodeFS.readFileSync((yield* documents.ensure(path))!, "utf8").trim()).toBe(
        "| Item | Total |\n| --- | --- |\n| North | 12 |",
      );
      const sheet = NodePath.join(config.attachmentsDir, "sales.xlsx");
      NodeFS.writeFileSync(
        sheet,
        xlsxFixture(
          '<row r="1"><c><v>7</v></c></row><row spans="1:1" r="2"><c><v>12</v></c></row><row><c r="A3"><v>15</v></c></row>',
        ),
      );
      expect(NodeFS.readFileSync((yield* documents.ensure(sheet))!, "utf8").trim()).toBe(
        "## Sales\n\n|  | A |\n| ---: | --- |\n| 1 | 7 |\n| 2 | 12 |\n| 3 | 15 |",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([false, true])(
    "keeps unrelated files available during extraction (failure: %s)",
    (failure) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = NodePath.join(config.attachmentsDir, "blocked.docx");
        const cached = NodePath.join(config.attachmentsDir, "cached.docx");
        NodeFS.writeFileSync(
          path,
          failure ? "invalid document" : docxFixture(docxParagraph("Available")),
        );
        NodeFS.writeFileSync(extractedTextPath(cached), "Cached text");
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let reads = 0;
        yield* Effect.gen(function* () {
          const documents = yield* DocumentText.DocumentText;
          const extraction = yield* documents.ensure(path).pipe(Effect.forkChild);
          yield* Deferred.await(started);
          const duplicate = yield* documents.ensure(path).pipe(Effect.forkChild);
          expect(yield* documents.ensure(path + ".png")).toBeUndefined();
          expect(yield* documents.ensure(path + ".pdf")).toBeUndefined();
          expect(yield* documents.ensure(cached)).toBe(extractedTextPath(cached));
          expect(NodeFS.readFileSync(extractedTextPath(cached), "utf8")).toBe("Cached text");
          yield* Deferred.succeed(release, undefined);
          const expected = failure ? undefined : extractedTextPath(path);
          expect(yield* Fiber.join(extraction)).toBe(expected);
          expect(yield* Fiber.join(duplicate)).toBe(expected);
          expect(yield* documents.ensure(path)).toBe(expected);
          expect(reads).toBe(1);
          if (failure) {
            NodeFS.writeFileSync(extractedTextPath(path), "Recovered text");
            expect(yield* documents.ensure(path)).toBe(extractedTextPath(path));
            expect(NodeFS.readFileSync(extractedTextPath(path), "utf8")).toBe("Recovered text");
          } else
            expect(NodeFS.readFileSync(extractedTextPath(path), "utf8").trim()).toBe("Available");
        }).pipe(
          Effect.provide(Layer.fresh(DocumentText.layer)),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (file) =>
              file === path
                ? Effect.gen(function* () {
                    reads++;
                    yield* Deferred.succeed(started, undefined);
                    yield* Deferred.await(release);
                    return yield* fs.stat(file);
                  })
                : fs.stat(file),
          }),
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["interrupted", "failed"])(
    "extracts two documents at once and frees a slot when one is %s",
    (outcome) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const [first, second, third] = ["first", "second", "third"].map((name) =>
          NodePath.join(config.attachmentsDir, `${name}.docx`),
        );
        NodeFS.writeFileSync(first!, docxFixture(docxParagraph("First")));
        NodeFS.writeFileSync(second!, "invalid document");
        NodeFS.writeFileSync(third!, docxFixture(docxParagraph("Third")));
        const started = yield* Queue.unbounded<string>();
        const releases = new Map<string, Deferred.Deferred<void>>();
        for (const path of [first!, second!, third!])
          releases.set(path, yield* Deferred.make<void>());
        yield* Effect.gen(function* () {
          const documents = yield* DocumentText.DocumentText;
          const leaving = yield* documents.ensure(first!).pipe(Effect.forkChild);
          const staying = yield* documents.ensure(first!).pipe(Effect.forkChild);
          const freed = yield* documents.ensure(second!).pipe(Effect.forkChild);
          expect(new Set([yield* Queue.take(started), yield* Queue.take(started)])).toEqual(
            new Set([first, second]),
          );
          const waiting = yield* documents.ensure(third!).pipe(Effect.forkChild);
          yield* Fiber.interrupt(leaving);
          if (outcome === "interrupted") yield* Fiber.interrupt(freed);
          else {
            yield* Deferred.succeed(releases.get(second!)!, undefined);
            expect(yield* Fiber.join(freed)).toBeUndefined();
          }
          expect(yield* Queue.take(started)).toBe(third);
          yield* Deferred.succeed(releases.get(first!)!, undefined);
          yield* Deferred.succeed(releases.get(third!)!, undefined);
          expect(yield* Fiber.join(staying)).toBe(extractedTextPath(first!));
          expect(yield* Fiber.join(waiting)).toBe(extractedTextPath(third!));
          expect(yield* Queue.size(started)).toBe(0);
          expect(NodeFS.existsSync(extractedTextPath(second!))).toBe(false);
          expect(
            NodeFS.readdirSync(config.attachmentsDir).filter((file) => file.endsWith(".part")),
          ).toEqual([]);
        }).pipe(
          Effect.provide(Layer.fresh(DocumentText.layer)),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            // An async probe can let `staying` join only after `leaving` cancelled the lookup.
            exists: (file) => Effect.sync(() => NodeFS.existsSync(file)),
            stat: (file) =>
              Effect.gen(function* () {
                yield* Queue.offer(started, file);
                yield* Deferred.await(releases.get(file)!);
                return yield* fs.stat(file);
              }),
          }),
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("retries a document while its cancelled extraction is still publishing", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = NodePath.join(config.attachmentsDir, "retried.docx");
      NodeFS.writeFileSync(path, docxFixture(docxParagraph("Retried")));
      const writing = yield* Deferred.make<void>();
      const writeReleased = yield* Deferred.make<void>();
      const renaming = yield* Deferred.make<void>();
      const renameReleased = yield* Deferred.make<void>();
      let writes = 0;
      let renames = 0;
      yield* Effect.gen(function* () {
        const documents = yield* DocumentText.DocumentText;
        const cancelled = yield* documents.ensure(path).pipe(Effect.forkChild);
        yield* Deferred.await(writing);
        const interrupting = yield* Fiber.interrupt(cancelled).pipe(Effect.forkChild);
        const retry = yield* documents.ensure(path).pipe(Effect.forkChild);
        yield* Deferred.await(renaming);
        yield* Deferred.succeed(writeReleased, undefined);
        yield* Fiber.join(interrupting);
        yield* Deferred.succeed(renameReleased, undefined);
        expect(yield* Fiber.join(retry)).toBe(extractedTextPath(path));
        expect(NodeFS.readFileSync(extractedTextPath(path), "utf8").trim()).toBe("Retried");
        expect(
          NodeFS.readdirSync(config.attachmentsDir).filter((file) => file.endsWith(".part")),
        ).toEqual([]);
      }).pipe(
        Effect.provide(Layer.fresh(DocumentText.layer)),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (file, data) =>
            Effect.gen(function* () {
              if (++writes === 1) {
                yield* Deferred.succeed(writing, undefined);
                yield* Deferred.await(writeReleased);
              }
              return yield* fs.writeFileString(file, data);
            }),
          rename: (from, to) =>
            Effect.gen(function* () {
              if (++renames === 1) {
                yield* Deferred.succeed(renaming, undefined);
                yield* Deferred.await(renameReleased);
              }
              return yield* fs.rename(from, to);
            }),
        }),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["spawn", "read"])("retries after a transient %s failure expires", (failure) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      const { execFile } = yield* Effect.promise(() =>
        vi.importActual<typeof NodeChildProcess>("node:child_process"),
      );
      yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          const worker = vi.spyOn(NodeChildProcess, "execFile");
          worker.mockClear();
          worker.mockImplementationOnce(((
            file: string,
            args: readonly string[],
            options: NodeChildProcess.ExecFileOptionsWithStringEncoding,
            callback: (
              error: NodeChildProcess.ExecFileException | null,
              stdout: string,
              stderr: string,
            ) => void,
          ) => {
            if (failure === "spawn") {
              throw Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" });
            }
            const preload = `import fs from 'node:fs/promises';
              import { syncBuiltinESMExports } from 'node:module';
              fs.readFile = async () => { throw Object.assign(new Error('read EAGAIN'), { code: 'EAGAIN' }); };
              syncBuiltinESMExports();`;
            return execFile(
              file,
              ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, ...args],
              options,
              callback,
            );
          }) as typeof NodeChildProcess.execFile);
          return worker;
        }),
        (worker) =>
          Effect.gen(function* () {
            const path = NodePath.join(config.attachmentsDir, "retry.docx");
            NodeFS.writeFileSync(path, docxFixture(docxParagraph("Available")));
            expect(yield* documents.ensure(path)).toBeUndefined();
            expect(yield* documents.ensure(path)).toBeUndefined();
            expect(worker).toHaveBeenCalledTimes(1);
            expect(NodeFS.existsSync(extractedTextPath(path))).toBe(false);
            yield* TestClock.adjust("1 second");
            expect(yield* documents.ensure(path)).toBe(extractedTextPath(path));
            expect(NodeFS.readFileSync(extractedTextPath(path), "utf8").trim()).toBe("Available");
            expect(worker).toHaveBeenCalledTimes(2);
            expect(yield* documents.ensure(path)).toBe(extractedTextPath(path));
            expect(worker).toHaveBeenCalledTimes(2);
          }),
        (worker) => Effect.sync(() => worker.mockRestore()),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    ["docx", "invalid document"],
    ["docx", docxFixture("")],
    // A few MiB of short paragraphs would need more than the engine's memory limit.
    ["docx", docxFixture(docxParagraph("word").repeat(100_000))],
    // The engine would return only the last of these rows.
    ["xlsx", xlsxFixture("<row><c><v>7</v></c></row><row><c><v>12</v></c></row>")],
    ["pptx", "invalid document"],
    ["xlsx", "invalid document"],
  ] as const)("caches unchanged document rejections: %s", ([extension, source]) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const documents = yield* DocumentText.DocumentText;
      yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          const worker = vi.spyOn(NodeChildProcess, "execFile");
          worker.mockClear();
          return worker;
        }),
        (worker) =>
          Effect.gen(function* () {
            const path = NodePath.join(config.attachmentsDir, `invalid.${extension}`);
            NodeFS.writeFileSync(path, source);
            for (const seconds of [0, 1, 60]) {
              yield* TestClock.adjust(`${seconds} seconds`);
              expect(yield* documents.ensure(path)).toBeUndefined();
              expect(worker).toHaveBeenCalledTimes(1);
              expect(NodeFS.existsSync(extractedTextPath(path))).toBe(false);
            }
          }),
        (worker) => Effect.sync(() => worker.mockRestore()),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([false, true])("limits the child heap for standalone=%s", (standalone) =>
    Effect.acquireUseRelease(
      Effect.promise(async () => {
        const { execFile } = await vi.importActual<typeof NodeChildProcess>("node:child_process");
        const probe = vi.spyOn(NodeChildProcess, "execFile");
        probe.mockImplementation(((
          file: string,
          _args: readonly string[],
          options: NodeChildProcess.ExecFileOptionsWithStringEncoding,
          callback: (
            error: NodeChildProcess.ExecFileException | null,
            stdout: string,
            stderr: string,
          ) => void,
        ) =>
          execFile(
            file,
            [
              "-e",
              'process.stdout.write(String(require("node:v8").getHeapStatistics().heap_size_limit))',
            ],
            options,
            callback,
          )) as typeof NodeChildProcess.execFile);
        return probe;
      }),
      () =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const path = NodePath.join(config.attachmentsDir, "heap.docx");
          NodeFS.writeFileSync(path, docxFixture(docxParagraph("hello")));
          const extracted = yield* Effect.gen(function* () {
            return yield* (yield* DocumentText.DocumentText).ensure(path);
          }).pipe(
            Effect.provide(Layer.fresh(DocumentText.layer)),
            Effect.provideService(HostProcess.IsExecutable, standalone),
            Effect.provideService(HostProcess.Environment, {
              ...process.env,
              NODE_OPTIONS: "--max-old-space-size=1024",
            }),
          );
          expect(extracted).toBe(extractedTextPath(path));
          const heapLimit = Number(NodeFS.readFileSync(extractedTextPath(path), "utf8"));
          expect(heapLimit).toBeGreaterThan(192 * 1024 * 1024);
          // Newer V8 versions reserve up to 192 MiB for the young generation as well.
          expect(heapLimit).toBeLessThanOrEqual(384 * 1024 * 1024);
        }).pipe(Effect.provide(layer)),
      (probe) => Effect.sync(() => probe.mockRestore()),
    ),
  );
});
