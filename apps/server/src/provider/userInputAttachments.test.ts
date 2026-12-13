// oxlint-disable effecttsgo/node-builtin-import -- builds archive fixtures with zlib on disk and spies on the real execFile probe
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { extractedTextPath } from "../attachmentPaths.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "./DocumentText.ts";
import { extractDocumentText } from "./documentTextWorker.ts";
import * as Cleanup from "../orchestration-v2/ResourceCleanupService.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as NodeZlib from "node:zlib";
import { appendUserInputAttachmentPaths } from "./userInputAttachments.ts";

vi.mock("node:child_process", { spy: true });

const layer = Layer.merge(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-answer-paths-" }),
  DocumentText.layer,
).pipe(Layer.provideMerge(NodeServices.layer));
const attachment = {
  type: "file" as const,
  id: "thread-1-00000000-0000-4000-8000-0000000000aa-txt",
  name: 'spec "final".txt',
  mimeType: "text/plain",
  sizeBytes: 4,
};
describe("question answer paths", () => {
  it.effect.each([false])(
    "keeps unrelated files available during extraction (failure: %s)",
    (failure) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = NodePath.join(config.attachmentsDir, "blocked.rtf");
        const cached = NodePath.join(config.attachmentsDir, "cached.rtf");
        NodeFS.writeFileSync(path, failure ? "invalid document" : String.raw`{\rtf1 Available}`);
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
          } else expect(NodeFS.readFileSync(extractedTextPath(path), "utf8")).toBe("Available");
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

  it.effect.each(["interrupted"])(
    "extracts two documents at once and frees a slot when one is %s",
    (outcome) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const [first, second, third] = ["first", "second", "third"].map((name) =>
          NodePath.join(config.attachmentsDir, `${name}.rtf`),
        );
        NodeFS.writeFileSync(first!, String.raw`{\rtf1 First}`);
        NodeFS.writeFileSync(second!, "invalid document");
        NodeFS.writeFileSync(third!, String.raw`{\rtf1 Third}`);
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

  it.effect.each([
    [
      "text symbols",
      String.raw`{\rtf1\ansi Pages 1\endash 5\emdash\lquote left\rquote\ldblquote right\rdblquote\bullet\b End\b0 , two\zwbo words, kit 42-\zwnbo A\unknown{\*\secret\bullet hidden}}`,
      "Pages 1–5—‘left’“right”•End, two\u200bwords, kit 42-\u2060A",
    ],
    ["line break paragraphs", "{\\rtf1\\ansi First\\\nSecond\\\r\nThird}", "First\nSecond\nThird"],
    [
      "tracked deletion",
      String.raw`{\rtf1\ansi The fee is {\deleted\revauthdel1\revdttmdel1 $500}{\revised\revauth1 $700}.}`,
      "The fee is $700.",
    ],
    ["default ANSI code page", String.raw`{\rtf1\ansi\ansicpg0 Caf\'e9}`, "Café"],
    [
      "font code page before charset",
      String.raw`{\rtf1\ansi{\fonttbl{\f0\fnil\cpg1251\fcharset0 Arial;}}\f0 \'df}`,
      "Я",
    ],
    [
      "UTF-8 U+FEFF in text, nested cells and notes",
      String.raw`{\rtf1\ansi\ansicpg65001 A\'ef\'bb\'bfB C\nestcell\'ef\'bb\'bfD E{\footnote \'ef\'bb\'bf}F{\footnote x\'ef\'bb\'bf }}`,
      "A\uFEFFB C \uFEFFD E[Note: \uFEFF]F[Note: x\uFEFF]",
    ],
    [
      "table cells with several paragraphs",
      String.raw`{\rtf1\ansi Stock\par\trowd\cellx2000\cellx4000\pard\intbl Item\cell Qty\cell\row\trowd\cellx2000\cellx4000\pard\intbl Apples\par\pard\intbl green\cell 3\cell\row\pard After\par}`,
      "Stock\nItem\tQty\t\nApples green\t3\t\nAfter",
    ],
  ] as const)("extracts RTF text: %s", ([name, source, expected]) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, `${name}.rtf`);
      NodeFS.writeFileSync(path, source);
      expect(yield* Effect.promise(() => extractDocumentText(path, ".rtf"))).toBe(expected);
      expect(yield* (yield* DocumentText.DocumentText).ensure(path)).toBe(extractedTextPath(path));
      expect(NodeFS.readFileSync(extractedTextPath(path), "utf8")).toBe(expected);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([false])("limits the child heap for standalone=%s", (standalone) =>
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
          const path = NodePath.join(config.attachmentsDir, "heap.rtf");
          NodeFS.writeFileSync(path, String.raw`{\rtf1 hello}`);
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

  it.effect("extracts notebook cells and outputs once and keeps both readable paths", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const file = {
        ...attachment,
        id: attachment.id.replace(/txt$/, "ipynb"),
        name: "survey.ipynb",
        mimeType: "application/x-ipynb+json",
      };
      const path = NodePath.join(config.attachmentsDir, `${file.id}.ipynb`);
      const rawSource = String.raw`\begin{tabular}{lr} North & 120 \\ \end{tabular}`;
      const record = "North\n\n\nSouth";
      const code = [`record = """${record}"""\n`, "print(43 * 7)\n", "print(record)"];
      const notebook = JSON.stringify({
        cells: [
          { cell_type: "markdown", source: ["# Survey\n", "Vessel: Larkspur"] },
          {
            cell_type: "code",
            source: code,
            outputs: [
              { output_type: "stream", name: "stdout", text: "\u001b[32m301\u001b[0m\n" },
              { output_type: "stream", name: "stdout", text: [record, "\n"] },
              { output_type: "stream", name: "stdout", text: "Status: 10%" },
              { output_type: "stream", name: "stdout", text: ["\r", "Status: Done\n"] },
              { output_type: "stream", name: "stdout", text: "Waiting…\r\u001b[2KFinished\n" },
              {
                output_type: "stream",
                name: "stderr",
                text: [
                  "\r\u001b[32m 10%|#         |\u001b[0m",
                  "\r\u001b[32m100%|##########|\u001b[0m\n",
                  "done\r",
                  "\n",
                ],
              },
              {
                output_type: "display_data",
                data: { "text/plain": ["\u001b[", "33m42\u001b[0m\n", "Next line"] },
                metadata: {},
              },
              {
                output_type: "display_data",
                data: { "text/plain": "raw\rvalue" },
                metadata: {},
              },
              {
                output_type: "display_data",
                data: { "text/markdown": ["| Region | Tonnes |\n", "| North | 120 |"] },
                metadata: {},
              },
              {
                output_type: "display_data",
                data: { "text/plain": "", "text/markdown": "**No missing readings**" },
                metadata: {},
              },
              {
                output_type: "display_data",
                data: { "text/plain": "\0", "text/markdown": "**Complete**" },
                metadata: {},
              },
              {
                output_type: "execute_result",
                execution_count: 2,
                data: { "text/markdown": "*Markdown summary*", "text/plain": "Plain summary" },
                metadata: {},
              },
              {
                output_type: "display_data",
                data: { "image/png": "iVBORw0KGgo=", "text/html": "<script>chart()</script>" },
                metadata: {},
              },
              {
                output_type: "error",
                ename: "\u001b[31mZeroDivisionError\u001b[0m",
                evalue: "\u001b[31mdivision by zero\u001b[0m",
                traceback: [
                  "\u001b[32mCell In[1], line 1\u001b[0m",
                  "",
                  "\u001b[31m----> 1 1 / 0\u001b[0m",
                  "ZeroDivisionError: division by zero",
                ],
              },
            ],
          },
          { cell_type: "raw", source: [rawSource] },
          { cell_type: "code", source: "total = 42", execution_count: null, outputs: [] },
          {
            cell_type: "code",
            source: "display(chart)",
            execution_count: 3,
            outputs: [
              {
                output_type: "display_data",
                data: { "image/png": "iVBORw0KGgo=" },
                metadata: {},
              },
            ],
          },
        ],
      });
      const notebookWithBom = `\uFEFF${notebook}`;
      NodeFS.writeFileSync(path, notebookWithBom);
      const answers = yield* appendUserInputAttachmentPaths({
        answers: { q: "Read this" },
        attachmentsDir: config.attachmentsDir,
        attachmentsByQuestionId: { q: [file] },
      });
      expect(answers.q).toContain(`text extracted to: ${JSON.stringify(path + ".txt")}`);
      expect(NodeFS.readFileSync(`${path}.txt`, "utf8")).toContain("Vessel: Larkspur");
      const extracted = NodeFS.readFileSync(`${path}.txt`, "utf8");
      expect(extracted).toContain(
        `## Cell 2 (code)\n${code.join("")}\nOutput:\n301\n${record}\nStatus: Done\nFinished\n`,
      );
      expect(extracted).not.toContain("Status: 10%");
      expect(extracted).toContain("100%|##########|\ndone\n");
      expect(extracted).not.toContain("10%|#");
      expect(extracted).toContain("42\nNext line");
      expect(extracted).toContain("raw\rvalue");
      expect(extracted).toContain("| Region | Tonnes |\n| North | 120 |\n");
      expect(extracted).toContain("**No missing readings**");
      expect(extracted).toContain("**Complete**");
      expect(extracted).toContain("Plain summary\nZeroDivisionError: division by zero");
      expect(extracted).not.toContain("*Markdown summary*");
      expect(extracted).not.toContain("iVBORw0KGgo");
      expect(extracted).not.toContain("<script>");
      expect(extracted).toContain(`## Cell 3 (raw)\n${rawSource}`);
      expect(extracted).toContain("## Cell 4 (code)\ntotal = 42\n\n## Cell 5 (code)");
      expect(extracted).toMatch(/## Cell 5 \(code\)\ndisplay\(chart\)$/u);
      expect(extracted).toContain(
        "ZeroDivisionError: division by zero\nCell In[1], line 1\n\n----> 1 1 / 0\nZeroDivisionError: division by zero",
      );
      expect(extracted).not.toContain("\u001b");
      expect(NodeFS.readFileSync(path, "utf8")).toBe(notebookWithBom);
      const before = NodeFS.statSync(path + ".txt").mtimeMs;
      // A changed binary would fail parsing if the cached extraction were not reused.
      NodeFS.writeFileSync(path, "invalid notebook");
      const documents = yield* DocumentText.DocumentText;
      const results = yield* Effect.all([documents.ensure(path), documents.ensure(path)], {
        concurrency: "unbounded",
      });
      expect(results).toEqual([path + ".txt", path + ".txt"]);
      expect(NodeFS.statSync(path + ".txt").mtimeMs).toBe(before);
      yield* Effect.gen(function* () {
        const cleanup = yield* Cleanup.ResourceCleanupService;
        yield* cleanup.cleanupAttachments([file.id]);
        expect(NodeFS.existsSync(path)).toBe(false);
        expect(NodeFS.existsSync(path + ".txt")).toBe(false);
        NodeFS.writeFileSync(path + ".txt", "orphaned extraction");
        yield* cleanup.cleanupAttachments([file.id]);
        expect(NodeFS.existsSync(path + ".txt")).toBe(false);
      }).pipe(
        Effect.provide(
          Cleanup.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(TerminalManager.TerminalManager)({}),
                Layer.mock(PreviewManager.PreviewManager)({}),
                Layer.mock(DeviceService.DeviceService)({}),
                Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              ),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "preserves corrupt documents, PDFs and unknown binaries without an extracted path",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        for (const extension of ["docx", "ipynb", "zip", "pdf"]) {
          const file = {
            ...attachment,
            id: attachment.id.replace(/txt$/, extension),
            name: `broken.${extension}`,
          };
          const path = NodePath.join(config.attachmentsDir, `${file.id}.${extension}`);
          NodeFS.writeFileSync(path, "invalid document");
          const answers = yield* appendUserInputAttachmentPaths({
            answers: {},
            attachmentsDir: config.attachmentsDir,
            attachmentsByQuestionId: { q: [file] },
          });
          expect(answers.q).toContain(JSON.stringify(path));
          expect(answers.q).not.toContain("text extracted");
          expect(NodeFS.existsSync(`${path}.txt`)).toBe(false);
          expect(NodeFS.readFileSync(path, "utf8")).toBe("invalid document");
        }
      }).pipe(Effect.provide(layer)),
  );

  it.effect("preserves office structure and EPUB reading order with bounded archives", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const drawing =
        '<draw:custom-shape text:anchor-type="as-char"><svg:desc>Dock map</svg:desc></draw:custom-shape>';
      const ops = "http://www.idpf.org/2007/ops";
      const math = "http://www.w3.org/1998/Math/MathML";
      const cases = [
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="a" href="a.xhtml"/></manifest><spine><itemref idref="a"/></spine></package>',
            "a.xhtml": [
              `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="${ops}"><body>`,
              "<p>Before <epub:switch>",
              `<epub:case required-namespace="${math}" required-modules="extra">skip modules</epub:case>`,
              `<epub:case required-namespace="${math}"><math xmlns="${math}"><mi>x</mi></math></epub:case>`,
              `<epub:case required-namespace="${math}">skip second case</epub:case>`,
              "<epub:default>skip math fallback</epub:default></epub:switch> after</p>",
              '<p><epub:switch><epub:case required-namespace="urn:unsupported">skip unsupported</epub:case>',
              "<epub:default>Fallback</epub:default></epub:switch></p>",
              "</body></html>",
            ].join(""),
          },
          expected: ["Before x after\nFallback"],
          absent: ["skip "],
        },
        {
          ext: "epub",
          bounded: true,
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="a" href="a.xhtml"/></manifest><spine><itemref idref="a"/></spine></package>',
            "a.xhtml":
              '<html xmlns="http://www.w3.org/1999/xhtml"><body><div>Intro<p>Body paragraph</p></div><ul><li>Summary<p>Details</p></li></ul><div>Intro<h2><span hidden="hidden">Draft heading</span></h2><h2>Section Title</h2></div><table><tr><td>First<p>Second</p></td><td>Neighbor</td></tr></table>' +
              '<div>Intro<details open="open"><summary><strong>Supported</strong> files</summary>JPEG <em>files</em> only.</details>Next section</div></body></html>',
          },
          expected: [
            "## Chapter 1\nIntro\nBody paragraph",
            "Summary\nDetails",
            "Intro\n## Section Title",
            "First Second\tNeighbor",
            "Intro\nSupported files\nJPEG files only.\nNext section",
          ],
        },
        {
          ext: "epub",
          bounded: true,
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="a" href="dawn.xht" media-type="application/xhtml+xml"/><item id="b" href="dusk.xht" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
            "dawn.xht":
              '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Take the 07:15 ferry.</p></body></html>',
            "dusk.xht":
              '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Meet at Pier 8.</p></body></html>',
          },
          expected: ["## Chapter 1\nTake the 07:15 ferry.\n\n## Chapter 2\nMeet at Pier 8."],
          absent: ["Skipped document part"],
        },
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml":
              '<container><rootfile full-path="OEBPS/my%20package" media-type="application/oebps-package+xml"/></container>',
            "OEBPS/my package":
              '<package><manifest><item id="a" href="a.xhtml"/></manifest><spine><itemref idref="a"/></spine></package>',
            "OEBPS/a.xhtml": "<html><body><p>Take the 07:15 ferry.</p></body></html>",
          },
          expected: ["## Chapter 1\nTake the 07:15 ferry."],
          absent: ["Skipped document part"],
        },
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="schedule" href="schedule.csv" media-type="text/csv" fallback="data"/>' +
              '<item id="data" href="schedule.xml" media-type="application/vnd.example.schedule+xml" fallback="book"/>' +
              '<item id="book" href="schedule.dtb" media-type="application/x-dtbook+xml" fallback="text"/>' +
              '<item id="text" href="departures.data" media-type="application/xhtml+xml" fallback="arrival"/>' +
              '<item id="arrival" href="arrival" media-type="image/svg+xml"/>' +
              '<item id="loop" href="loop.csv" media-type="text/csv" fallback="loop"/></manifest>' +
              '<spine><itemref idref="schedule"/><itemref idref="arrival"/><itemref idref="loop"/></spine></package>',
            "schedule.csv": "departure,07:15",
            "schedule.xml": "<data>Raw schedule metadata</data>",
            "schedule.dtb": "<dtbook><p>Unloaded DTBook copy</p></dtbook>",
            "departures.data": "<html><body><p>Take the 07:15 ferry.</p></body></html>",
            arrival: '<svg xmlns="http://www.w3.org/2000/svg"><text>Meet at Pier 8.</text></svg>',
          },
          expected: [
            "## Chapter 1\nTake the 07:15 ferry.\n\n## Chapter 2\nMeet at Pier 8.",
            "[Skipped document part: chapter 3 (missing or invalid XML).]",
          ],
          absent: ["Raw schedule metadata"],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Before</w:t></w:r><w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>Box text</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r><w:r><w:t>After</w:t></w:r></w:p></w:body></w:document>',
          },
          expected: ["Before\nBox text\nAfter"],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            // Pretty-printed WordprocessingML: only <w:t> text is document content.
            "word/document.xml":
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\n  <w:body>\n    <w:p>\n      <w:r>\n        <w:t xml:space="preserve">Invoice </w:t>\n      </w:r>\n      <w:r>\n        <w:rPr>\n          <w:b/>\n        </w:rPr>\n        <w:t>INV-</w:t>\n      </w:r>\n      <w:r>\n        <w:t xml:space="preserve">0042: $1</w:t>\n      </w:r>\n      <w:r>\n        <w:rPr>\n          <w:b/>\n        </w:rPr>\n        <w:t>200</w:t>\n      </w:r>\n      <w:r>\n        <w:t xml:space="preserve"> due.</w:t>\n      </w:r>\n    </w:p>\n  </w:body>\n</w:document>',
          },
          expected: ["Invoice INV-0042: $1200 due."],
        },
        {
          ext: "epub",
          bounded: true,
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
            "chapter.xhtml":
              '<html xmlns="http://www.w3.org/1999/xhtml"><body><h2><span>&shy;</span></h2><h2>&#x200B;</h2><h2>&#x7F;</h2><h2>De&shy;partures &#x1F469;&#x200D;&#x1F4BB;</h2><p>Board<em>&shy;</em><img alt="Anchor symbol"/>&shy;here.</p><p>Dock<img alt="&shy;Anchor&shy;"/>now.</p><p>Stop!&shy;<img alt="Anchor"/>.</p><p>Fare: <img alt="$"/>10.</p></body></html>',
          },
          // Soft hyphens are kept but do not decide whether a description touches a word.
          expected: [
            "## Chapter 1\n\u00ad\n\u200b\n\u007f\n## De\u00adpartures 👩\u200d💻\nBoard\u00ad Anchor symbol \u00adhere.\nDock \u00adAnchor\u00ad now.\nStop!\u00adAnchor.\nFare: $10.",
          ],
        },
        {
          ext: "epub",
          bounded: true,
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
            "chapter.xhtml":
              '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Guide</title></head><body><ol><li>Before boarding<div><ul><li>Check passports</li></ul></div></li></ol>Intro<ul><li>Read the checklist</li></ul><dl><dt>Visa</dt><dd>Requirements<ul><li>Photo</li></ul></dd></dl><div>Carry<dl><dt>Passport</dt><dd>Required</dd></dl></div><div>Leave <ul></ul>room</div><div>Keep <ul><li hidden="">Draft</li></ul>walking</div><div>Safety note<blockquote>Check the gate.</blockquote>Continue to the terminal.</div><div>Keep some <blockquote></blockquote>space.</div><div>Arrive at the platform.<hr/>Collect your luggage.</div><div>One<hr hidden=""/> scene.</div><div>Check the time.<hr/></div><div>Board promptly.</div><div>Example<hr/><pre>  <code>check()</code></pre></div></body></html>',
          },
          expected: [
            "Before boarding\nCheck passports",
            "Intro\nRead the checklist",
            "Requirements\nPhoto",
            "Carry\nPassport\nRequired",
            "Leave room",
            "Keep walking",
            "Safety note\nCheck the gate.\nContinue to the terminal.",
            "Keep some space.",
            "Arrive at the platform.\nCollect your luggage.",
            "One scene.",
            "Check the time.\nBoard promptly.",
            "Example\n  check()",
          ],
        },
        {
          ext: "epub",
          bounded: true,
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
            "chapter.xhtml":
              '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Guide</title></head><body><table><tr><th>Region</th><th>Month</th><th>Revenue</th></tr><tr><td rowspan="2">North</td><td>June</td><td>400</td></tr><tr><td>July</td><td>520</td></tr></table></body></html>',
          },
          expected: ["North\tJune\t400\n\tJuly\t520"],
        },
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml":
              '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
            "book.opf":
              '<package version="2.0"><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
            "chapter.xhtml":
              '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">' +
              '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Market report</title></head><body><table>' +
              "<caption>Revenue by region</caption><thead><tr><th>Region</th><th>Revenue</th></tr></thead>" +
              "<tfoot><tr><th>Total</th><td>42</td></tr></tfoot>" +
              "<tbody><tr><td>East</td><td>18</td></tr></tbody><tbody><tr><td>West</td><td>24</td></tr></tbody></table></body></html>",
          },
          expected: ["Revenue by region\nRegion\tRevenue\nEast\t18\nWest\t24\nTotal\t42"],
        },
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
            "chapter.xhtml":
              '<html xmlns="http://www.w3.org/1999/xhtml"><body><div>Example command:<pre><code>git status --short\n  git log -1</code></pre><p>Inspect the output.</p></div></body></html>',
          },
          expected: ["Example command:\ngit status --short\n  git log -1\nInspect the output."],
        },
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
            "chapter.xhtml":
              '<html xmlns="http://www.w3.org/1999/xhtml"><body><figure><img alt="Map of the river"/><figcaption>Figure 1. River crossings</figcaption></figure><p>Water levels rose in May.</p>' +
              '<section>Choose your route.<figure><img alt="Map of the north pier"/></figure>Continue to the gate.</section><section>Keep <figure></figure>reading.</section></body></html>',
          },
          expected: [
            "Map of the river\nFigure 1. River crossings\nWater levels rose in May.",
            "Choose your route.\nMap of the north pier\nContinue to the gate.\nKeep reading.",
          ],
        },
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
            "chapter.xhtml": [
              '<html xmlns="http://www.w3.org/1999/xhtml"><body>',
              "<div>Departure information.<aside>Check local time.</aside>Board promptly.</div>",
              "<div>Keep <aside></aside>walking.</div>",
              "<div>Contact the duty editor.<address><strong>Harbor Office</strong><br/>Pier 7</address>Include your reference.</div>",
              "<section>Updated timetable.<header><strong>Harbor departures</strong></header>Confirm your berth.<footer>Source: Harbor Office</footer>Keep this guide.</section>",
              "<section>Keep <header></header><footer></footer>reading.</section>",
              '<p>The expression <m:math xmlns:m="http://www.w3.org/1998/Math/MathML"><m:semantics>',
              "<m:mrow><m:mi>x</m:mi><m:mo>+</m:mo><m:mi>y</m:mi></m:mrow>",
              '<m:annotation encoding="application/x-tex">x+y</m:annotation>',
              '<m:annotation-xml encoding="application/mathml-content+xml"><m:apply><m:plus/><m:ci>x</m:ci><m:ci>y</m:ci></m:apply></m:annotation-xml>',
              "</m:semantics></m:math> is symmetric.</p>",
              "</body></html>",
            ].join(""),
          },
          expected: [
            "Departure information.\nCheck local time.\nBoard promptly.\nKeep walking.",
            "Contact the duty editor.\nHarbor Office\nPier 7\nInclude your reference.",
            "Updated timetable.\nHarbor departures\nConfirm your berth.\nSource: Harbor Office\nKeep this guide.\nKeep reading.",
            "The expression x+y is symmetric.",
          ],
        },
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
            "chapter.xhtml": [
              '<html xmlns="http://www.w3.org/1999/xhtml"><body>',
              "<div>Deposit: $100<div>Balance: $500</div></div>",
              "<div>Purchased in June<section>Delivered in July</section></div>",
              "<div>Keep <div></div>walking</div>",
              "<div>Order <span>number</span> 42</div>",
              "<div>Name<div>\nValue</div></div>",
              "<div>Note<div>  <em>indented</em></div></div>",
              "<section>Summary of decisions.<article><strong>Motion 12 carried.</strong></article><article><em>Motion 13 deferred.</em></article>Meeting adjourned.</section>",
              "<div>Keep <article></article>reading.</div>",
              '<section>Choose a route.<nav><a href="#east">East pier</a> | <a href="#west">West pier</a></nav>All departures are in local time.</section>',
              "<div>Keep <nav></nav>walking.</div>",
              '<div>Keep<x:nav xmlns:x="urn:example"> this </x:nav>inline.</div>',
              "<div>Harbor directions.<main><strong>Use the north pier.</strong></main>Boats depart at noon.</div>",
              '<div>Keep<x:main xmlns:x="urn:example"> this </x:main>inline too.</div>',
              "<div>The Harbour Book<center>A Novel</center><center>By Ada Lovelace</center>First printing.</div>",
              '<div>Keep<x:center xmlns:x="urn:example"> this </x:center>inline as well.</div>',
              "</body></html>",
            ].join(""),
          },
          expected: [
            "Deposit: $100\nBalance: $500\n",
            "Purchased in June\nDelivered in July\n",
            "Keep \nwalking\n",
            "Order number 42",
            "Name\nValue",
            "Note\n  indented",
            "Summary of decisions.\nMotion 12 carried.\nMotion 13 deferred.\nMeeting adjourned.\nKeep reading.",
            "Choose a route.\nEast pier | West pier\nAll departures are in local time.\nKeep walking.\nKeep this inline.",
            "Harbor directions.\nUse the north pier.\nBoats depart at noon.\nKeep this inline too.",
            "The Harbour Book\nA Novel\nBy Ada Lovelace\nFirst printing.\nKeep this inline as well.",
          ],
        },
        // A prefixed span attribute is foreign markup, not an XHTML span.
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
            "chapter.xhtml":
              '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:x="urn:x"><body><table><tr><td x:colspan="2" x:rowspan="2">A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr></table></body></html>',
          },
          expected: ["A\tB\nC\tD"],
        },
        // Cells past the column limit truncate only when they hold text.
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
            "chapter.xhtml":
              '<html xmlns="http://www.w3.org/1999/xhtml"><body><table><tr><td>Heading</td><td rowspan="2" colspan="513"/></tr><tr><td>Next row</td></tr></table><p>After the table</p></body></html>',
          },
          expected: ["Heading", "Next row", "After the table"],
          absent: ["[Extracted text truncated"],
        },
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
            "chapter.xhtml":
              '<html xmlns="http://www.w3.org/1999/xhtml"><body><table><tr><td colspan="513">Heading</td><td>Out of range</td></tr></table><p>After the table</p></body></html>',
          },
          expected: ["Heading", "[Extracted text truncated"],
          absent: ["Out of range", "After the table"],
        },
        {
          ext: "epub",
          bounded: true,
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
            "chapter.xhtml":
              '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Guide</title></head><body><div>Quarterly revenue<table><tr><th>Month</th><th>Revenue</th></tr><tr><td>June</td><td>400</td></tr></table></div></body></html>',
          },
          expected: ["Quarterly revenue\nMonth\tRevenue"],
        },
        // Word stores object layout and field data outside the visible document text.
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w" xmlns:wp="urn:wp" xmlns:wp14="urn:wp14" xmlns:mc="urn:mc"><w:body><w:p><w:r><w:t>Total cost is </w:t><w:drawing><wp:anchor><wp:positionH><wp:posOffset>1905000</wp:posOffset></wp:positionH><wp:positionV><wp:posOffset>-635</wp:posOffset></wp:positionV><wp14:sizeRelH><wp14:pctWidth>0</wp14:pctWidth></wp14:sizeRelH><wp14:sizeRelV><wp14:pctHeight>0</wp14:pctHeight></wp14:sizeRelV></wp:anchor></w:drawing><w:t>42 EUR.</w:t></w:r></w:p></w:body></w:document>',
          },
          expected: ["Total cost is 42 EUR."],
          absent: ["1905000", "-635", "0042"],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w" xmlns:wp="urn:wp" xmlns:wp14="urn:wp14" xmlns:mc="urn:mc"><w:body><w:p><mc:AlternateContent><mc:Choice Requires="cx"><w:drawing><wp:anchor><wp:positionH><wp:posOffset>1905000</wp:posOffset></wp:positionH><wp:positionV><wp:posOffset>-635</wp:posOffset></wp:positionV><wp14:sizeRelH><wp14:pctWidth>0</wp14:pctWidth></wp14:sizeRelH><wp14:sizeRelV><wp14:pctHeight>0</wp14:pctHeight></wp14:sizeRelV></wp:anchor></w:drawing><cx:chart/></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>Chart caption</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:p></w:body></w:document>',
          },
          expected: ["Chart caption"],
          absent: ["1905000", "-635"],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w" xmlns:wp="urn:wp" xmlns:wp14="urn:wp14" xmlns:mc="urn:mc"><w:body><w:p><w:r><w:t>As shown </w:t><w:fldChar><w:fldData>RU5ETk9URQ==</w:fldData></w:fldChar><w:t>(Smith 2020) earlier.</w:t></w:r></w:p></w:body></w:document>',
          },
          expected: ["As shown (Smith 2020) earlier."],
          absent: ["RU5ETk9URQ=="],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml": "<document><p>Readable despite embedded media</p></document>",
            "word/media/black.bmp": "\0".repeat(64 * 1024),
            "word/embeddings/unused.bin": "\0".repeat(33 * 1024 * 1024),
          },
          expected: ["Readable despite embedded media"],
          absent: ["[Extracted text truncated"],
        },
        ...["/word/../word/document2.xml", "word/document2.xml"].map((target) => ({
          ext: "docx",
          bounded: true,
          parts: {
            "_rels/.rels": `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${target}"/></Relationships>`,
            "word/document.xml": "<document><p>Stale draft</p></document>",
            "word/document2.xml": "<document><p>Launch moves to 3 March.</p></document>",
          },
          expected: ["Launch moves to 3 March."],
          absent: ["Stale draft", "[Skipped document part"],
        })),
        {
          ext: "docx",
          bounded: true,
          parts: {
            "_rels/.rels":
              '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/WORD/DOCUMENT.XML"/></Relationships>',
            "word/document.xml": "<document><p>Launch moves to 3 March.</p></document>",
          },
          expected: ["Launch moves to 3 March."],
          absent: ["[Skipped document part"],
        },
        ...[false, true].map((deep) => ({
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml": `<document>${deep ? "<div>".repeat(129) + "Lost" + "</div>".repeat(129) : `<body><tbl><tr><tc><p><r><t>Kept</t></r></p></tc></tr><tr><tc><p><r><t>Partial</t></r>${"<r/>".repeat(200_001)}<r><t>Lost</t></r></p></tc></tr></tbl></body>`}</document>`,
          },
          expected: [
            ...(deep ? [] : ["Kept"]),
            "[Extracted text truncated at document extraction limits.]",
          ],
          absent: ["Partial", "Lost"],
        })),
        ...["p", "h2"].map((block) => ({
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><item id="a" href="a.xhtml"/><item id="b" href="b.xhtml"/><itemref idref="a"/><itemref idref="b"/></package>',
            "a.xhtml": `<html><body><p>Kept</p><${block}>Partial${"<span/>".repeat(200_001)}Lost</${block}></body></html>`,
            "b.xhtml": "<html><p>After</p></html>",
          },
          expected: ["Kept", "[Extracted text truncated at document extraction limits.]"],
          absent: ["Partial", "Lost", "After"],
        })),
        ...[false, true].map((sharedStrings) => ({
          ext: "xlsx",
          bounded: true,
          parts: {
            "xl/workbook.xml":
              '<workbook><sheet name="Large" r:id="a"/><sheet name="Later" r:id="b"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/><Relationship Id="b" Target="worksheets/b.xml"/><Relationship Id="s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>',
            "xl/sharedStrings.xml": `<sst><si><t>Kept</t></si>${sharedStrings ? `<si><t>Partial</t>${"<r/>".repeat(200_001)}</si>` : "<si><t>Lost</t></si>"}</sst>`,
            "xl/worksheets/a.xml": `<worksheet><row><c t="s"><v>0</v></c></row><row>${sharedStrings ? "" : `<c><v>Partial</v></c>${"<c/>".repeat(200_001)}`}<c t="s"><v>1</v></c></row></worksheet>`,
            "xl/worksheets/b.xml": "<worksheet><row><c><v>After</v></c></row></worksheet>",
          },
          expected: ["Kept", "[Extracted text truncated at document extraction limits.]"],
          absent: ["Partial", "Lost", "After"],
        })),
        {
          ext: "xlsx",
          bounded: true,
          parts: {
            "xl/workbook.xml":
              '<workbook><sheet name="First" r:id="a"/><sheet name="Second" r:id="b"/><sheet name="Third" r:id="c"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/><Relationship Id="b" Target="worksheets/b.xml"/><Relationship Id="c" Target="worksheets/c.xml"/></Relationships>',
            "xl/worksheets/a.xml": `<worksheet><row><c><v>Sheet1Kept</v></c></row><row>${"<c/>".repeat(149_990)}</row></worksheet>`,
            "xl/worksheets/b.xml": `<worksheet><row><c><v>Sheet2Middle</v></c></row><row>${"<c/>".repeat(149_990)}</row></worksheet>`,
            "xl/worksheets/c.xml": `<worksheet><row>${"<c/>".repeat(149_990)}<c><v>Sheet3Dropped</v></c></row></worksheet>`,
          },
          expected: ["Sheet1Kept", "[Extracted text truncated at document extraction limits.]"],
          absent: ["Sheet3Dropped"],
        },
        {
          ext: "odt",
          parts: {
            "content.xml": `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><draw:frame><draw:image/><svg:title>FirstLabel</svg:title>${"<svg:desc>x</svg:desc>".repeat(1_999)}</draw:frame></office:text></office:body></office:document-content>`,
          },
          expected: ["FirstLabel"],
          absent: ["[Extracted text truncated"],
        },
        {
          ext: "pptx",
          bounded: true,
          parts: {
            "ppt/presentation.xml": `<presentation><sldIdLst>${Array.from(
              { length: 65 },
              (_, index) => `<sldId id="${index + 1}" r:id="reused"/>`,
            ).join("")}</sldIdLst></presentation>`,
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="reused" Target="slides/shared.xml"/></Relationships>',
            "ppt/slides/shared.xml": `<sld><p><r><t>Repeated slide text</t></r></p><!--${" ".repeat(1024 * 1024)}--></sld>`,
          },
          expected: [
            "Repeated slide text",
            "[Extracted text truncated at document extraction limits.]",
          ],
          absent: ["## Slide 65"],
          occurrences: { text: "Repeated slide text", count: 63 },
        },
        {
          ext: "pptx",
          bounded: true,
          parts: {
            "ppt/presentation.xml":
              '<presentation><sldIdLst><sldId id="1" r:id="s1"/><sldId id="2" r:id="s2"/><sldId id="3" r:id="s3"/><sldId id="4" r:id="s4"/></sldIdLst></presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="s1" Target="slides/s1.xml"/><Relationship Id="s2" Target="slides/s2.xml"/><Relationship Id="s3" Target="slides/s3.xml"/><Relationship Id="s4" Target="slides/s4.xml"/></Relationships>',
            "ppt/slides/s1.xml": "<sld><p><r><t>Slide1Text</t></r></p></sld>",
            "ppt/slides/s2.xml": "<sld><p><r><t>Slide2Text</t></r></p></sld>",
            "ppt/slides/s3.xml": "<sld><p><r><t>Slide3Text</t></r></p></sld>",
            "ppt/slides/s4.xml": "<sld><p><r><t>Slide4ShouldNotRun</t></r></p></sld>",
            "ppt/slides/_rels/s1.xml.rels":
              '<Relationships><Relationship Id="n1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/n1.xml"/></Relationships>',
            "ppt/slides/_rels/s2.xml.rels":
              '<Relationships><Relationship Id="n1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/n1.xml"/></Relationships>',
            "ppt/slides/_rels/s3.xml.rels":
              '<Relationships><Relationship Id="n1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/n1.xml"/></Relationships>',
            "ppt/notesSlides/n1.xml": `<notes><p><r><t>CachedNoteText</t></r>${"<r/>".repeat(140_000)}</p></notes>`,
          },
          expected: [
            "Slide1Text",
            "CachedNoteText",
            "[Extracted text truncated at document extraction limits.]",
          ],
          absent: ["Slide4ShouldNotRun"],
        },
        {
          ext: "ods",
          parts: {
            "content.xml":
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Sheet"><table:table-row table:number-rows-repeated="+2"><table:table-cell table:number-columns-repeated=" +02 "><text:p>Quarter<text:s text:c="+2"/>one</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
          },
          exact: "## Sheet: Sheet\nQuarter one\tQuarter one\nQuarter one\tQuarter one",
          expected: [],
        },
        {
          ext: "ods",
          parts: {
            "content.xml":
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Sheet"><table:table-row><table:table-cell><text:p>Hello<text:s text:c="0"/>World</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
          },
          exact: "## Sheet: Sheet\nHelloWorld",
          expected: [],
        },
        ...["ods", "odt", "odp", "docx"].flatMap((ext) =>
          [false, true].map((rows) => ({
            ext,
            bounded: true,
            parts: {
              [ext === "docx" ? "word/document.xml" : "content.xml"]:
                `<document><page><table><table-row${rows ? ' number-rows-repeated="10001"' : ""}><table-cell${rows ? "" : ' number-columns-repeated="513"'}><p>Repeated value</p></table-cell></table-row></table></page></document>`,
            },
            expected: [
              "Repeated value",
              "[Extracted text truncated at document extraction limits.]",
            ],
            occurrences: { text: "Repeated value", count: rows ? 10_000 : 512 },
          })),
        ),
        ...["ods", "odt", "odp", "docx"].map((ext) => ({
          ext,
          bounded: true,
          parts: {
            [ext === "docx" ? "word/document.xml" : "content.xml"]:
              `<document><page><table><table-row><table-cell><p>Kept</p></table-cell><table-cell number-columns-repeated="16383"> \n <p> \t </p> <s c="1048575"/> </table-cell></table-row><table-row number-rows-repeated="1048575"><table-cell> \n <p> \t </p> </table-cell></table-row></table></page></document>`,
          },
          expected: ["Kept"],
          absent: ["[Extracted text truncated", "\t"],
        })),
        ...["ods", "odt", "odp"].map((ext) => ({
          ext,
          bounded: true,
          parts: {
            "content.xml": `<document><page><table><table-row>
              <table-cell office:value-type="string" office:string-value="Harbor"/>
              <table-cell office:value-type="boolean" office:boolean-value="false"/>
              <table-cell office:value-type="date" office:date-value="2026-10-20"/>
              <table-cell office:value-type="time" office:time-value="PT2H30M"/>
              <table-cell office:value-type="currency" office:value="125.50" office:currency="USD"/>
              <table-cell office:value-type="percentage" office:value="0.25"/>
              <table-cell office:value-type="float" office:value="0"/>
              <table-cell office:value-type="string" office:string-value="Fallback"><p> \n </p></table-cell>
              <table-cell office:value-type="string" office:string-value="Unshown"><p>Displayed</p></table-cell>
              <table-cell office:value-type="void" office:value="Unshown"/>
              <table-cell office:value-type="currency" office:value=" " office:currency="Unshown"/>
              <table-cell office:value-type="percentage" office:value=" "/>
            </table-row></table></page></document>`,
          },
          expected: [
            "Harbor\tfalse\t2026-10-20\tPT2H30M\t125.50 USD\t0.25 [ODF value-type=percentage]\t0\tFallback\tDisplayed",
          ],
          absent: ["Unshown", "[Extracted text truncated"],
        })),
        ...[false, true].map((rows) => ({
          ext: "xlsx",
          bounded: true,
          parts: {
            "xl/workbook.xml": '<workbook><sheet name="Limited" r:id="a"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/></Relationships>',
            "xl/worksheets/a.xml": `<worksheet>${rows ? "<row><c><v>7</v></c></row>".repeat(10_001) : '<row><c r="A1"><v>7</v></c><c r="SS1"><v>Beyond</v></c></row>'}</worksheet>`,
          },
          expected: ["7", "[Extracted text truncated at document extraction limits.]"],
          absent: ["Beyond"],
        })),
        {
          ext: "xlsx",
          bounded: true,
          parts: {
            "xl/workbook.xml": '<workbook><sheet name="Padding" r:id="a"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/></Relationships>',
            "xl/sharedStrings.xml": "<sst><si><t> \n </t></si><si><t>Present</t></si></sst>",
            "xl/worksheets/a.xml": `<worksheet>${'<row><c t="s"><v>0</v></c><c r="XFD1" t="inlineStr"><is><t> \t </t></is></c></row>'.repeat(10_001)}<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c r="XFD2"><v> \n </v></c></row></worksheet>`,
          },
          expected: ["Present"],
          absent: ["[Extracted text truncated"],
        },
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><item id="bad" href="ch%ZZ.xhtml"/><item id="good" href="good.svg"/><itemref idref="bad"/><itemref idref="good"/></package>',
            "good.svg":
              '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xh="http://www.w3.org/1999/xhtml" xmlns:meta="urn:example" width="320" height="80"><text>Readable SVG chapter</text>' +
              '<foreignObject width="320" height="80"><div xmlns="http://www.w3.org/1999/xhtml" meta:xmlns="urn:example">' +
              "<p>Visible caption</p><template><p>Draft SVG caption</p></template>" +
              "<xh:template>Draft prefixed caption</xh:template>" +
              "<meta:template>Foreign caption</meta:template></div></foreignObject></svg>",
          },
          expected: [
            "Readable SVG chapter",
            "Visible caption",
            "Foreign caption",
            "[Skipped document part: chapter 1 (missing or invalid XML).]",
          ],
          absent: ["Draft SVG caption", "Draft prefixed caption", "[Extracted text truncated"],
        },
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="ch" href="ch.xhtml"/><item id="fig" href="fig.svg"/></manifest><spine><itemref idref="ch"/><itemref idref="fig"/></spine></package>',
            "ch.xhtml":
              '<html xmlns="http://www.w3.org/1999/xhtml"><body>' +
              '<svg xmlns="http://www.w3.org/2000/svg" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:meta="urn:example">' +
              "<metadata><rdf:RDF><dc:format>image/svg+xml</dc:format><dc:title>Matplotlib v3.11.2</dc:title></rdf:RDF></metadata>" +
              "<title>Revenue chart</title><desc>Quarterly totals</desc><text>Q4 Revenue</text>" +
              "<g><metadata>Nested RDF</metadata></g><meta:metadata>Foreign metadata</meta:metadata></svg>" +
              '<svg:svg xmlns:svg="http://www.w3.org/2000/svg"><svg:metadata>Prefixed SVG metadata</svg:metadata><svg:text>Prefixed label</svg:text></svg:svg>' +
              "</body></html>",
            "fig.svg":
              '<svg xmlns="http://www.w3.org/2000/svg"><metadata>Standalone SVG metadata</metadata>' +
              '<g style="display:none !important"><text>Superseded gate</text></g>' +
              '<g style="transform: translate(10px); display: none !important"><text>Closed ferry berth</text></g>' +
              '<g style="--map-options: {; display: none !important; }"><text>Harbour light</text></g>' +
              '<g style="display: none !important; --a: url(/*a); display: inline !important; --b: url(b*/)"><text>Ferry timetable</text></g>' +
              '<g style="filter: url(/maps/legend[old.svg); display: none !important"><text>Old legend</text></g>' +
              '<g style="--a: #url(/*); display: none !important; --b: url(*/)"><text>Pier notice</text></g>' +
              `<g style="display:none!important; --a:url(${" ".repeat(200_000)}"><text>Readable chapter text</text></g>` +
              '<text style="display:none!important;display:inline!important">Standalone chart</text></svg>',
          },
          expected: [
            "Revenue chart",
            "Quarterly totals",
            "Q4 Revenue",
            "Foreign metadata",
            "Prefixed label",
            "Harbour light",
            "Ferry timetable",
            "Pier notice",
            "Readable chapter text",
            "Standalone chart",
          ],
          absent: [
            "image/svg+xml",
            "Matplotlib v3.11.2",
            "Nested RDF",
            "Prefixed SVG metadata",
            "Standalone SVG metadata",
            "Superseded gate",
            "Closed ferry berth",
            "Old legend",
          ],
        },
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><item id="ch1" href="q%3F1.xhtml?x=1#sec1"/><itemref idref="ch1"/></package>',
            "q?1.xhtml": "<html><p>Encoded question mark chapter text.</p></html>",
          },
          expected: ["Encoded question mark chapter text."],
          absent: ["[Skipped document part", "[Extracted text truncated"],
        },
        ...["My%20Book/book%201.opf", "./My%20Book/draft/../book%201.opf"].map((packagePath) => ({
          ext: "epub",
          parts: {
            "META-INF/container.xml": `<container><rootfile full-path="${packagePath}"/></container>`,
            "My Book/book 1.opf":
              '<package><item id="ch1" href="ch1.xhtml"/><itemref idref="ch1"/></package>',
            "My Book/ch1.xhtml": "<html><p>Percent-encoded rootfile chapter text.</p></html>",
          },
          expected: ["Percent-encoded rootfile chapter text."],
          absent: ["[Skipped document part", "[Extracted text truncated"],
        })),
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml":
              '<container><rootfile full-path="OPS/book%201.opf"/></container>',
            "OPS/book%201.opf":
              '<package><item id="ch1" href="correct.xhtml"/><itemref idref="ch1"/></package>',
            "ops/book 1.opf":
              '<package><item id="ch1" href="other.xhtml"/><itemref idref="ch1"/></package>',
            "OPS/correct.xhtml": "<html><p>Correct primary chapter</p></html>",
            "ops/other.xhtml": "<html><p>Wrong alternate chapter</p></html>",
          },
          expected: ["Correct primary chapter"],
          absent: ["Wrong alternate chapter", "[Skipped document part"],
        },
        ...[false, true].flatMap((bom) =>
          [false, true].map((bigEndian) => {
            const encode = (source: string) => {
              const data = Buffer.from(`${bom ? "\ufeff" : ""}${source}`, "utf16le");
              return bigEndian ? data.swap16() : data;
            };
            return {
              ext: "epub",
              parts: {
                "META-INF/container.xml": encode(
                  '<?xml version="1.0" encoding="UTF-16"?><container><rootfile full-path="book.opf"/></container>',
                ),
                "book.opf": encode(
                  '<?xml version="1.0" encoding="UTF-16"?><package><item id="a" href="a.xhtml"/><itemref idref="a"/></package>',
                ),
                "a.xhtml": encode(
                  '<?xml version="1.0" encoding="UTF-16"?><html><p>UTF-16 chapter: café 日本語</p></html>',
                ),
              },
              expected: ["UTF-16 chapter: café 日本語"],
              absent: ["[Skipped document part", "[Extracted text truncated"],
            };
          }),
        ),
        {
          ext: "epub",
          bounded: true,
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><item id="bad" href="bad.xhtml"/><item id="good" href="good.xhtml"/><itemref idref="bad"/><itemref idref="good"/></package>',
            "bad.xhtml": "<html><p>Discard this broken chapter</html>",
            "good.xhtml":
              '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd"><html><p>North&nbsp;Harbor &NotEqualTilde; &CounterClockwiseContourIntegral; &amp; &lt;tag&gt; &quot;quoted&quot;</p><p><![CDATA[Literal &nbsp;]]></p><table><tr><td>&nbsp; </td></tr><tr><td>Kept&nbsp;cell</td></tr></table></html>',
          },
          expected: [
            "## Chapter 2",
            'North\u00a0Harbor ≂̸ ∳ & <tag> "quoted"',
            "Literal &nbsp;",
            "Kept cell",
            "[Skipped document part: bad.xhtml (missing or invalid XML).]",
          ],
          absent: ["Discard this broken chapter", "[Extracted text truncated"],
        },
        ...["pptx", "xlsx"].map((ext) => ({
          ext,
          bounded: true,
          parts:
            ext === "pptx"
              ? {
                  "ppt/presentation.xml":
                    '<presentation><sldIdLst><sldId r:id="bad"/><sldId r:id="good"/></sldIdLst></presentation>',
                  "ppt/_rels/presentation.xml.rels":
                    '<Relationships><Relationship Id="bad" Target="bad.xml"/><Relationship Id="good" Target="good.xml"/></Relationships>',
                  "ppt/bad.xml": "<slide><p>Discard</slide>",
                  "ppt/good.xml": "<slide><p>Healthy part</p></slide>",
                }
              : {
                  "xl/workbook.xml":
                    '<workbook><sheet name="Bad" r:id="bad"/><sheet name="Good" r:id="good"/></workbook>',
                  "xl/_rels/workbook.xml.rels":
                    '<Relationships><Relationship Id="bad" Target="bad.xml"/><Relationship Id="good" Target="good.xml"/></Relationships>',
                  "xl/bad.xml": "<worksheet><row>Discard</worksheet>",
                  "xl/good.xml":
                    '<worksheet><row><c t="inlineStr"><is><t>Healthy part</t></is></c></row></worksheet>',
                },
          expected: [
            "Healthy part",
            `[Skipped document part: ${ext === "pptx" ? "ppt" : "xl"}/bad.xml (missing or invalid XML).]`,
          ],
          absent: ["Discard", "[Extracted text truncated"],
        })),
        ...[
          "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
          "http://purl.oclc.org/ooxml/wordprocessingml/main",
        ].map((namespace) => ({
          ext: "docx",
          parts: {
            "word/document.xml":
              `<w:document xmlns:w="${namespace}"><w:body><w:p>` +
              "<w:r><w:t>次は</w:t></w:r>" +
              "<w:r><w:ruby><w:rt><w:r><w:t>とうきょう</w:t></w:r></w:rt>" +
              "<w:rubyBase><w:r><w:t>東京</w:t></w:r></w:rubyBase></w:ruby></w:r>" +
              "<w:r><w:t>から</w:t></w:r>" +
              "<w:r><w:ruby><w:rt><w:r><w:t/></w:r></w:rt>" +
              "<w:rubyBase><w:r><w:t>京都</w:t></w:r></w:rubyBase></w:ruby></w:r>" +
              "<w:r><w:t>まで。</w:t></w:r></w:p></w:body></w:document>",
          },
          expected: [],
          exact: "次は東京(とうきょう)から京都まで。",
        })),
        {
          ext: "odt",
          parts: {
            "content.xml":
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>' +
              "次は<text:ruby><text:ruby-base>東京</text:ruby-base><text:ruby-text>とうきょう</text:ruby-text></text:ruby>" +
              "から<text:ruby><text:ruby-base>京都</text:ruby-base><text:ruby-text/></text:ruby>まで。" +
              "</text:p></office:text></office:body></office:document-content>",
          },
          expected: [],
          exact: "次は東京(とうきょう)から京都まで。",
        },
        {
          ext: "odt",
          bounded: true,
          parts: { "content.xml": '<document><p>Start<s c="1000001"/>Unneeded</p></document>' },
          expected: ["Start", "[Extracted text truncated at document extraction limits.]"],
          absent: ["Unneeded"],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml": [
              '<w:document xmlns:w="urn:w" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:q="urn:quiz"><w:body>',
              "<w:p><w:r><w:t>Body</w:t></w:r></w:p>",
              '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Callout box</w:t></w:r></w:p><w:p><w:r><w:t>Second line</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></w:drawing></mc:Choice><mc:Choice Requires="w14"><w:r><w:t>Callout box</w:t></w:r></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>Callout box</w:t></w:r></w:p><w:p><w:r><w:t>Second line</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>',
              '<w:p><w:r><w:t xml:space="preserve">Amount due: </w:t></w:r><mc:AlternateContent><mc:Choice Requires="cx"><w:drawing><cx:chart/></w:drawing></mc:Choice><mc:Choice Requires="w15"><w:r><w:t>$75</w:t></w:r><mc:AlternateContent><mc:Choice Requires="w16"><w:r><w:t xml:space="preserve"> USD</w:t></w:r></mc:Choice><mc:Choice Requires="w14"><w:r><w:t xml:space="preserve"> USD</w:t></w:r></mc:Choice></mc:AlternateContent></mc:Choice><mc:Choice Requires="w14"><w:r><w:t>$75</w:t></w:r></mc:Choice><mc:Fallback><w:r><w:t>$75</w:t></w:r></mc:Fallback></mc:AlternateContent><w:r><w:t>.</w:t></w:r></w:p>',
              '<w:p><w:r><w:t>Amount:</w:t></w:r><mc:AlternateContent><mc:Choice Requires="w16"><w:r><w:tab/></w:r></mc:Choice><mc:Choice Requires="w15"><w:r><w:t xml:space="preserve"> </w:t></w:r></mc:Choice><mc:Choice Requires="w14"><w:r><w:t>$75</w:t></w:r></mc:Choice></mc:AlternateContent></w:p>',
              "<w:p><q:AlternateContent><q:Choice><w:r><w:t>Alpha</w:t></w:r></q:Choice><q:Choice><w:r><w:t>Beta</w:t></w:r></q:Choice></q:AlternateContent></w:p>",
              '<w:p><mc:AlternateContent><q:Choice><w:r><w:t>Extension</w:t></w:r></q:Choice><mc:Choice Requires="w14"><w:r><w:t>Invoice</w:t></w:r></mc:Choice></mc:AlternateContent></w:p>',
              "</w:body></w:document>",
            ].join(""),
          },
          expected: [
            "Body\nCallout box\nSecond line",
            "Amount due: $75 USD.",
            "Amount:$75",
            "AlphaBeta",
            "ExtensionInvoice",
          ],
          occurrences: { text: "Callout box", count: 1 },
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w" xmlns:mc="urn:mc"><w:body><w:p><w:r><mc:AlternateContent><mc:Choice Requires="cx"><w:drawing><cx:chart/></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>Chart caption</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p></w:body></w:document>',
          },
          expected: ["Chart caption"],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml": [
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml" xmlns:w16="http://schemas.microsoft.com/office/word/2018/wordml" xmlns:cx="http://schemas.microsoft.com/office/drawing/2014/chartex" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:x="urn:extension"><w:body>',
              "<w:p><w:r><w:t>Visible body</w:t></w:r></w:p>",
              '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor><wp:docPr id="1" name="Visible" hidden="0"/><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Visible callout</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></wp:anchor></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>Visible callout</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>',
              '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor><wp:docPr id="2" name="Hidden" hidden="1"/><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Hidden anchored</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></wp:anchor></w:drawing></mc:Choice><mc:Choice Requires="w14"><w:r><w:t>Hidden sibling choice</w:t></w:r></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>Hidden VML fallback</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>',
              '<w:p><w:r><w:drawing><s:inline xmlns:s="http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing"><s:docPr id="3" name="Hidden inline" hidden="true"/><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Hidden strict inline</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></s:inline></w:drawing></w:r></w:p>',
              '<w:p><w:r><w:drawing><wp:anchor><x:docPr id="4" name="Foreign" hidden="1"/><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Foreign kept</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></wp:anchor></w:drawing></w:r></w:p>',
              '<w:p><w:r><w:drawing><wp:anchor><docPr xmlns="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" x:xmlns="urn:extension" id="5" name="Shadowed" hidden="1"/><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Hidden default ns</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></wp:anchor></w:drawing></w:r></w:p>',
              '<w:p><w:r><w:t>Start</w:t></w:r><w:r><mc:AlternateContent><mc:Choice Requires="w16"><w:r><w:tab/></w:r></mc:Choice><mc:Choice Requires="wps"><w:drawing><wp:anchor><wp:docPr id="6" name="Hidden tab" hidden="1"/><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Hidden after tab</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></wp:anchor></w:drawing></mc:Choice><mc:Fallback><w:r><w:t>Tab fallback</w:t></w:r></mc:Fallback></mc:AlternateContent></w:r><w:r><w:t>End</w:t></w:r></w:p>',
              '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="w15"><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor><wp:docPr id="7" name="Nested hidden" hidden="1"/><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Nested hidden</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></wp:anchor></w:drawing></mc:Choice><mc:Fallback><w:r><w:t>Inner fallback</w:t></w:r></mc:Fallback></mc:AlternateContent></mc:Choice><mc:Fallback><w:r><w:t>Outer fallback</w:t></w:r></mc:Fallback></mc:AlternateContent></w:r></w:p>',
              '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="w15"><mc:AlternateContent><mc:Choice Requires="cx"><w:drawing><cx:chart/></w:drawing></mc:Choice><mc:Fallback><w:drawing><wp:anchor><wp:docPr id="8" name="Retained hidden" hidden="1"/><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Retained hidden</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></wp:anchor></w:drawing></mc:Fallback></mc:AlternateContent></mc:Choice><mc:Fallback><w:r><w:t>Outer retained fallback</w:t></w:r></mc:Fallback></mc:AlternateContent></w:r></w:p>',
              "</w:body></w:document>",
            ].join(""),
          },
          expected: [],
          exact: "Visible body\nVisible callout\n\nForeign kept\n\nStartEnd",
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w" xmlns:wps="urn:wps"><w:body><w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Report &amp; totals</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>North</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>12</w:t></w:r></w:p><w:p><w:r><w:t>34</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:sdt><w:sdtPr><w:alias w:val="Title"/></w:sdtPr><w:sdtContent><w:tc><w:p><w:r><w:t>Annual report</w:t></w:r></w:p></w:tc></w:sdtContent></w:sdt><w:tc><w:p><w:r><w:t>Draft</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>Before</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Inner</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>After</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Neighbor</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:noBreakHyphen/></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:noBreakHyphen/></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:pPr><w:pPrChange><w:pPr><w:pStyle w:val="Heading2"/></w:pPr></w:pPrChange></w:pPr><w:r><w:t>Demoted</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Intro. </w:t></w:r><w:r><w:drawing><wps:wsp><wps:txbx><w:txbxContent><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Box title</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></w:drawing></w:r></w:p></w:body></w:document>',
          },
          expected: [
            "## Report & totals",
            "North\t12 34",
            "Annual report\tDraft",
            "Before Inner After\tNeighbor\t\u2011\n\u2011\nDemoted\nIntro. \n# Box title",
          ],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/_rels/document.xml.rels":
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles-de.xml"/></Relationships>',
            "word/styles-de.xml":
              '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Standard"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="berschrift1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="berschrift2"><w:name w:val="heading 2"/></w:style><w:style w:type="paragraph" w:styleId="Titel"><w:name w:val="Title"/></w:style></w:styles>',
            "word/document.xml":
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Titel"/></w:pPr><w:r><w:t>Jahresbericht</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="berschrift1"/></w:pPr><w:r><w:t>Einleitung</w:t></w:r></w:p><w:p><w:r><w:t>Text.</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="berschrift2"/></w:pPr><w:r><w:t>Ziele</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="Standard"/></w:pPr><w:r><w:t>Mehr Text.</w:t></w:r></w:p></w:body></w:document>',
          },
          expected: [],
          exact: "Jahresbericht\n# Einleitung\nText.\n## Ziele\nMehr Text.",
        },
        {
          ext: "docx",
          parts: {
            "word/styles.xml": [
              '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
              '<w:style w:type="paragraph" w:styleId="ReportSection"><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>',
              '<w:style w:type="paragraph" w:styleId="ReportDetail"><w:basedOn w:val="ReportSection"/></w:style>',
              '<w:style w:type="paragraph" w:styleId="ReportLabel"><w:basedOn w:val="ReportSection"/><w:pPr><w:outlineLvl w:val="9"/></w:pPr></w:style>',
              '<w:style w:type="paragraph" w:styleId="ReportCaption"><w:name w:val="heading 4"/><w:basedOn w:val="ReportLabel"/></w:style>',
              '<w:style w:type="paragraph" w:styleId="LoopA"><w:basedOn w:val="LoopB"/></w:style>',
              '<w:style w:type="paragraph" w:styleId="LoopB"><w:basedOn w:val="LoopA"/></w:style>',
              "</w:styles>",
            ].join(""),
            "word/document.xml": [
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
              '<w:p><w:pPr><w:pStyle w:val="ReportSection"/></w:pPr><w:r><w:t>Quarterly revenue</w:t></w:r></w:p>',
              '<w:p><w:pPr><w:pStyle w:val="ReportDetail"/></w:pPr><w:r><w:t>Revenue by region</w:t></w:r></w:p>',
              '<w:p><w:pPr><w:pStyle w:val="ReportLabel"/></w:pPr><w:r><w:t>For internal use</w:t></w:r></w:p>',
              '<w:p><w:pPr><w:pStyle w:val="ReportCaption"/></w:pPr><w:r><w:t>Caption</w:t></w:r></w:p>',
              '<w:p><w:pPr><w:pStyle w:val="ReportSection"/><w:outlineLvl w:val="2"/></w:pPr><w:r><w:t>Direct level wins</w:t></w:r></w:p>',
              '<w:p><w:pPr><w:pStyle w:val="LoopA"/></w:pPr><w:r><w:t>Plain text</w:t></w:r></w:p>',
              "</w:body></w:document>",
            ].join(""),
          },
          expected: [],
          exact:
            "## Quarterly revenue\n## Revenue by region\nFor internal use\nCaption\n### Direct level wins\nPlain text",
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
              '<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>Overview</w:t></w:r></w:p>' +
              '<w:p><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>Budget</w:t></w:r></w:p>' +
              '<w:p><w:pPr><w:outlineLvl w:val="8"/></w:pPr><w:r><w:t>Details</w:t></w:r></w:p>' +
              '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>Override</w:t></w:r></w:p>' +
              '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:outlineLvl w:val="9"/><w:pPrChange w:id="0" w:author="Editor"><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:pPrChange></w:pPr><w:r><w:t>Body text</w:t></w:r></w:p>' +
              "</w:body></w:document>",
          },
          expected: [],
          exact: "# Overview\n## Budget\n###### Details\n## Override\nBody text",
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w"><w:body><w:tbl>' +
              "<w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc></w:tr>" +
              '<w:tr><w:tc><w:p><w:r><w:t>Tail</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>End</w:t></w:r></w:p></w:tc></w:tr>' +
              '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Merged</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Total</w:t></w:r></w:p></w:tc></w:tr>' +
              '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="0"/></w:tcPr><w:p><w:r><w:t>Zero</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Next</w:t></w:r></w:p></w:tc></w:tr>' +
              '<w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr><w:tc><w:p><w:r><w:t>500</w:t></w:r></w:p></w:tc></w:tr>' +
              '<w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Span</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Last</w:t></w:r></w:p></w:tc></w:tr>' +
              '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="513"/></w:tcPr><w:p><w:r><w:t>Wide</w:t></w:r></w:p></w:tc></w:tr>' +
              "</w:tbl></w:body></w:document>",
          },
          expected: [
            "A\tB\tC\nTail\tEnd\nMerged\t\tTotal\nZero\tNext\n\t500\n\tSpan\t\tLast\n",
            "[Extracted text truncated at document extraction limits.]",
          ],
          absent: ["Wide"],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl>' +
              '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Current route</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Status</w:t></w:r></w:p></w:tc></w:tr>' +
              '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge/></w:tcPr><w:p><w:r><w:t>Old west route</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Open</w:t></w:r></w:p></w:tc></w:tr>' +
              '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge w:val="continue"/></w:tcPr><w:p><w:r><w:t>Old east route</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Confirmed</w:t></w:r></w:p></w:tc></w:tr>' +
              "<w:tr><w:tc><w:p><w:r><w:t>Next route</w:t></w:r></w:p></w:tc></w:tr>" +
              "<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p><w:r><w:t>Orphan route</w:t></w:r></w:p></w:tc></w:tr>" +
              '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge w:val="restart"/></w:tcPr><w:p/></w:tc></w:tr>' +
              '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge/></w:tcPr><w:p/></w:tc></w:tr>' +
              '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge/></w:tcPr><w:p><w:r><w:t>Old central route</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>After blank rows</w:t></w:r></w:p></w:tc></w:tr>' +
              "<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p><w:r><w:t>Width changes</w:t></w:r></w:p></w:tc></w:tr>" +
              "</w:tbl></w:body></w:document>",
          },
          expected: [],
          exact:
            "Current route\t\tStatus\n\t\tOpen\n\t\tConfirmed\nNext route\nOrphan route\n\t\tAfter blank rows\nWidth changes",
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:ext="urn:example:extension" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="ext"><w:body><w:tbl>' +
              '<w:tr><w:tc><w:tcPr><w:hMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Route</w:t></w:r></w:p></w:tc>' +
              '<w:tc><ext:tcPr/><w:tcPr><w:hMerge w:val="continue"/><w:vMerge/></w:tcPr><w:p><w:r><w:t>Old route</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:hMerge ext:val="restart"/></w:tcPr><w:p><w:r><w:t>Old spare</w:t></w:r></w:p></w:tc>' +
              "<w:tc><ext:tcPr><w:hMerge/></ext:tcPr><w:tcPr><ext:hMerge/></w:tcPr><w:p><w:r><w:t>Status</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:hMerge/></w:tcPr><w:p><w:r><w:t>After gap</w:t></w:r></w:p></w:tc>" +
              '<w:tc><w:tcPr><w:hMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>New merge</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:hMerge/></w:tcPr><w:p><w:r><w:t>Old merge</w:t></w:r></w:p></w:tc></w:tr>' +
              "<w:tr><w:tc><w:tcPr><w:hMerge/></w:tcPr><w:p><w:r><w:t>New row</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p><w:r><w:t>Orphan vertical</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>",
          },
          expected: [],
          exact: "Route\t\t\tStatus\tAfter gap\tNew merge\nNew row\tOrphan vertical",
        },
        {
          ext: "pptx",
          parts: {
            "ppt/presentation.xml":
              '<presentation><sldIdLst><sldId r:id="a"/></sldIdLst></presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="a" Target="slides/a.xml"/></Relationships>',
            "ppt/slides/a.xml":
              '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
              "<p:cSld><p:spTree><p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tblGrid><a:gridCol/><a:gridCol/><a:gridCol/></a:tblGrid>" +
              '<a:tr><a:tc gridSpan="2"><a:txBody><a:p><a:r><a:t>Route</a:t></a:r></a:p></a:txBody></a:tc><a:tc hMerge=" true "><a:txBody><a:p><a:r><a:t>Old spare</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Status</a:t></a:r></a:p></a:txBody></a:tc></a:tr>' +
              '<a:tr><a:tc rowSpan="2"><a:txBody><a:p><a:r><a:t>North</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Gate A</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Open</a:t></a:r></a:p></a:txBody></a:tc></a:tr>' +
              '<a:tr><a:tc vMerge=" 1 "><a:txBody><a:p><a:r><a:t>Old north</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Gate B</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Closed</a:t></a:r></a:p></a:txBody></a:tc></a:tr>' +
              "</a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>",
          },
          expected: [],
          exact: "## Slide 1\nRoute\t\tStatus\nNorth\tGate A\tOpen\n\tGate B\tClosed",
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w"><w:body><w:tbl>' +
              "<w:tr><w:tc><w:p><w:r><w:t>Kept</w:t></w:r></w:p></w:tc></w:tr>" +
              '<w:tr><w:trPr><w:gridBefore w:val="512"/></w:trPr><w:tc><w:p><w:r><w:t>Far</w:t></w:r></w:p></w:tc></w:tr>' +
              "</w:tbl></w:body></w:document>",
          },
          expected: ["Kept\n", "[Extracted text truncated at document extraction limits.]"],
          absent: ["Far"],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w"><w:body>\n\t<w:tbl>' +
              "<w:tr><w:tc><w:p><w:r><w:t/></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>USD</w:t></w:r></w:p></w:tc></w:tr>" +
              "<w:tr><w:tc><w:p><w:r><w:t>Revenue</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>900</w:t></w:r></w:p></w:tc></w:tr>" +
              "</w:tbl>\n</w:body></w:document>",
          },
          expected: [],
          exact: "\tUSD\nRevenue\t900",
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml": [
              '<w:document xmlns:w="urn:w" xmlns:mc="urn:mc"><w:body>',
              '<w:p><w:r><w:t>First</w:t><w:cr/><w:t>Second</w:t><w:br/><w:t>Third</w:t><w:noBreakHyphen/><w:t>party</w:t><mc:AlternateContent><mc:Choice Requires="w"><w:noBreakHyphen/></mc:Choice><mc:Fallback><w:t>‑</w:t></mc:Fallback></mc:AlternateContent><w:t>End</w:t></w:r></w:p>',
              '<w:p><w:r><w:t>Invoice 104</w:t><w:ptab w:alignment="right" w:relativeTo="margin" w:leader="none"/><w:t>$700.00</w:t></w:r></w:p>',
              '<w:p><w:r><w:t>Invoice 105</w:t><mc:AlternateContent><mc:Choice Requires="w"><w:ptab w:alignment="right" w:relativeTo="margin" w:leader="none"/></mc:Choice><mc:Fallback><w:tab/></mc:Fallback></mc:AlternateContent><w:t>$800.00</w:t></w:r></w:p>',
              '<w:p><w:r><w:t>Invoice 106</w:t><mc:AlternateContent><mc:Choice Requires="w"><w:ptab w:alignment="right" w:relativeTo="margin" w:leader="none"/></mc:Choice><mc:Fallback><w:t xml:space="preserve"> total </w:t></mc:Fallback></mc:AlternateContent><w:t>$900.00</w:t></w:r></w:p>',
              "</w:body></w:document>",
            ].join(""),
          },
          expected: [
            "First\nSecond\nThird\u2011party\u2011End\nInvoice 104\t$700.00\nInvoice 105\t$800.00\nInvoice 106 total $900.00",
          ],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
              '<w:p><w:r><w:t>Intro</w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGEREF _Toc1 \\h </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t> 3</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p><w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="9350"/></w:tabs></w:pPr><w:r><w:t xml:space="preserve">Fee </w:t></w:r><w:del><w:r><w:delText>$500</w:delText><w:noBreakHyphen/></w:r></w:del><w:ins><w:r><w:t>$700</w:t></w:r></w:ins><w:moveFrom><w:r><w:t>Moved</w:t></w:r></w:moveFrom><w:r><w:tab/><w:t>due</w:t></w:r></w:p>' +
              '<w:p><w:r><w:t xml:space="preserve">Dear </w:t><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> IF </w:instrText></w:r>' +
              '<w:r><w:fldChar w:fldCharType="begin"/><w:instrText> MERGEFIELD Gender </w:instrText><w:fldChar w:fldCharType="separate"/><w:t>«Gender»</w:t><w:fldChar w:fldCharType="end"/></w:r>' +
              '<w:r><w:instrText> = "M" "Mr." "Ms." </w:instrText><w:fldChar w:fldCharType="separate"/><w:t>Mr.</w:t><w:fldChar w:fldCharType="end"/><w:t xml:space="preserve"> Smith,</w:t></w:r></w:p>' +
              '<w:p><w:r><w:fldChar w:fldCharType="begin"/><w:instrText> REF x </w:instrText></w:r><w:r><w:rPr><w:vanish/></w:rPr><w:fldChar w:fldCharType="separate"/><w:t>Secret</w:t></w:r><w:r><w:t>Shown</w:t><w:fldChar w:fldCharType="end"/></w:r></w:p>' +
              "</w:body></w:document>",
          },
          expected: ["Intro 3\nFee $700\tdue\nDear Mr. Smith,\nShown"],
          absent: ["PAGEREF", "$500", "Moved", "\u2011", "Secret"],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w" xmlns:m="urn:m"><w:body><w:p><w:r><w:t xml:space="preserve">Opening </w:t></w:r><m:oMath><m:r><m:rPr><m:sty m:val="p"/></m:rPr><w:rPr><w:vanish/></w:rPr><m:t>Formula</m:t></m:r></m:oMath><w:r><w:rPr><w:vanish/></w:rPr><w:t>Omitted</w:t></w:r><w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t xml:space="preserve">Zero </w:t></w:r><w:r><w:rPr><w:vanish w:val="false"/></w:rPr><w:t xml:space="preserve">False </w:t></w:r><w:r><w:rPr><w:vanish w:val="off"/></w:rPr><w:t xml:space="preserve">Off </w:t></w:r><w:r><w:rPr><w:vanish w:val="true"/></w:rPr><w:t>Draft</w:t></w:r><w:r><w:rPr><w:vanish w:val="1"/></w:rPr><w:t>Note</w:t></w:r><w:r><w:rPr><w:vanish w:val="on"/></w:rPr><w:t>Aside</w:t></w:r><w:r><w:rPr><w:rPrChange><w:rPr><w:vanish/></w:rPr></w:rPrChange></w:rPr><w:t>Shown</w:t></w:r></w:p></w:body></w:document>',
          },
          expected: ["Opening Zero False Off Shown"],
          absent: ["Omitted", "Draft", "Note", "Aside", "Formula"],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml": [
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
              '<w:p><w:r><w:rPr><w:rStyle w:val="Retired"/></w:rPr><w:t>Old routing</w:t></w:r><w:r><w:rPr><w:rStyle w:val="RetiredChild"/></w:rPr><w:t>Old badge rules</w:t></w:r></w:p>',
              '<w:p><w:r><w:rPr><w:rStyle w:val="VisibleChild"/></w:rPr><w:t>Current instructions</w:t></w:r></w:p>',
              '<w:p><w:r><w:rPr><w:rStyle w:val="Retired"/><w:vanish w:val="0"/></w:rPr><w:t>Bring your badge.</w:t></w:r></w:p>',
              '<w:p><w:pPr><w:pStyle w:val="WithToggle"/></w:pPr><w:r><w:rPr><w:rStyle w:val="Retired"/></w:rPr><w:t>Both style levels toggle</w:t></w:r></w:p>',
              '<w:p><w:r><w:rPr><w:rStyle w:val="CycleA"/></w:rPr><w:t>Unresolved cycle</w:t></w:r></w:p>',
              '<w:p><w:r><w:rPr><w:rStyle w:val="DoubleToggle"/></w:rPr><w:t>Inherited toggles cancel</w:t></w:r></w:p>',
              '<w:tbl><w:tblPr><w:tblStyle w:val="ToggleTable"/></w:tblPr><w:tr><w:tc><w:p><w:r><w:rPr><w:rStyle w:val="Retired"/></w:rPr><w:t>Table style combination</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
              "</w:body></w:document>",
            ].join(""),
            "word/_rels/document.xml.rels":
              '<Relationships><Relationship Id="style" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="../styles/word.xml"/></Relationships>',
            "styles/word.xml": [
              '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
              '<w:style w:type="character" w:styleId="Retired"><w:rPr><w:vanish/></w:rPr></w:style>',
              '<w:style w:type="character" w:styleId="RetiredChild"><w:basedOn w:val="Retired"/></w:style>',
              '<w:style w:type="character" w:styleId="VisibleChild"><w:basedOn w:val="Retired"/><w:rPr><w:vanish w:val="false"/></w:rPr></w:style>',
              '<w:style w:type="paragraph" w:styleId="WithToggle"><w:rPr><w:vanish/></w:rPr></w:style>',
              '<w:style w:type="character" w:styleId="CycleA"><w:basedOn w:val="CycleB"/></w:style>',
              '<w:style w:type="character" w:styleId="CycleB"><w:basedOn w:val="CycleA"/></w:style>',
              '<w:style w:type="character" w:styleId="DoubleToggle"><w:basedOn w:val="Retired"/><w:rPr><w:vanish/></w:rPr></w:style>',
              '<w:style w:type="table" w:styleId="ToggleTable"><w:rPr><w:vanish/></w:rPr></w:style>',
              "</w:styles>",
            ].join(""),
          },
          expected: [],
          exact:
            "Current instructions\nBring your badge.\nBoth style levels toggle\nUnresolved cycle\nInherited toggles cancel\nTable style combination",
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml": [
              '<w:document xmlns:w="http://purl.oclc.org/ooxml/wordprocessingml/main"><w:body>',
              '<w:p><w:r><w:rPr><w:rStyle w:val="Toggle"/></w:rPr><w:t>Default style combination</w:t></w:r></w:p>',
              '<w:p><w:pPr><w:pStyle w:val="Plain"/></w:pPr><w:r><w:rPr><w:rStyle w:val="Toggle"/></w:rPr><w:t>Hidden by strict document style</w:t></w:r></w:p>',
              "</w:body></w:document>",
            ].join(""),
            "word/styles.xml": [
              '<text:styles xmlns:text="http://purl.oclc.org/ooxml/wordprocessingml/main">',
              '<text:style text:type="paragraph" text:styleId="Default" text:default="1"><text:rPr><text:vanish/></text:rPr></text:style>',
              '<text:style text:type="character" text:styleId="Toggle"><text:rPr><text:vanish/></text:rPr></text:style>',
              '<text:style text:type="paragraph" text:styleId="Plain"/>',
              "</text:styles>",
            ].join(""),
          },
          expected: [],
          exact: "Default style combination",
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml": [
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
              "<w:p><w:r><w:t>Retired body text</w:t></w:r></w:p>",
              '<w:p><w:pPr><w:pStyle w:val="Plain"/></w:pPr><w:r><w:t>Current instructions</w:t></w:r></w:p>',
              "</w:body></w:document>",
            ].join(""),
            "word/styles.xml": [
              '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
              '<w:style w:type="paragraph" w:styleId="Body" w:default=" 1 "><w:rPr><w:vanish/></w:rPr></w:style>',
              '<w:style w:type="paragraph" w:styleId="Plain"/>',
              "</w:styles>",
            ].join(""),
          },
          expected: [],
          exact: "Current instructions",
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml": [
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:x="urn:extension" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="x"><w:body>',
              '<w:p><w:pPr><w:pStyle w:val="Retired"/></w:pPr><w:r><w:t>Old routing</w:t></w:r></w:p>',
              '<w:p><w:pPr><w:pStyle w:val="RetiredChild"/></w:pPr><w:r><w:rPr><w:rStyle w:val="Emphasis"/></w:rPr><w:t>Old badge rules</w:t></w:r></w:p>',
              '<w:p><w:pPr><w:pStyle w:val="Retired"/></w:pPr><w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>Visible run override</w:t></w:r></w:p>',
              '<w:p><w:pPr><w:pStyle w:val="Current"/></w:pPr><w:r><w:t>Current instructions</w:t></w:r></w:p>',
              '<w:p><w:pPr><x:pStyle x:val="Retired"/></w:pPr><w:r><w:t>Extension style reference</w:t></w:r></w:p>',
              "</w:body></w:document>",
            ].join(""),
            "word/styles.xml": [
              '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:x="urn:extension" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="x">',
              '<w:style w:type="paragraph" w:styleId="Retired"><w:rPr><w:vanish/></w:rPr></w:style>',
              '<w:style w:type="paragraph" w:styleId="RetiredChild"><w:basedOn w:val="Retired"/></w:style>',
              '<w:style w:type="paragraph" w:styleId="Current"><w:rPr><x:vanish/></w:rPr></w:style>',
              '<w:style w:type="character" w:styleId="Emphasis"><w:rPr><w:i/></w:rPr></w:style>',
              "</w:styles>",
            ].join(""),
          },
          expected: ["Visible run override\nCurrent instructions\nExtension style reference"],
          absent: ["Old routing", "Old badge rules"],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml": [
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>',
              "<w:r><w:t>The north region</w:t></w:r>",
              '<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="1"/></w:r>',
              '<w:r><w:t xml:space="preserve"> is ready. The south region</w:t></w:r>',
              '<w:r><w:rPr><w:rStyle w:val="EndnoteReference"/></w:rPr><w:endnoteReference w:id="1"/></w:r>',
              '<w:r><w:t xml:space="preserve"> is ready.</w:t></w:r>',
              "</w:p></w:body></w:document>",
            ].join(""),
            "word/_rels/document.xml.rels": [
              "<Relationships>",
              '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>',
              '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes" Target="endnotes.xml"/>',
              "</Relationships>",
            ].join(""),
            "word/footnotes.xml": [
              '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
              '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>',
              '<w:footnote w:id="1"><w:p><w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> Inspect the seals.</w:t></w:r></w:p>',
              '<w:tbl><w:tr><w:tc><w:tcPr><w:hMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Do not reopen.</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:hMerge/></w:tcPr><w:p><w:r><w:t>Old instruction</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:footnote>',
              "</w:footnotes>",
            ].join(""),
            "word/endnotes.xml": [
              '<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
              '<w:endnote w:id="1"><w:p><w:r><w:endnoteRef/></w:r><w:r><w:t xml:space="preserve"> Check power.</w:t></w:r></w:p></w:endnote>',
              "</w:endnotes>",
            ].join(""),
          },
          expected: [],
          exact:
            "The north region[Note: Inspect the seals.\nDo not reopen.] is ready. The south region[Note: Check power.] is ready.",
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Survey closed.</w:t></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p><w:p><w:r><w:t>Results follow.</w:t></w:r><w:r><w:endnoteReference w:id="2"/></w:r></w:p></w:body></w:document>',
            "word/_rels/document.xml.rels":
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes" Target="endnotes.xml"/></Relationships>',
            "word/endnotes.xml": `<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:endnote w:id="1"><w:p><w:r><w:t>Held in May.</w:t></w:r></w:p>${"<w:p/>".repeat(199_995)}</w:endnote><w:endnote w:id="2"><w:p><w:r><w:t>Sample.</w:t></w:r></w:p></w:endnote></w:endnotes>`,
          },
          expected: [
            "Survey closed.[Note: Held in May.]\nResults follow.\n",
            "[Extracted text truncated",
          ],
        },
        {
          ext: "odt",
          parts: {
            "content.xml":
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:meta="urn:example:metadata"><office:body><office:text>' +
              "<text:p>Station timetable</text:p>" +
              '<text:section text:name="Draft" text:display="none"><text:p>Old timetable</text:p></text:section>' +
              '<t:section xmlns:t="urn:oasis:names:tc:opendocument:xmlns:text:1.0" t:name="Alternate" t:display="none"><t:p>Draft schedule</t:p></t:section>' +
              '<text:section text:name="Padded" text:display=" &#x9;none&#xD;&#xA; "><text:p>Draft notes</text:p></text:section>' +
              '<section xmlns="urn:oasis:names:tc:opendocument:xmlns:text:1.0" meta:xmlns="urn:example:metadata" text:name="Default" text:display="none"><text:p>Draft date</text:p></section>' +
              '<text:section text:name="Published" text:display="true"><text:p>Gates open at nine.</text:p></text:section>' +
              '<section xmlns="urn:example:metadata" meta:xmlns="urn:oasis:names:tc:opendocument:xmlns:text:1.0" text:display="none"><text:p>Visible section</text:p></section>' +
              "</office:text></office:body></office:document-content>",
          },
          expected: ["Station timetable\nGates open at nine.\n\nVisible section"],
          absent: ["Old timetable", "Draft schedule", "Draft notes", "Draft date"],
        },
        {
          ext: "odt",
          bounded: true,
          parts: {
            "content.xml": [
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:other="urn:example:metadata"><office:body><office:text>',
              "<text:p>Warehouse instructions</text:p>",
              '<text:p>Use the west entrance.<text:hidden-paragraph text:is-hidden="true"/></text:p>',
              '<text:h text:outline-level="2">Retired schedule<text:span><t:hidden-paragraph xmlns:t="urn:oasis:names:tc:opendocument:xmlns:text:1.0" t:is-hidden=" &#x9;1 "/></text:span></text:h>',
              "<text:p>Use the north entrance.<text:hidden-paragraph/></text:p>",
              '<text:p><text:hidden-paragraph text:is-hidden="true"/>Deliveries welcome.<text:hidden-paragraph text:is-hidden="false"/></text:p>',
              '<text:p><text:hidden-paragraph text:is-hidden="0"/>Bring your badge.<text:hidden-paragraph text:is-hidden="true"/></text:p>',
              '<text:p>Loading dock.<other:hidden-paragraph text:is-hidden="true"/></text:p>',
              '<text:p>Visitor parking.<text:hidden-paragraph other:is-hidden="true"/></text:p>',
              '<other:p>Emergency contacts.<text:hidden-paragraph text:is-hidden="true"/></other:p>',
              "</office:text></office:body></office:document-content>",
            ].join(""),
          },
          expected: [],
          exact:
            "Warehouse instructions\nUse the north entrance.\nDeliveries welcome.\nBring your badge.\nLoading dock.\nVisitor parking.\nEmergency contacts.",
        },
        {
          ext: "odt",
          bounded: true,
          parts: {
            "content.xml": [
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:other="urn:example:metadata"><office:body><office:text>',
              '<text:p>Use the <text:hidden-text text:is-hidden="true" text:string-value="obsolete west or ">obsolete west or </text:hidden-text><text:hidden-text text:string-value="north"/><text:s/>entrance.</text:p>',
              '<text:p><text:span><t:hidden-text xmlns:t="urn:oasis:names:tc:opendocument:xmlns:text:1.0" t:is-hidden=" &#x9;1 ">Retired</t:hidden-text></text:span>Bring your <text:hidden-text text:is-hidden="0">badge</text:hidden-text>.</text:p>',
              '<text:p><text:hidden-text text:is-hidden="false" text:string-value="Visitor parking" other:string-value="Foreign value">Obsolete parking</text:hidden-text>.</text:p>',
              '<text:p>Loading <text:hidden-text other:is-hidden="true" other:string-value="Foreign value">dock</text:hidden-text>.</text:p>',
              '<text:p><other:hidden-text text:is-hidden="true" text:string-value="Foreign value">Emergency contacts</other:hidden-text>.</text:p>',
              '<text:p><text:hidden-text text:string-value="">Unused content</text:hidden-text>Current instructions.</text:p>',
              "</office:text></office:body></office:document-content>",
            ].join(""),
          },
          expected: [],
          exact:
            "Use the north entrance.\nBring your badge.\nVisitor parking.\nLoading dock.\nEmergency contacts.\nCurrent instructions.",
        },
        {
          ext: "odt",
          bounded: true,
          parts: {
            "content.xml": [
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:s="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:foreign="urn:example">',
              '<office:automatic-styles><s:style s:name="T1" s:family="text"><s:text-properties text:display="none"/></s:style>',
              '<s:style s:name="T2" s:family="text" s:parent-style-name="Retired"/>',
              '<s:style s:name="T3" s:family="text"><s:text-properties foreign:display="none"/></s:style>',
              '<s:style s:name="Base" s:family="text"><s:text-properties text:display="none"/></s:style>',
              '<s:style s:name="Child" s:family="text" s:parent-style-name="Base"/></office:automatic-styles>',
              "<office:body><office:text>",
              '<text:p>Use <text:span text:style-name="T1">the obsolete west or <text:line-break/></text:span> the north entrance.</text:p>',
              '<text:p>Wait near the <text:span text:style-name="T2">old blue or </text:span>red marker.</text:p>',
              '<text:p>Bring your <text:span text:style-name="Retired">draft <text:span text:style-name="Published">badge</text:span> or permit</text:span>.</text:p>',
              '<text:p><text:span text:style-name="T3">Visible control</text:span>.</text:p>',
              '<text:p>Keep <text:span text:style-name="Child">common parent</text:span>.</text:p>',
              "</office:text></office:body></office:document-content>",
            ].join(""),
            "styles.xml": [
              '<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:t="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"><office:styles>',
              '<style:style style:name="Retired" style:family="text"><style:text-properties t:display="none"/></style:style>',
              '<style:style style:name="Published" style:family="text" style:parent-style-name="Retired"><style:text-properties t:display="true"/></style:style>',
              '<style:style style:name="Base" style:family="text"><style:text-properties t:display="true"/></style:style>',
              "</office:styles></office:document-styles>",
            ].join(""),
          },
          expected: [],
          exact:
            "Use the north entrance.\nWait near the red marker.\nBring your badge.\nVisible control.\nKeep common parent.",
        },
        {
          ext: "odt",
          bounded: true,
          parts: {
            "content.xml": [
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:s="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:foreign="urn:example">',
              '<office:automatic-styles><s:style s:name="P1" s:family="paragraph"><s:text-properties text:display="none"/></s:style>',
              '<s:style s:name="HiddenChild" s:family="paragraph" s:parent-style-name="HiddenBase"/>',
              '<s:style s:name="ShowSpan" s:family="text"><s:text-properties text:display="true"/></s:style>',
              '<s:style s:name="ForeignHidden" s:family="paragraph"><s:text-properties foreign:display="none"/></s:style></office:automatic-styles>',
              "<office:body><office:text>",
              '<text:p text:style-name="P1">Retired <text:line-break/> route.</text:p>',
              '<text:h text:outline-level="2" text:style-name="HiddenBase">Retired section</text:h>',
              '<text:p text:style-name="HiddenChild">Draft <text:span text:style-name="ShowSpan">North entrance</text:span> only.</text:p>',
              '<text:p text:style-name="Shared">Hidden shared paragraph.</text:p>',
              '<text:p>Keep <text:span text:style-name="Shared">shared text</text:span>.</text:p>',
              '<text:p text:style-name="TextOnly">Paragraph ignores text family.</text:p>',
              '<text:p text:style-name="ForeignHidden">Foreign display control.</text:p>',
              '<text:p foreign:style-name="P1">Foreign style control.</text:p>',
              "</office:text></office:body></office:document-content>",
            ].join(""),
            "styles.xml": [
              '<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:t="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"><office:styles>',
              '<style:style style:name="HiddenBase" style:family="paragraph"><style:text-properties t:display="none"/></style:style>',
              '<style:style style:name="Shared" style:family="paragraph"><style:text-properties t:display="none"/></style:style>',
              '<style:style style:name="Shared" style:family="text"><style:text-properties t:display="true"/></style:style>',
              '<style:style style:name="TextOnly" style:family="text"><style:text-properties t:display="none"/></style:style>',
              "</office:styles></office:document-styles>",
            ].join(""),
          },
          expected: [],
          exact:
            "North entrance\nKeep shared text.\nParagraph ignores text family.\nForeign display control.\nForeign style control.",
        },
        ...(
          [
            [
              "odt",
              '<office:text><text:p>Ferries leave from pier A<draw:frame text:anchor-type="char"><draw:image xlink:href="Pictures/map.png"/><svg:title>Harbour map</svg:title><svg:desc>Piers A to D</svg:desc></draw:frame>daily.</text:p>' +
                '<text:p><draw:frame text:anchor-type="paragraph"><draw:image xlink:href="Pictures/times.png"/><svg:desc>Timetable</svg:desc></draw:frame>Boats run hourly.</text:p>' +
                '<text:p>See <draw:frame text:anchor-type="as-char"><draw:image xlink:href="Pictures/key.png"/><svg:desc>Key.</svg:desc></draw:frame> (left)</text:p></office:text>',
              "Ferries leave from pier A Harbour map Piers A to D daily.\nTimetable Boats run hourly.\nSee Key. (left)",
            ],
            [
              "odp",
              '<office:presentation><draw:page><draw:frame><draw:text-box><text:p>Routes</text:p></draw:text-box></draw:frame><draw:frame><draw:text-box><text:p>Pier A</text:p></draw:text-box><draw:image xlink:href="Pictures/map.png"><text:p>Scale 1:500</text:p></draw:image><svg:title>Harbour map</svg:title><svg:desc>Piers A to D</svg:desc></draw:frame></draw:page></office:presentation>',
              "## Slide 1\nRoutes\nPier A\nScale 1:500\nHarbour map Piers A to D",
            ],
            [
              "odp",
              "<office:presentation><draw:page><draw:custom-shape><svg:title>Arrow</svg:title><svg:desc>Points to the exit</svg:desc><text:p>Exit</text:p></draw:custom-shape></draw:page></office:presentation>",
              "## Slide 1\nArrow Points to the exit\nExit",
            ],
            [
              "odt",
              '<office:text><text:p>Turn left<draw:custom-shape text:anchor-type="as-char"><svg:title>Arrow</svg:title><svg:desc>Points left</svg:desc></draw:custom-shape>here.</text:p></office:text>',
              "Turn left Arrow Points left here.",
            ],
            [
              "odt",
              '<office:text><text:p>Turn left<draw:custom-shape text:anchor-type="as-char"><svg:desc>Arrow.</svg:desc></draw:custom-shape>here.</text:p></office:text>',
              "Turn left Arrow. here.",
            ],
            [
              "odt",
              '<office:text><text:p><draw:custom-shape text:anchor-type="as-char"><svg:desc>Dock map</svg:desc></draw:custom-shape>“Turn left”</text:p></office:text>',
              "Dock map “Turn left”",
            ],
            [
              "odt",
              `<office:text><text:p>${drawing}„Turn left“</text:p><text:p>${drawing}‚Turn left‘</text:p><text:p>${drawing}(see inset)</text:p>` +
                '<text:p>Turn left<draw:custom-shape text:anchor-type="as-char"><svg:desc>“Arrow”</svg:desc></draw:custom-shape></text:p>' +
                `<text:p>See „${drawing}“ here.</text:p><text:p>See ‚${drawing}‘ here.</text:p><text:p>See "${drawing}" here.</text:p><text:p>See „${drawing.replace("Dock map", "Follow “Exit” signs")}“ here.</text:p><text:p>6"${drawing}</text:p><text:p>6<text:span>"</text:span>${drawing}</text:p><text:p>Use "a 6" gauge ${drawing}".</text:p><text:p>Use "a 6<text:span>"</text:span> gauge ${drawing}".</text:p><text:p>Han sa »se ${drawing}» och gick.</text:p><text:p>«Longue citation<text:line-break/>avec ${drawing}» ici</text:p><text:p>„Langes Zitat<text:line-break/>mit ${drawing}“ hier</text:p></office:text>`,
              'Dock map „Turn left“\nDock map ‚Turn left‘\nDock map (see inset)\nTurn left “Arrow”\nSee „Dock map“ here.\nSee ‚Dock map‘ here.\nSee "Dock map" here.\nSee „Follow “Exit” signs“ here.\n6" Dock map\n6" Dock map\nUse "a 6" gauge Dock map".\nUse "a 6" gauge Dock map".\nHan sa »se Dock map» och gick.\n«Longue citation\navec Dock map» ici\n„Langes Zitat\nmit Dock map“ hier',
            ],
            [
              "odt",
              '<office:text><text:p>Turn left.<draw:custom-shape text:anchor-type="as-char"><svg:desc>Arrow</svg:desc></draw:custom-shape></text:p>' +
                '<text:p>Press the button,<draw:custom-shape text:anchor-type="as-char"><svg:desc>Arrow (red)</svg:desc></draw:custom-shape>then wait.</text:p>' +
                '<text:p><draw:custom-shape text:anchor-type="as-char"><svg:desc>She said “Done.”</svg:desc></draw:custom-shape>Next.</text:p>' +
                '<text:p>See (<draw:custom-shape text:anchor-type="as-char"><svg:desc>Arrow</svg:desc></draw:custom-shape>). He said “<draw:custom-shape text:anchor-type="as-char"><svg:desc>Stop</svg:desc></draw:custom-shape>”. Read &quot;<draw:custom-shape text:anchor-type="as-char"><svg:desc>Exit&quot;</svg:desc></draw:custom-shape>here.</text:p>' +
                '<text:p>Fare: <draw:custom-shape text:anchor-type="as-char"><svg:desc>$</svg:desc></draw:custom-shape>10. Non-<draw:custom-shape text:anchor-type="as-char"><svg:desc>linear/</svg:desc></draw:custom-shape>log.</text:p></office:text>',
              'Turn left. Arrow\nPress the button, Arrow (red) then wait.\nShe said “Done.” Next.\nSee (Arrow). He said “Stop”. Read "Exit" here.\nFare: $10. Non-linear/log.',
            ],
          ] as const
        ).map(([ext, body, exact]) => ({
          ext,
          parts: {
            "content.xml": `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink"><office:body>${body}</office:body></office:document-content>`,
          },
          expected: [],
          exact,
        })),
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
            "chapter.xhtml":
              '<html xmlns="http://www.w3.org/1999/xhtml"><body><p><img alt="Dock map"/>“Turn left”</p></body></html>',
          },
          expected: ["## Chapter 1\nDock map “Turn left”"],
        },
        ...["<mismatch>", "<nested>".repeat(129) + "</nested>".repeat(129)].map((trailer) => ({
          ext: "odt",
          parts: {
            "styles.xml":
              '<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:s="urn:oasis:names:tc:opendocument:xmlns:style:1.0"><office:styles>' +
              '<s:style s:name="Retired" s:family="text"><s:text-properties text:display="none"/></s:style>' +
              '<s:style s:name="Retired" s:family="paragraph"><s:text-properties text:display="none"/></s:style></office:styles>' +
              trailer +
              "</office:document-styles>",
            "content.xml":
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>Bring your <text:span text:style-name="Retired">badge</text:span>.</text:p><text:p text:style-name="Retired">Check in at reception.</text:p></office:text></office:body></office:document-content>',
          },
          expected: [],
          exact: "Bring your badge.\nCheck in at reception.",
        })),
        {
          ext: "odt",
          bounded: true,
          parts: {
            "content.xml":
              "<document><text><tracked-changes><changed-region><deletion><change-info><creator>Reviewer</creator></change-info><p>$500</p></deletion></changed-region></tracked-changes><p>Fee <change/>$700</p></text></document>",
          },
          expected: ["Fee $700"],
          absent: ["Reviewer", "$500"],
        },
        {
          ext: "odt",
          bounded: true,
          parts: {
            "content.xml":
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:t="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text>' +
              '<t:p>The shipment left.<t:note t:id="ftn0" t:note-class="footnote"><t:note-citation>1</t:note-citation><t:note-body><t:p>Inspect the seals before departure.</t:p></t:note-body></t:note> Finance booked revenue.</t:p>' +
              '<t:p>The ledger lists Tokyo<t:note t:id="ftn1" t:note-class="footnote"><t:note-citation>2</t:note-citation><t:note-body><t:p>Includes freight.</t:p><t:p>Duties excluded.</t:p></t:note-body></t:note> and Osaka.</t:p>' +
              "</office:text></office:body></office:document-content>",
          },
          expected: [
            "The shipment left.[1: Inspect the seals before departure.] Finance booked revenue.\nThe ledger lists Tokyo[2: Includes freight.\nDuties excluded.] and Osaka.",
          ],
        },
        {
          ext: "odt",
          bounded: true,
          parts: {
            "content.xml":
              '<document><text><p>Fee <office:annotation><dc:creator>Reviewer</dc:creator><dc:date>2026-01-01T00:00:00</dc:date><initials>JR</initials><p>Check</p></office:annotation>$700</p><table><table-row><table-cell office:value-type="float" office:value="150"><office:annotation><p>was 120</p></office:annotation></table-cell></table-row></table><p>Formula <math:math><math:semantics><math:mrow>x+y</math:mrow><math:annotation encoding="application/x-tex">x+y</math:annotation></math:semantics></math:math></p></text></document>',
          },
          expected: ["Fee $700\n150\nFormula x+yx+y"],
          absent: ["Reviewer", "2026-01-01", "JR", "Check", "was 120"],
        },
        {
          ext: "odt",
          bounded: true,
          parts: {
            "content.xml":
              '<office:document-content><office:automatic-styles><number:currency-style style:name="N1"><number:currency-symbol>USD</number:currency-symbol><number:number number:decimal-places="2" number:min-integer-digits="1"/></number:currency-style></office:automatic-styles><office:body><office:text><text:p>Invoice was paid in euros.</text:p></office:text></office:body></office:document-content>',
          },
          expected: ["Invoice was paid in euros."],
          absent: ["USD"],
        },
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml": `<w:document><w:body><w:tbl><w:tr><w:tc><w:p><w:r><w:t>${"A".repeat(1_000_000)}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Later cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
          },
          expected: ["A".repeat(32), "[Extracted text truncated at document extraction limits.]"],
        },
        {
          ext: "xlsx",
          bounded: true,
          parts: {
            "xl/workbook.xml": '<workbook><sheet name="Formulas" r:id="a"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/></Relationships>',
            "xl/styles.xml": '<styleSheet><cellXfs><xf numFmtId="9"/></cellXfs></styleSheet>',
            "xl/worksheets/a.xml":
              '<worksheet><row><c><f>SUM(11,22)</f><v/></c></row><row><c><f>SUM(33,44)</f><v> \n </v></c></row><row><c><f>SUM(55,66)</f></c></row><row><c t="str"><f>CHAR(13)</f><v>_x000D_</v></c><c t="str"><f>CHAR(95)&amp;"x000D_"</f><v>_x005F_x000D_</v></c></row><row><c><f>SUM(11,22)</f><v>33</v></c><c><f>SUM(0,0)</f><v>0</v></c></row></worksheet>',
          },
          expected: [
            "SUM(11,22)\nSUM(33,44)\nSUM(55,66)\nCHAR(13)\t_x000D_",
            "33 [Excel numFmtId=9; date system 1900]\t0 [Excel numFmtId=9; date system 1900]",
          ],
          absent: ["SUM(0,0)", "[Extracted text truncated"],
        },
        {
          ext: "xlsx",
          bounded: true,
          parts: {
            "xl/workbook.xml": '<workbook><sheet name="Flags" r:id="a"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/></Relationships>',
            "xl/worksheets/a.xml":
              '<worksheet><row><c r="A1" t="b"><v>1</v></c><c r="B1" t="b"><v>0</v></c><c r="C1" t="n"><v>1</v></c><c r="D1" t="b"><v>2</v></c></row></worksheet>',
          },
          expected: ["true\tfalse\t1\t2"],
        },
        {
          ext: "xlsx",
          parts: {
            "xl/workbook.xml":
              '<workbook><sheets><sheet name="Inventory _x005F_x0041_" r:id="a"/><sheet name="Budget_x0020_2026" r:id="b"/></sheets></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/second.xml"/><Relationship Id="b" Target="worksheets/first.xml"/><Relationship Id="strings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="../catalog/items.xml"/><Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="../Formatting/Cells.xml"/></Relationships>',
            "catalog/items.xml": "<sst><si><t>Reserved</t></si><si><t>Lantern</t></si></sst>",
            "formatting/cells.xml":
              '<styleSheet><numFmts><numFmt numFmtId=" +00164 " formatCode="yyyy-mm-dd"/></numFmts>' +
              '<cellXfs><xf numFmtId=" -000 "/><xf numFmtId="14"/><xf numFmtId="9"/><xf numFmtId="164"/><xf numFmtId="&#x9;0164&#xA;"/></cellXfs>' +
              '<dxfs count="1"><dxf><numFmt numFmtId="0164" formatCode="0.00"/></dxf></dxfs></styleSheet>',
            "xl/worksheets/second.xml":
              '<worksheet><sheetData><row><c r="A1" t="s"><v>0<![CDATA[1]]></v></c><c r="C1"><v>37</v></c><c r="D1" t="s"><v> <![CDATA[1]]></v></c></row></sheetData></worksheet>',
            "xl/worksheets/first.xml":
              '<worksheet><sheetData><row><c t="inlineStr"><is><t>Ferry</t></is></c><c><v>628</v></c><c s="1"><v>45292</v></c><c s="2"><v>0.25</v></c><c s="3"><v>45293</v></c><c s="4"><v>45294</v></c></row></sheetData></worksheet>',
          },
          expected: [
            "## Sheet: Inventory _x0041_",
            "Lantern\t\t37\tLantern",
            "## Sheet: Budget 2026",
            "Ferry\t628\t",
            "45292 [Excel numFmtId=14; date system 1900]",
            "0.25 [Excel numFmtId=9; date system 1900]",
            "45293 [Excel numFmtId=164; format=yyyy-mm-dd; date system 1900]",
            "45294 [Excel numFmtId=164; format=yyyy-mm-dd; date system 1900]",
          ],
        },
        {
          ext: "xlsx",
          parts: {
            "[Content_Types].xml":
              '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/worksheets/a.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
            "_rels/.rels":
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="root" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
            "xl/workbook.xml":
              '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Rates" sheetId="1" r:id="a"/></sheets></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/a.xml"/><Relationship Id="b" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
            "xl/styles.xml":
              '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="9" applyNumberFormat="1"/><xf numFmtId="10" applyNumberFormat="1"/></cellXfs></styleSheet>',
            "xl/worksheets/a.xml":
              '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:vendor="urn:test:spreadsheet-extension" mc:Ignorable="vendor"><cols><col min="2" max="3" style="1" vendor:min="8" vendor:max="8" vendor:style="0"/><vendor:col min="3" max="3" style="0"/><mc:AlternateContent><mc:Choice Requires="vendor"><col min="7" max="7" style="0"/></mc:Choice><mc:Fallback><col min="7" max="7" style="2"/></mc:Fallback></mc:AlternateContent></cols>' +
              '<vendor:cols><vendor:col min="2" max="2" style="0"/></vendor:cols><cols xmlns=""><col min="3" max="3" style="0"/></cols>' +
              '<mc:AlternateContent><mc:Choice Requires="vendor"><vendor:note>Unsupported</vendor:note><cols><col min="5" max="5" style="0"/></cols></mc:Choice>' +
              '<mc:Fallback xmlns:s="http://purl.oclc.org/ooxml/spreadsheetml/main"><s:cols><s:col min="5" max="5" style="2"/></s:cols>' +
              '<mc:AlternateContent><mc:Choice Requires="s"><s:cols><s:col min="6" max="6" style="1"/></s:cols></mc:Choice><mc:Fallback><cols><col min="6" max="6" style="0"/></cols></mc:Fallback></mc:AlternateContent>' +
              "</mc:Fallback></mc:AlternateContent><sheetData>" +
              '<row r="1" s="1" customFormat="1"><c r="A1"><v>0.25</v></c><c r="B1" s="0"><v>0.5</v></c></row>' +
              '<row r="2" s="1" customFormat="0"><c r="A2"><v>0.75</v></c><c r="B2"><v>0.125</v></c></row>' +
              '<row r="3" s="2" customFormat="true"><c r="B3"><v>0.625</v></c></row>' +
              '<row r="4"><c r="B4"/><c><v>0.375</v></c><c r="D4"><v>0.875</v></c><c r="E4"><v>0.0625</v></c><c r="F4"><v>0.9375</v></c><c r="G4"><v>0.1875</v></c></row>' +
              '</sheetData><extLst><ext uri="{F31BD25B-941E-41A7-AC6D-CC6D0F3F0C42}"><vendor:col xmlns:vendor="urn:test:spreadsheet-extension" min="2" max="2" style="0"/></ext></extLst></worksheet>',
          },
          expected: [],
          exact:
            "## Sheet: Rates\n0.25 [Excel numFmtId=9; date system 1900]\t0.5\n" +
            "0.75\t0.125 [Excel numFmtId=9; date system 1900]\n" +
            "\t0.625 [Excel numFmtId=10; date system 1900]\n" +
            "\t\t0.375 [Excel numFmtId=9; date system 1900]\t0.875\t0.0625 [Excel numFmtId=10; date system 1900]\t0.9375 [Excel numFmtId=9; date system 1900]\t0.1875 [Excel numFmtId=10; date system 1900]",
        },
        {
          ext: "xlsx",
          bounded: true,
          parts: {
            "_rels/.rels":
              '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="docs/book.xml"/></Relationships>',
            "docs/book.xml": '<workbook><sheets><sheet name="Data" r:id="a"/></sheets></workbook>',
            "docs/_rels/book.xml.rels":
              '<Relationships><Relationship Id="a" Target="sheets/data.xml"/><Relationship Id="strings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="strings.xml"/></Relationships>',
            "docs/strings.xml": "<sst><si><t>Harbor</t></si></sst>",
            "docs/styles.xml":
              '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>',
            "docs/sheets/data.xml":
              '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" s="1"><v>45293</v></c></row></sheetData></worksheet>',
          },
          expected: [
            "## Sheet: Data",
            "Harbor\t45293 [Excel numFmtId=164; format=yyyy-mm-dd; date system 1900]",
          ],
          absent: ["[Skipped document part"],
        },
        {
          ext: "xlsx",
          bounded: true,
          parts: {
            "xl/workbook.xml": '<workbook><sheet name="Phonetics" r:id="a"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/></Relationships>',
            "xl/sharedStrings.xml":
              '<sst><si><t>東京</t><rPh sb="0" eb="2"><t>とうきょう</t></rPh></si></sst>',
            "xl/worksheets/a.xml":
              '<worksheet><row><c t="s"><v>0</v></c><c t="inlineStr"><is><t>東京</t><rPh sb="0" eb="2"><t>とうきょう</t></rPh></is></c></row></worksheet>',
          },
          expected: ["## Sheet: Phonetics", "東京\t東京"],
          absent: ["とうきょう"],
        },
        {
          ext: "xlsx",
          bounded: true,
          parts: {
            "xl/workbook.xml": '<workbook><sheet name="Escapes" r:id="a"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/></Relationships>',
            "xl/sharedStrings.xml":
              "<sst><si><t>first_x000D_\nsecond</t></si><si><t>_x005F_x0041_</t></si><si><t>_x005F_x005F_x0041_</t></si><si><r><t>Bold_x000D_</t></r><r><t>_x005F_x000D_</t></r></si><si><t>&amp;_xnothex_ cap_X0041_ _x000d_ tail</t></si><si><t>_x000D_</t></si><si><t>_x005F_x000D_</t></si></sst>",
            "xl/worksheets/a.xml": `<worksheet><sheetData>${'<row><c t="s"><v>5</v></c><c t="inlineStr"><is><t>_x000D_</t></is></c></row>'.repeat(10_001)}<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c t="s"><v>2</v></c><c t="s"><v>3</v></c><c t="s"><v>4</v></c></row><row><c t="inlineStr"><is><t>_x005F_x005F_</t></is></c><c t="inlineStr"><is><t>first_x000D_second</t></is></c><c t="str"><f>A1</f><v>Total_x000D_due</v></c></row><row><c t="s"><v>6</v></c><c t="inlineStr"><is><t>_x005F_x000D_</t></is></c></row></sheetData></worksheet>`,
          },
          expected: [
            "## Sheet: Escapes\nfirst second\t_x0041_\t_x005F_x0041_\tBold _x000D_\t&_xnothex_ cap_X0041_ tail\n_x005F_\tfirst second\tTotal due\n_x000D_\t_x000D_",
          ],
          absent: ["[Extracted text truncated"],
        },
        {
          ext: "xlsx",
          bounded: true,
          parts: {
            "xl/workbook.xml":
              '<workbook><workbookPr date1904=" true "/><sheets><sheet name="Dates" r:id="a"/></sheets></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/dates.xml"/></Relationships>',
            "xl/styles.xml": '<styleSheet><cellXfs><xf numFmtId="14"/></cellXfs></styleSheet>',
            "xl/worksheets/dates.xml":
              "<worksheet><sheetData><row><c><v>1</v></c></row></sheetData></worksheet>",
          },
          expected: [],
          exact: "## Sheet: Dates\n1 [Excel numFmtId=14; date system 1904]",
        },
        {
          ext: "xlsx",
          bounded: true,
          parts: {
            "xl/workbook.xml":
              '<workbook><sheets><sheet name="Totals" r:id="a"/></sheets></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/totals.xml"/></Relationships>',
            // LibreOffice Calc saves its default cell format as a custom General format.
            "xl/styles.xml":
              '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="General"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd"/></numFmts><cellXfs><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>',
            "xl/worksheets/totals.xml":
              '<worksheet><sheetData><row><c r="A1" s="0" t="n"><v>628</v></c><c r="B1" s="1" t="n"><v>46095</v></c></row></sheetData></worksheet>',
          },
          expected: [],
          exact:
            "## Sheet: Totals\n628\t46095 [Excel numFmtId=165; format=yyyy\\-mm\\-dd; date system 1900]",
        },
        {
          ext: "xlsx",
          bounded: true,
          parts: {
            "xl/workbook.xml":
              '<workbook><sheets><sheet name="Repeated" r:id="a"/><sheet name="Unneeded" r:id="missing"/></sheets></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/repeated.xml"/></Relationships>',
            "xl/sharedStrings.xml": `<sst><si><t>${"A".repeat(1_000_000 - "## Sheet: Repeated\n".length)}</t></si></sst>`,
            "xl/worksheets/repeated.xml": `<worksheet><sheetData>${'<row><c t="s"><v>0</v></c><c t="s"><v>0</v></c></row>'.repeat(1_500)}</sheetData></worksheet>`,
          },
          expected: [
            "## Sheet: Repeated",
            "A".repeat(32),
            "[Extracted text truncated at document extraction limits.]",
          ],
        },
        {
          ext: "pptx",
          bounded: true,
          parts: {
            "ppt/presentation.xml":
              '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="a"/></p:sldIdLst></p:presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
            "ppt/slides/slide1.xml": `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
              <p:cSld>
                <p:spTree>
                  <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
                  <p:grpSpPr/>
                  <p:sp>
                    <p:nvSpPr><p:cNvPr id="2" name="Invoice"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
                    <p:spPr/>
                    <p:txBody>
                      <a:bodyPr/>
                      <a:p><a:r><a:t>Title One</a:t></a:r></a:p>
                      <a:p>
                        <a:r><a:t>Invoice </a:t></a:r>
                        <a:r><a:rPr b="1"/><a:t>INV-</a:t></a:r>
                        <a:r><a:t>0042: $1200</a:t></a:r>
                        <a:r><a:t> </a:t></a:r>
                        <a:r><a:t>due.</a:t></a:r>
                      </a:p>
                    </p:txBody>
                  </p:sp>
                </p:spTree>
              </p:cSld>
            </p:sld>`,
            "ppt/slides/_rels/slide1.xml.rels":
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="notes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notes1.xml"/></Relationships>',
            "ppt/notesSlides/notes1.xml": `<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
              <p:cSld><p:spTree><p:sp>
                <p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
                <p:spPr/>
                <p:txBody>
                  <a:bodyPr/>
                  <a:p><a:r><a:t>Confirm the due date.</a:t></a:r></a:p>
                </p:txBody>
              </p:sp></p:spTree></p:cSld>
            </p:notes>`,
          },
          expected: [
            "## Slide 1\nTitle One\nInvoice INV-0042: $1200 due.\nNotes:\nConfirm the due date.",
          ],
        },
        {
          ext: "pptx",
          bounded: true,
          parts: {
            "ppt/presentation.xml": `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
              xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
              xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main">
              <p:sldIdLst xmlns:links="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
                <p:sldId r:id="b" id="256"/><p:sldId links:id="a" id="257"/>
              </p:sldIdLst>
              <p:extLst><p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}"><p14:sectionLst>
                <p14:section name="Schedule" id="{01F07B81-39E6-4BBB-9B89-66EA253FBD29}">
                  <p14:sldIdLst><p14:sldId id="256"/><p14:sldId id="257"/></p14:sldIdLst>
                </p14:section>
              </p14:sectionLst></p:ext></p:extLst>
            </p:presentation>`,
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="a" Target="slides/slide1.xml"/><Relationship Id="b" Target="slides/slide2.xml"/></Relationships>',
            "ppt/slides/slide1.xml":
              '<p:sld><a:p><a:r><a:t>Departure</a:t></a:r></a:p><p:timing><p:tnLst><p:par><p:cTn id="1"><p:childTnLst><p:set><p:cBhvr><p:cTn id="2"/><p:tgtEl><p:spTgt spid="2"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing></p:sld>',
            "ppt/slides/slide2.xml":
              '<p:sld><a:p><x:timing><a:r><a:t>Juniper Pier</a:t></a:r></x:timing></a:p><mc:AlternateContent><mc:Choice Requires="p14"><p:timing><p:attrName>ppt_x</p:attrName></p:timing></mc:Choice></mc:AlternateContent></p:sld>',
            "ppt/slides/_rels/slide2.xml.rels":
              '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../notesSlides/ignored.xml"/><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" TargetMode="External" Target="https://example.com/notes.xml"/><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notes7.xml"/></Relationships>',
            "ppt/slides/_rels/slide1.xml.rels":
              '<Relationships><Relationship Type="http://purl.oclc.org/ooxml/officeDocument/relationships/notesSlide" Target="/ppt/slides/../notesSlides/notes3.xml"/></Relationships>',
            "ppt/notesSlides/notes7.xml":
              '<p:notes><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>evacuation code ORCHID-81</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="hdr" sz="quarter"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Harbor briefing</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="dt" idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:fld type="datetime1"><a:t>11/21/2026</a:t></a:fld></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="ftr" sz="quarter" idx="4"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Crew only</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum" sz="quarter" idx="5"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:fld type="slidenum"><a:t>57</a:t></a:fld></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
            "ppt/notesSlides/notes3.xml":
              "<p:notes><a:p><a:r><a:t>Board at gate 4</a:t></a:r></a:p></p:notes>",
            "ppt/notesSlides/ignored.xml": "<p:notes><a:p>Unrelated notes</a:p></p:notes>",
          },
          expected: [
            "## Slide 1",
            "Juniper Pier\nNotes:\nevacuation code ORCHID-81",
            "## Slide 2",
            "Departure\nNotes:\nBoard at gate 4",
          ],
          occurrences: { text: "## Slide ", count: 2 },
          absent: [
            "Unrelated notes",
            "Harbor briefing",
            "11/21/2026",
            "Crew only",
            "57",
            "style.visibility",
            "ppt_x",
            "[Skipped document part",
            "[Extracted text truncated",
          ],
        },
        {
          ext: "pptx",
          parts: {
            "ppt/presentation.xml":
              '<presentation><sldIdLst><sldId r:id="a"/></sldIdLst></presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="a" Target="slides/a.xml"/></Relationships>',
            "ppt/slides/a.xml":
              '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
              '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
              '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Visible" hidden="0"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>Harbor briefing</a:t></a:r></a:p></p:txBody></p:sp>' +
              '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Hidden" hidden="1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>Unshown draft</a:t></a:r></a:p></p:txBody></p:sp>' +
              '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="4" name="Hidden group" hidden="true"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
              '<p:sp><p:nvSpPr><p:cNvPr id="5" name="Group member"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>Unshown group draft</a:t></a:r></a:p></p:txBody></p:sp>' +
              "</p:grpSp></p:spTree></p:cSld></p:sld>",
          },
          expected: ["## Slide 1", "Harbor briefing"],
          absent: ["Unshown draft", "Unshown group draft", "[Skipped document part"],
        },
        {
          ext: "pptx",
          bounded: true,
          parts: {
            "ppt/presentation.xml":
              '<presentation><sldIdLst><sldId r:id="a"/></sldIdLst></presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="a" Target="slides/a.xml"/></Relationships>',
            "ppt/slides/a.xml": "<slide><p>Slide text</p></slide>",
            "ppt/slides/_rels/a.xml.rels":
              '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/empty.xml"/></Relationships>',
            "ppt/notesSlides/empty.xml":
              '<p:notes><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:endParaRPr/></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum" idx="5"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:fld type="slidenum"><a:t>57</a:t></a:fld></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
          },
          expected: ["Slide text"],
          absent: ["Notes:", "57"],
        },
        ...[
          { target: "deck/main.xml", prefix: "deck/" },
          { target: "/main.xml", prefix: "" },
        ].map(({ target, prefix }) => ({
          ext: "pptx",
          bounded: true,
          parts: {
            "_rels/.rels": `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${target}"/></Relationships>`,
            [`${prefix}main.xml`]:
              '<presentation><sldIdLst><sldId r:id="a"/></sldIdLst></presentation>',
            [`${prefix}_rels/main.xml.rels`]:
              '<Relationships><Relationship Id="a" Target="slides/one.xml"/></Relationships>',
            [`${prefix}slides/one.xml`]:
              "<p:sld><a:p><a:r><a:t>Harbor launch</a:t></a:r></a:p></p:sld>",
            [`${prefix}slides/_rels/one.xml.rels`]:
              '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notes/n1.xml"/></Relationships>',
            [`${prefix}notes/n1.xml`]:
              "<p:notes><a:p><a:r><a:t>Check tide table</a:t></a:r></a:p></p:notes>",
          },
          expected: ["## Slide 1", "Harbor launch\nNotes:\nCheck tide table"],
          absent: ["[Skipped document part"],
        })),
        ...[false, true].map((missing) => ({
          ext: "pptx",
          bounded: true,
          parts: {
            "ppt/presentation.xml":
              '<presentation><sldIdLst><sldId r:id="a"/></sldIdLst></presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="a" Target="slides/a.xml"/></Relationships>',
            "ppt/slides/a.xml": "<slide><p>Slide text</p></slide>",
            "ppt/slides/_rels/a.xml.rels": `<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/${missing ? "missing" : "bad"}.xml"/></Relationships>`,
            "ppt/notesSlides/bad.xml": "<notes><p>Discard broken notes</notes>",
          },
          expected: [
            "Slide text",
            `[Skipped document part: ppt/notesSlides/${missing ? "missing" : "bad"}.xml (missing or invalid XML).]`,
          ],
          absent: ["Discard broken notes", "[Extracted text truncated"],
        })),
        {
          ext: "pptx",
          bounded: true,
          parts: {
            "ppt/presentation.xml":
              '<presentation><sldIdLst><sldId r:id="a"/><sldId r:id="b"/></sldIdLst></presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="a" Target="slides/a.xml"/><Relationship Id="b" Target="slides/b.xml"/></Relationships>',
            "ppt/slides/a.xml": `<slide><p>${"A".repeat(600_000)}</p></slide>`,
            "ppt/slides/b.xml": "<slide><p>Unneeded slide</p></slide>",
            "ppt/slides/_rels/a.xml.rels":
              '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/a.xml"/></Relationships>',
            "ppt/notesSlides/a.xml": `<notes><p>evacuation code ORCHID-81 ${"B".repeat(600_000)} Unneeded notes</p></notes>`,
          },
          expected: [
            "## Slide 1",
            "A".repeat(32),
            "Notes:\nevacuation code ORCHID-81",
            "B".repeat(32),
            "[Extracted text truncated at document extraction limits.]",
          ],
          absent: ["Unneeded notes", "Unneeded slide", "## Slide 2"],
        },
        {
          ext: "odt",
          parts: {
            "content.xml":
              '<office:document><text:h text:outline-level="2">\n  Orchard\n</text:h><text:p>19<text:s text:c="3"/>violet<text:s/>crates <text:span>\n\t  shipped</text:span>   today<text:tab/>Dock<text:line-break/>Gate\u00a0B </text:p><text:p>Second</text:p><text:p>A<text:span><text:script>console.log(1);\n</text:script></text:span> B</text:p>' +
              [
                "table-of-content",
                "illustration-index",
                "table-index",
                "object-index",
                "user-index",
                "alphabetical-index",
                "bibliography",
              ]
                .map(
                  (name) =>
                    `<text:${name}><text:${name}-source><text:index-title-template>Contents</text:index-title-template><text:${name}-entry-template><text:index-entry-span>: </text:index-entry-span></text:${name}-entry-template></text:${name}-source><text:index-body><text:index-title><text:p>Contents</text:p></text:index-title><text:p>Orchard 1</text:p></text:index-body></text:${name}>`,
                )
                .join("") +
              "</office:document>",
          },
          expected: [
            `## Orchard\n19   violet crates shipped today\tDock\nGate\u00a0B\nSecond\nA B${"\nContents\nOrchard 1".repeat(7)}`,
          ],
        },
        {
          ext: "odt",
          parts: {
            "content.xml":
              '<office:document-content xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:other="urn:example:other">' +
              "<office:body><office:text><text:p>Inspection route</text:p>" +
              '<text:p><draw:frame text:anchor-type="as-char"><draw:text-box><text:p>North loading dock</text:p><text:p>South loading dock</text:p></draw:text-box></draw:frame></text:p>' +
              '<text:p>Meeting point: <draw:frame text:anchor-type="as-char"><draw:text-box><text:p>Gate 4</text:p></draw:text-box></draw:frame> at noon</text:p>' +
              "<text:p>End <other:text-box>of <text:span>route</text:span>.</other:text-box></text:p>" +
              "</office:text></office:body></office:document-content>",
          },
          expected: [
            "Inspection route\nNorth loading dock\nSouth loading dock\nMeeting point: Gate 4 at noon\nEnd of route.",
          ],
        },
        {
          ext: "odt",
          parts: {
            "content.xml":
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">' +
              '<office:body><office:text><text:h text:outline-level="2"><draw:frame text:anchor-type="paragraph"><draw:text-box>' +
              '<table:table><table:table-row><table:table-cell office:value-type="string" office:string-value="Revenue"/></table:table-row></table:table>' +
              "</draw:text-box></draw:frame></text:h><text:p>Shipping update.</text:p>" +
              '<text:p><draw:frame draw:name="Frame1" text:anchor-type="paragraph"><draw:text-box><text:p>Call the dock manager</text:p><text:p>before noon</text:p></draw:text-box></draw:frame>Trucks leave at six.</text:p>' +
              '<text:p><draw:custom-shape text:anchor-type="char" draw:name="Text Box 1"><text:p>Gate 4</text:p><text:p>North side</text:p><draw:enhanced-geometry draw:type="ooxml-rect"/></draw:custom-shape>Drivers sign in.</text:p>' +
              '<text:p>Badge <draw:custom-shape text:anchor-type="as-char"><text:p>A</text:p><text:p>B</text:p></draw:custom-shape> required.</text:p>' +
              "<table:table><table:table-row><table:table-cell><draw:custom-shape><text:p>Cell callout</text:p></draw:custom-shape></table:table-cell></table:table-row></table:table>" +
              "</office:text></office:body></office:document-content>",
          },
          exact:
            "## Revenue\n\nShipping update.\nCall the dock manager\nbefore noon\nTrucks leave at six.\nGate 4\nNorth side\nDrivers sign in.\nBadge A\nB required.\nCell callout",
          expected: [],
        },
        {
          ext: "ods",
          parts: {
            "content.xml":
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:d="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:foo="urn:example:foo"><office:body><office:spreadsheet><table:table table:name="Stock">' +
              '<table:table-row><table:table-cell><text:p>Apples</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="42"><text:p>42</text:p><draw:custom-shape table:end-cell-address="Stock.D4"><text:p>Recount on Monday</text:p></draw:custom-shape></table:table-cell></table:table-row>' +
              '<table:table-row><table:table-cell><text:p>Pears</text:p></table:table-cell><table:table-cell><draw:frame table:end-cell-address="Stock.D6"><draw:text-box><text:p>Supplier late</text:p></draw:text-box></draw:frame></table:table-cell></table:table-row>' +
              '<table:table-row><table:table-cell office:value-type="float" office:value="99"><draw:custom-shape><text:p>Check bin</text:p></draw:custom-shape></table:table-cell><table:table-cell><d:g><d:custom-shape><text:p>Grouped note</text:p></d:custom-shape></d:g></table:table-cell><table:table-cell><text:list><text:list-item><text:p>Crate A</text:p></text:list-item><text:list-item><text:p>Crate B</text:p></text:list-item></text:list><custom-shape xmlns="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" foo:xmlns="urn:example:other"><text:p>Default NS shape</text:p></custom-shape></table:table-cell></table:table-row>' +
              '<table:table-row><table:table-cell><text:p>Badge <draw:frame text:anchor-type="as-char"><draw:text-box><text:p>A</text:p></draw:text-box></draw:frame> required.</text:p></table:table-cell></table:table-row>' +
              '<table:table-row><table:table-cell><text:p>Plums</text:p></table:table-cell><table:table-cell><text:list><text:list-item><text:p>Low<text:s/><text:span><draw:frame text:anchor-type="as-char"><draw:text-box><text:p>Recount on Monday</text:p></draw:text-box></draw:frame>stock</text:span></text:p></text:list-item></text:list></table:table-cell></table:table-row>' +
              '<table:table-row><table:table-cell><text:p>Figs</text:p></table:table-cell><table:table-cell office:value-type="string" office:string-value="Available"><text:p><draw:frame text:anchor-type="as-char"><draw:text-box><text:p>Recount on Monday</text:p></draw:text-box></draw:frame></text:p></table:table-cell></table:table-row>' +
              "</table:table></office:spreadsheet></office:body></office:document-content>",
          },
          exact:
            "## Sheet: Stock\nApples\t42\nPears\n99\t\tCrate A Crate B\nBadge required.\nPlums\tLow stock\nFigs\tAvailable",
          expected: [],
        },
        {
          ext: "ods",
          parts: {
            "content.xml":
              '<office:document><table:table table:name="Cargo"><table:table-row><table:table-cell><text:p>Violet</text:p></table:table-cell><table:table-cell office:value="19"/><table:table-cell office:value="27"><text:p/></table:table-cell></table:table-row></table:table></office:document>',
          },
          expected: ["## Sheet: Cargo", "Violet\t19\t27"],
        },
        {
          ext: "ods",
          parts: {
            "content.xml":
              '<office:document><table:table table:name="   "><table:table-row><table:table-cell><text:p>North</text:p></table:table-cell></table:table-row></table:table><table:table table:name="Second"><table:table-row><table:table-cell><text:p>South</text:p></table:table-cell></table:table-row></table:table></office:document>',
          },
          expected: ["## Sheet: Untitled\nNorth", "## Sheet: Second\nSouth"],
        },
        {
          ext: "ods",
          parts: {
            "content.xml":
              '<office:document><table:table table:name="Merged">' +
              '<table:table-row><table:table-cell table:number-columns-spanned="3" table:number-rows-spanned="2"><text:p>Wide</text:p></table:table-cell><table:covered-table-cell office:value-type="float" office:value="4242"/><table:covered-table-cell office:value-type="string" office:string-value="Gone"/><table:table-cell table:number-columns-spanned="2"><text:p>After</text:p></table:table-cell><table:covered-table-cell><text:p>Tail</text:p></table:covered-table-cell></table:table-row>' +
              '<table:table-row><table:covered-table-cell table:number-columns-repeated="3"><text:p>Below</text:p></table:covered-table-cell><table:table-cell><text:p>Next</text:p></table:table-cell></table:table-row>' +
              "<table:table-row><table:covered-table-cell><text:p>Only</text:p></table:covered-table-cell></table:table-row>" +
              "<table:table-row><table:table-cell><text:p>Last</text:p></table:table-cell></table:table-row></table:table></office:document>",
          },
          expected: ["## Sheet: Merged", "Wide\t\t\tAfter\n\t\t\tNext\nLast"],
          absent: ["4242", "Gone", "Tail", "Below", "Only", "After\t"],
        },
        {
          ext: "ods",
          bounded: true,
          parts: {
            "content.xml":
              '<office:document><table:table table:name="Padded rows"><table:table-row><table:table-cell><text:p>Left</text:p></table:table-cell><table:table-cell table:number-columns-repeated="2"/><table:table-cell><text:p>Right</text:p></table:table-cell></table:table-row><table:table-row table:number-rows-repeated="1048575"><table:table-cell/></table:table-row></table:table></office:document>',
          },
          expected: ["## Sheet: Padded rows", "Left\t\t\tRight"],
          absent: ["[Extracted text truncated"],
        },
        {
          ext: "ods",
          bounded: true,
          parts: {
            "content.xml":
              '<office:document><table:table table:name="Padded"><table:table-row><table:table-cell><text:p>Populated</text:p></table:table-cell><table:table-cell table:number-columns-repeated="16383"/></table:table-row><table:table-row table:number-rows-repeated="1048575"><table:table-cell table:number-columns-repeated="16384"><text:p/></table:table-cell></table:table-row></table:table></office:document>',
          },
          expected: ["## Sheet: Padded", "Populated"],
          absent: ["[Extracted text truncated", "\t"],
        },
        {
          ext: "ods",
          bounded: true,
          parts: {
            "content.xml": `<office:document><table:table table:name="Repeated"><table:table-row><table:table-cell table:number-columns-repeated="512"><text:p>Lead ${"a".repeat(600_000)} Tail</text:p></table:table-cell></table:table-row></table:table></office:document>`,
          },
          expected: [
            "## Sheet: Repeated",
            "Lead ",
            " Tail\tLead ",
            "[Extracted text truncated at document extraction limits.]",
          ],
        },
        {
          ext: "odp",
          parts: {
            "content.xml":
              '<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">' +
              "<draw:page><draw:frame><draw:text-box><text:p>\n  First\n\t  slide <text:page-number>&lt;number&gt;</text:page-number></text:p></draw:text-box></draw:frame>" +
              "<svg:title>Overview</svg:title>" +
              '<presentation:notes><draw:frame presentation:class="notes"><draw:text-box><text:p>Speaker notes for slide <text:page-number>&lt;number&gt;</text:page-number></text:p></draw:text-box></draw:frame>' +
              '<draw:frame class="header"><draw:text-box><text:p>Extra notes</text:p></draw:text-box></draw:frame>' +
              '<draw:g><draw:frame xmlns:pres="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" pres:class="footer"><draw:text-box><text:p>Crew only</text:p></draw:text-box></draw:frame></draw:g>' +
              '<draw:frame presentation:class="page-number"><draw:text-box><text:p>57</text:p></draw:text-box></draw:frame></presentation:notes></draw:page>' +
              "<draw:page><text:p>Second</text:p><presentation:notes>" +
              '<draw:frame presentation:class="page-number"><draw:text-box><text:p><text:page-number>&lt;number&gt;</text:page-number></text:p></draw:text-box></draw:frame>' +
              '<draw:frame presentation:class="header"><draw:text-box><text:p>Harbor briefing</text:p></draw:text-box></draw:frame>' +
              '<draw:frame presentation:class="date-time"><draw:text-box><text:p>11/21/2026</text:p></draw:text-box></draw:frame>' +
              '<draw:frame presentation:class="page"><svg:title>Slide image</svg:title></draw:frame>' +
              "<draw:g><draw:page-thumbnail>" +
              "<svg:title>Slide preview</svg:title><svg:desc>Thumbnail metadata</svg:desc>" +
              "</draw:page-thumbnail></draw:g></presentation:notes></draw:page>" +
              "<draw:page><text:p>Third</text:p><presentation:notes><draw:frame><draw:text-box>" +
              '<table:table><table:table-column/><table:table-row><table:table-cell office:value-type="float" office:value="42"/></table:table-row></table:table>' +
              "</draw:text-box></draw:frame></presentation:notes></draw:page></office:document>",
          },
          expected: [],
          exact:
            "## Slide 1\nFirst slide 1\nOverview\nNotes:\nSpeaker notes for slide 1\nExtra notes\n\n## Slide 2\nSecond\n\n## Slide 3\nThird\n\nNotes:\n42",
        },
        {
          ext: "odp",
          parts: {
            "content.xml":
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:ooo="http://openoffice.org/2010/draw" xmlns:foreign="urn:example"><office:body><office:presentation><draw:page>' +
              '<draw:custom-shape draw:name="Visible"><text:p>Visible slide text</text:p></draw:custom-shape>' +
              '<draw:custom-shape draw:name="Draft" ooo:display="none"><text:p>Unshown slide draft</text:p></draw:custom-shape>' +
              '<draw:frame ooo:display="screen"><draw:text-box><text:p>Screen-only text</text:p></draw:text-box></draw:frame>' +
              '<draw:frame ooo:display="printer"><draw:text-box><text:p>Printed handout only</text:p></draw:text-box></draw:frame>' +
              '<draw:frame draw:layer="PrintOnly"><draw:text-box><text:p>Print-only layer</text:p></draw:text-box></draw:frame>' +
              '<draw:frame draw:layer="layout"><draw:text-box><text:p>Layout layer</text:p></draw:text-box></draw:frame>' +
              '<draw:custom-shape foreign:display="none"><text:p>Foreign display</text:p></draw:custom-shape>' +
              "</draw:page></office:presentation></office:body></office:document-content>",
            "styles.xml":
              '<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:master-styles><draw:layer-set>' +
              '<draw:layer draw:name="layout"/><draw:layer draw:name="PrintOnly" draw:display="printer"/>' +
              "</draw:layer-set></office:master-styles></office:document-styles>",
          },
          expected: [],
          exact: "## Slide 1\nVisible slide text\nScreen-only text\nLayout layer\nForeign display",
        },
        {
          // Impress saves a slide number field in a slide shape as the placeholder "<number>".
          ext: "odp",
          parts: {
            "content.xml":
              '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:presentation>' +
              '<draw:page draw:name="One"><draw:frame><draw:text-box><text:p>Slide <text:page-number>&lt;number&gt;</text:page-number></text:p></draw:text-box></draw:frame></draw:page>' +
              '<draw:page draw:name="Two"><draw:frame><draw:text-box><text:p>Slide <text:page-number>&lt;number&gt;</text:page-number></text:p></draw:text-box></draw:frame></draw:page>' +
              "</office:presentation></office:body></office:document-content>",
          },
          expected: [],
          exact: "## Slide 1\nSlide 1\n\n## Slide 2\nSlide 2",
        },
        {
          // LibreOffice saves a slide number field in a PPTX shape with the same "<number>" text.
          ext: "pptx",
          parts: {
            "ppt/presentation.xml":
              '<presentation firstSlideNum="0"><sldIdLst><sldId r:id="a"/><sldId r:id="b"/></sldIdLst></presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="a" Target="slides/a.xml"/><Relationship Id="b" Target="slides/b.xml"/></Relationships>',
            "ppt/slides/a.xml":
              '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
              '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Number"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>Slide </a:t></a:r><a:fld id="{1}" type="slidenum"><a:t>&lt;number&gt;</a:t></a:fld></a:p></p:txBody></p:sp>' +
              "</p:spTree></p:cSld></p:sld>",
            "ppt/slides/b.xml":
              '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
              '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Number"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>Slide </a:t></a:r><a:fld id="{1}" type="slidenum"><a:t>7</a:t></a:fld></a:p></p:txBody></p:sp>' +
              "</p:spTree></p:cSld></p:sld>",
          },
          expected: ["## Slide 1\nSlide 0", "## Slide 2\nSlide 7"],
          absent: ["<number>"],
        },
        {
          ext: "ods",
          bounded: true,
          parts: {
            "content.xml": `<office:document>${Array.from(
              { length: 256 },
              (_, index) =>
                `<table:table table:name="${index === 0 ? "Shared" : "Unneeded"}"><table:table-row><table:table-cell table:number-columns-repeated="512"><text:p>${"B".repeat(4096)}</text:p></table:table-cell></table:table-row></table:table>`,
            ).join("")}</office:document>`,
          },
          expected: [
            "## Sheet: Shared",
            "B".repeat(32),
            "[Extracted text truncated at document extraction limits.]",
          ],
          absent: ["## Sheet: Unneeded"],
        },
        {
          ext: "odt",
          bounded: true,
          parts: {
            "content.xml": `<office:document><text:p>Before whitespace</text:p><table:table><table:table-row table:number-rows-repeated="10000"><table:table-cell table:number-columns-repeated="512"><text:p>${" ".repeat(10_000)}</text:p></table:table-cell></table:table-row></table:table><text:p>Unneeded</text:p></office:document>`,
          },
          expected: ["Before whitespace", "Unneeded"],
          absent: ["[Extracted text truncated"],
        },
        ...["odt", "odp", "ods"].flatMap((ext) =>
          [false, true].map((rows) => ({
            ext,
            bounded: true,
            parts: {
              "content.xml": `<office:document><draw:page>${Array.from(
                { length: 256 },
                () =>
                  `<table:table><table:table-row${rows ? ' table:number-rows-repeated="10000"' : ""}><table:table-cell table:number-columns-repeated="512"><text:p>${"Budget ".repeat(rows ? 160 : 585)}</text:p></table:table-cell></table:table-row></table:table>`,
              ).join(
                "",
              )}</draw:page><draw:page><text:p>Unneeded</text:p></draw:page></office:document>`,
            },
            expected: ["Budget ", "[Extracted text truncated at document extraction limits.]"],
            absent: ["Unneeded"],
          })),
        ),
        {
          ext: "docx",
          bounded: true,
          parts: {
            "word/document.xml": `<w:document><w:p><w:t>${"A".repeat(1_000_100)}</w:t></w:p><w:p><w:t>Unneeded</w:t></w:p></w:document>`,
          },
          expected: ["A".repeat(32), "[Extracted text truncated at document extraction limits.]"],
          absent: ["Unneeded"],
        },
        {
          ext: "pptx",
          bounded: true,
          parts: {
            "ppt/presentation.xml":
              '<p:presentation><p:sldIdLst><p:sldId r:id="a"/><p:sldId r:id="missing"/></p:sldIdLst></p:presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="a" Target="slides/slide.xml"/></Relationships>',
            "ppt/slides/slide.xml": `<p:sld><a:p><a:t>${"A".repeat(1_000_100)}</a:t></a:p></p:sld>`,
          },
          expected: [
            "## Slide 1",
            "A".repeat(32),
            "[Extracted text truncated at document extraction limits.]",
          ],
          absent: ["## Slide 2"],
        },
        {
          ext: "epub",
          bounded: true,
          parts: {
            "META-INF/container.xml": '<container><rootfile full-path="book.opf"/></container>',
            "book.opf":
              '<package><item id="a" href="a.xhtml"/><itemref idref="a"/><itemref idref="missing"/></package>',
            "a.xhtml": `<html><body><p>${"A".repeat(1_000_100)}</p></body></html>`,
          },
          expected: [
            "## Chapter 1",
            "A".repeat(32),
            "[Extracted text truncated at document extraction limits.]",
          ],
          absent: ["## Chapter 2"],
        },
        {
          ext: "epub",
          parts: {
            "META-INF/container.xml":
              '<container><rootfile full-path="OEBPS/book.opf"/></container>',
            "OEBPS/book.opf":
              '<package><manifest><item id="a" href="a.xhtml"/><item id="b" href="b.xhtml"/><item id="c" href="c.xhtml"/><item id="d" href="d.xhtml"/></manifest><spine><itemref idref="b"/><itemref idref="a" hidden=""/><itemref idref="c"/><itemref idref="d"/></spine></package>',
            "OEBPS/a.xhtml":
              '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd"><html><body><p>Last chapter</p><div>Totals<table><caption>Table 1: Revenue</caption><tr><th>Q1</th><th>Q2</th></tr><tr><td>100</td><td>200</td></tr></table></div><table><caption><p>Table 2: Costs</p></caption><tr><td>Rent</td></tr></table><p>Price <s>10</s> 8 <del>old</del></p><p><ruby>山路<rt>やまみち</rt></ruby>を歩く。<ruby>東京<rp>（</rp><script type="application/json">{}</script><rt>とうきょう</rt><script type="application/json">{}</script><rp>）</rp></ruby>に着く。<ruby>川<rt/></ruby>を見る。<ruby>海<rp/><rt>うみ</rt><rp> </rp></ruby>まで。</p><p><ruby><rb>旧</rb><rb>金</rb><rb>山</rb><rtc>San Francisco</rtc></ruby>と<ruby><rb>東京</rb><rtc><rt>とうきょう</rt></rtc></ruby>。</p></body></html>',
            "OEBPS/b.xhtml":
              '<!DOCTYPE html><html><head><title>My Novel</title><meta name="author" content="Hidden Author"/></head><body><h1>First chapter</h1><p>Larkspur</p><p>Map: <img src="map.png" alt="North &amp; south piers"/> open<img src="blank.png" alt=""/><img src="missing.png"/>.</p><div><img src="cover.png" alt="Cover art"/></div><img hidden="" src="draft.png" alt="Hidden image text"/><img src="none.png" alt="Display none image" style="width: 1em; DISPLAY: none"/><img src="invisible.png" alt="Invisible image" style="visibility:hidden !important"/><div>Direct div<section>Direct section<li>Direct item <em>emphasis</em> trailing</li></section></div><div>Account: A<br/>Balance: 731<line-break/>Currency: USD</div><table><thead><tr><th>Heading</th><th>Total</th></tr></thead><tbody><tr><td>Important value</td><td>731</td></tr><tr><td>Before<table><tr><td>Inner</td></tr></table>After</td><td>Neighbor</td></tr></tbody></table><dl><dt>Port</dt><dd>443</dd><dt>Timeout</dt><dd>30 seconds</dd></dl><p hidden="">Draft note</p><div hidden="hidden">Hidden block<p>Hidden nested</p></div><p hidden="UNTIL-FOUND">Findable note</p><p aria-hidden="true">Decorative note</p><p x:hidden="true">Prefixed note</p><ol><li>Before boarding<ul><li>Check passports<ol><li>Compare names</li></ol></li><li>Confirm gate</li></ul></li><li>Board promptly</li><li><p>Before landing</p><ul><li>Collect bags</li></ul></li></ol>' +
              "<ol><li>Indented\n  <ul><li>Alpha</li></ul></li></ol>" +
              '<div>Board<template><h2>Sample berth</h2><img alt="Sample map"/></template> now.</div>' +
              "<p>Keep <template>Example sailing at dawn.</template>reading.</p>" +
              "<style>.published{display:block!important}</style>" +
              '<p style="display:none!important; display:block!important">Service charge: $700.</p>' +
              '<div style="DISPLAY: /* draft */ none ! important; display:block"><p>Cancelled surcharge: $500.</p><img alt="Hidden invoice illustration"/></div>' +
              '<p>Review <span style="display:none!important">the retired version of </span>this invoice.</p>' +
              '<p style="display:block !important; display:none">Total due: $700.</p>' +
              '<p class="published" style="display:none">Bank transfer accepted.</p>' +
              '<p style="--label: &quot;example;display:none!important;&quot;">Payment due tomorrow.</p>' +
              '<p style="--options: {label: draft; display:none!important;};">Payment instructions.</p>' +
              '<p style="--options:[);display:none!important">Accounts contact.</p>' +
              '<p style="display:none!important;--label:&quot;draft&#10;;display:block!important">Visible total: $700.</p>' +
              '<img alt="Hidden old payment instructions" style="--label:old\\ payment;display:none"/></body></html>',
            "OEBPS/c.xhtml": '<html hidden=""><body><p>Root hidden</p></body></html>',
            "OEBPS/d.xhtml":
              '<xh:html xmlns:xh="http://www.w3.org/1999/xhtml"><xh:body><xh:p>Start <template>Visible excerpt</template>' +
              "<xh:template>Hidden excerpt</xh:template> end.</xh:p></xh:body></xh:html>",
          },
          expected: [
            "## Chapter 1",
            "\n# First chapter",
            "Larkspur",
            "Map: North & south piers open.",
            "Cover art",
            "Direct div",
            "Direct section",
            "Direct item emphasis trailing",
            "Account: A\nBalance: 731\nCurrency: USD",
            "Heading\tTotal",
            "Important value\t731",
            "Before Inner After\tNeighbor",
            "Port\n443\nTimeout\n30 seconds",
            "Findable note\nDecorative note\nPrefixed note",
            "Before boarding\nCheck passports\nCompare names\n\nConfirm gate\n\nBoard promptly",
            "Before landing\nCollect bags",
            "Indented\n  Alpha",
            "Board now.\nKeep reading.",
            "Service charge: $700.\nReview this invoice.\nTotal due: $700.",
            "Bank transfer accepted.\nPayment due tomorrow.\nPayment instructions.\nAccounts contact.\nVisible total: $700.",
            "## Chapter 2",
            "Last chapter",
            "Totals\nTable 1: Revenue\nQ1\tQ2\n100\t200",
            "Table 2: Costs\nRent",
            "Price 10 8 old",
            "山路(やまみち)を歩く。東京（とうきょう）に着く。川を見る。海(うみ) まで。",
            "旧金山(San Francisco)と東京(とうきょう)。",
            "## Chapter 3",
            "## Chapter 4\nStart Visible excerpt end.",
          ],
          absent: [
            "My Novel",
            "Hidden Author",
            "Draft note",
            "Hidden block",
            "Hidden nested",
            "Hidden image text",
            "Display none image",
            "Invisible image",
            "Root hidden",
            "Sample berth",
            "Sample map",
            "Example sailing at dawn.",
            "Cancelled surcharge",
            "Hidden invoice illustration",
            "Hidden old payment instructions",
            "Hidden excerpt",
          ],
        },
      ];
      for (const [caseIndex, item] of cases.entries()) {
        const local: Buffer[] = [];
        const central: Buffer[] = [];
        let offset = 0;
        for (const [name, content] of Object.entries(item.parts)) {
          const data = Buffer.from(content!);
          const compressed = /\.(bmp|bin)$/.test(name) ? NodeZlib.deflateRawSync(data) : data;
          const filename = Buffer.from(name);
          const header = Buffer.alloc(30);
          header.writeUInt32LE(0x04034b50);
          header.writeUInt16LE(20, 4);
          header.writeUInt16LE(compressed === data ? 0 : 8, 8);
          header.writeUInt32LE(NodeZlib.crc32(data), 14);
          header.writeUInt32LE(compressed.length, 18);
          header.writeUInt32LE(data.length, 22);
          header.writeUInt16LE(filename.length, 26);
          const directory = Buffer.alloc(46);
          directory.writeUInt32LE(0x02014b50);
          directory.writeUInt16LE(20, 4);
          directory.writeUInt16LE(20, 6);
          directory.writeUInt16LE(compressed === data ? 0 : 8, 10);
          directory.writeUInt32LE(NodeZlib.crc32(data), 16);
          directory.writeUInt32LE(compressed.length, 20);
          directory.writeUInt32LE(data.length, 24);
          directory.writeUInt16LE(filename.length, 28);
          directory.writeUInt32LE(offset, 42);
          local.push(header, filename, compressed);
          central.push(directory, filename);
          offset += header.length + filename.length + compressed.length;
        }
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50);
        end.writeUInt16LE(central.length / 2, 8);
        end.writeUInt16LE(central.length / 2, 10);
        end.writeUInt32LE(Buffer.concat(central).length, 12);
        end.writeUInt32LE(offset, 16);
        const path = NodePath.join(config.attachmentsDir, `structure-${caseIndex}.${item.ext}`);
        NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
        const extracted = yield* Effect.promise(() => extractDocumentText(path, `.${item.ext}`));
        let previous = -1;
        for (const expected of item.expected) {
          const index = extracted.indexOf(expected);
          expect(index, `${item.ext}: ${expected} in ${extracted.slice(0, 500)}`).toBeGreaterThan(
            previous,
          );
          previous = index;
        }
        if ("occurrences" in item)
          expect(extracted.split(item.occurrences.text).length - 1).toBe(item.occurrences.count);
        if ("absent" in item)
          for (const absent of item.absent) expect(extracted).not.toContain(absent);
        if ("exact" in item) expect(extracted).toBe(item.exact);
        if (("bounded" in item && item.bounded) || item.ext === "epub") {
          expect(extracted.length).toBeLessThan(1_000_100);
          expect(extracted.match(/\[Extracted text truncated/g)?.length ?? 0).toBeLessThanOrEqual(
            1,
          );
          const documents = yield* DocumentText.DocumentText;
          expect(yield* documents.ensure(path)).toBe(path + ".txt");
          expect(NodeFS.readFileSync(path + ".txt", "utf8")).toBe(extracted);
        }
        if (item.ext === "docx") {
          end.writeUInt16LE(2049, 8);
          end.writeUInt16LE(2049, 10);
          NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
          yield* Effect.promise(async () => {
            expect(await extractDocumentText(path, ".docx")).toContain("[Extracted text truncated");
          });
          end.writeUInt16LE(central.length / 2, 8);
          end.writeUInt16LE(central.length / 2, 10);
          central[0]!.writeUInt16LE(8, 10);
          central[0]!.writeUInt32LE(33 * 1024 * 1024, 24);
          NodeFS.writeFileSync(path, Buffer.concat([...local, ...central, end]));
          yield* Effect.promise(async () => {
            expect(await extractDocumentText(path, ".docx")).toContain("[Extracted text truncated");
          });
        }
      }
      const path = NodePath.join(config.attachmentsDir, "unicode.rtf");
      NodeFS.writeFileSync(
        path,
        String.raw`{\rtf1\ansi{\fonttbl hidden}Hello\tab world\par Unicode \u945?{\*\secret hidden}}`,
      );
      const extracted = yield* Effect.promise(() => extractDocumentText(path, ".rtf"));
      expect(extracted).toContain("Hello\tworld\nUnicode α");
      expect(extracted).not.toContain("hidden");

      for (const [name, content, expected] of [
        [
          "cyrillic-escaped",
          String.raw`{\rtf1\ansi\ansicpg1251 \'cf\'f0\'e8\'e2\'e5\'f2 {\ansicpg1252 \'e9} \'cc\'ee\'f1\'ea\'e2\'e0}`,
          "Привет é Москва",
        ],
        [
          "cyrillic-raw",
          Buffer.concat([
            Buffer.from(String.raw`{\rtf1\ansi\ansicpg1251 `),
            Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]),
            Buffer.from("}"),
          ]),
          "Привет",
        ],
      ] as const) {
        const encodedPath = NodePath.join(config.attachmentsDir, `${name}.rtf`);
        NodeFS.writeFileSync(encodedPath, content);
        expect(yield* Effect.promise(() => extractDocumentText(encodedPath, ".rtf"))).toBe(
          expected,
        );
        const documents = yield* DocumentText.DocumentText;
        expect(yield* documents.ensure(encodedPath)).toBe(extractedTextPath(encodedPath));
        expect(NodeFS.readFileSync(extractedTextPath(encodedPath), "utf8")).toBe(expected);
      }
      const notebookPath = NodePath.join(config.attachmentsDir, "limited.ipynb");
      NodeFS.writeFileSync(
        notebookPath,
        JSON.stringify({ cells: Array.from({ length: 10_001 }, () => ({ source: "Kept" })) }),
      );
      const notebookLimited = yield* Effect.promise(() =>
        extractDocumentText(notebookPath, ".ipynb"),
      );
      expect(notebookLimited).toContain("## Cell 10000");
      expect(notebookLimited).not.toContain("## Cell 10001");
      expect(notebookLimited.match(/\[Extracted text truncated/g)).toHaveLength(1);
      expect(yield* (yield* DocumentText.DocumentText).ensure(notebookPath)).toBe(
        notebookPath + ".txt",
      );
      expect(NodeFS.readFileSync(notebookPath + ".txt", "utf8")).toBe(notebookLimited);
      const progressPath = NodePath.join(config.attachmentsDir, "progress.ipynb");
      NodeFS.writeFileSync(
        progressPath,
        JSON.stringify({
          cells: [
            {
              cell_type: "code",
              source: "train()",
              outputs: [
                {
                  output_type: "stream",
                  name: "stderr",
                  text: [`${"  1%|#               |\r".repeat(50_000)}100%|################|\n`],
                },
              ],
            },
            { cell_type: "markdown", source: "Later cell survived" },
          ],
        }),
      );
      const progressExtracted = yield* Effect.promise(() =>
        extractDocumentText(progressPath, ".ipynb"),
      );
      expect(progressExtracted).toContain("100%|################|");
      expect(progressExtracted).not.toContain("1%|#");
      expect(progressExtracted).toContain("Later cell survived");
      expect(progressExtracted).not.toContain("[Extracted text truncated");
      const errorPath = NodePath.join(config.attachmentsDir, "limited-error.ipynb");
      NodeFS.writeFileSync(
        errorPath,
        JSON.stringify({
          cells: [
            {
              cell_type: "code",
              source: "1 / 0",
              outputs: [
                {
                  output_type: "error",
                  ename: "ZeroDivisionError",
                  evalue: "division by zero",
                  traceback: ["\u001b[31m" + "trace".repeat(250_000) + "\u001b[0m", "After limit"],
                },
              ],
            },
          ],
        }),
      );
      const errorLimited = yield* Effect.promise(() => extractDocumentText(errorPath, ".ipynb"));
      expect(errorLimited).toContain("ZeroDivisionError: division by zero\ntrace");
      expect(errorLimited.length).toBeLessThan(1_000_100);
      expect(errorLimited.match(/\[Extracted text truncated/g)).toHaveLength(1);
      expect(errorLimited).not.toContain("After limit");
      expect(errorLimited).not.toContain("\u001b");
      const deepPath = NodePath.join(config.attachmentsDir, "deep.rtf");
      NodeFS.writeFileSync(
        deepPath,
        String.raw`{\rtf1 Kept` + "{".repeat(128) + "Lost" + "}".repeat(129),
      );
      const deepLimited = yield* Effect.promise(() => extractDocumentText(deepPath, ".rtf"));
      expect(deepLimited).toBe("Kept\n\n[Extracted text truncated at document extraction limits.]");
      const unsupportedPath = NodePath.join(config.attachmentsDir, "unsupported-codepage.rtf");
      NodeFS.writeFileSync(unsupportedPath, String.raw`{\rtf1\ansi\ansicpg99999 \'82\'a0}`);
      yield* Effect.promise(async () => {
        await expect(extractDocumentText(unsupportedPath, ".rtf")).rejects.toThrow(
          "Unsupported RTF code page",
        );
      });
      expect(yield* (yield* DocumentText.DocumentText).ensure(unsupportedPath)).toBeUndefined();
      expect(NodeFS.existsSync(extractedTextPath(unsupportedPath))).toBe(false);
      NodeFS.writeFileSync(
        path,
        String.raw`{\rtf1 ` + "x".repeat(999_999) + String.raw`\u-10179?\u-8576? After}`,
      );
      const unicodeTruncated = yield* Effect.promise(() => extractDocumentText(path, ".rtf"));
      expect(unicodeTruncated).toContain("[Extracted text truncated");
      expect(unicodeTruncated.isWellFormed()).toBe(true);
      expect(unicodeTruncated.startsWith("x".repeat(999_999))).toBe(true);
      NodeFS.writeFileSync(path, String.raw`{\rtf1 First` + " ".repeat(1_000_100) + "Last}");
      const whitespaceTruncated = yield* Effect.promise(() => extractDocumentText(path, ".rtf"));
      expect(whitespaceTruncated).toBe(
        "First\n\n[Extracted text truncated at document extraction limits.]",
      );
      const documents = yield* DocumentText.DocumentText;
      expect(yield* documents.ensure(path)).toBe(extractedTextPath(path));
      expect(NodeFS.readFileSync(extractedTextPath(path), "utf8")).toBe(whitespaceTruncated);
      NodeFS.truncateSync(path, 17 * 1024 * 1024);
      yield* Effect.promise(async () => {
        expect(await extractDocumentText(path, ".rtf")).toContain("[Extracted text truncated");
      });
    }).pipe(Effect.provide(layer)),
  );
  it.effect("keeps selected values intact and appends an actual readable server path", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, `${attachment.id}.txt`);
      NodeFS.writeFileSync(path, "spec");
      const original = { q: ["First", "Second"], other: "No file" };
      const answers = yield* appendUserInputAttachmentPaths({
        answers: original,
        attachmentsDir: config.attachmentsDir,
        attachmentsByQuestionId: { q: [attachment] },
      });
      expect(answers.q).toEqual([
        "First",
        "Second",
        `Attached file "spec \\"final\\".txt": ${JSON.stringify(path)}`,
      ]);
      expect(answers.other).toBe("No file");
      expect(original.q).toEqual(["First", "Second"]);
      expect(NodeFS.readFileSync(path, "utf8")).toBe("spec");
      const specialKey = yield* appendUserInputAttachmentPaths({
        answers: {},
        attachmentsDir: config.attachmentsDir,
        attachmentsByQuestionId: { ["__proto__"]: [attachment] },
      });
      expect(Object.keys(specialKey)).toEqual(["__proto__"]);
      expect(specialKey["__proto__"]).toContain(JSON.stringify(path));
    }).pipe(Effect.provide(layer)),
  );
});
