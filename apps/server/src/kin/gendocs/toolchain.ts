import { KinChatError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../../config.ts";
import { ProcessRunner } from "../../processRunner.ts";
import { forkParked, ServerActivation } from "../../serverActivation.ts";

/**
 * Typst, the one renderer recipes use for PDF: a single static binary with its own fonts,
 * Apache-2.0. Fetched after server activation or on demand from the release named here, checked
 * against the checksum pinned here, kept under the T3 home, and run by the server (`render.ts`).
 */

const TYPST_VERSION = "0.15.1";
const TYPST_RELEASES: Readonly<
  Record<string, { readonly target: string; readonly sha256: string }>
> = {
  "linux-x64": {
    target: "x86_64-unknown-linux-musl",
    sha256: "a6d077d0a95eed5a2eba715b2dae06be954f624ccbf85758a03f389ded33118c",
  },
  "linux-arm64": {
    target: "aarch64-unknown-linux-musl",
    sha256: "5aa8d74a3d906e60ea12a66ac2f37f8eef1b14cbad7182a745e393a10c23dcee",
  },
  "darwin-arm64": {
    target: "aarch64-apple-darwin",
    sha256: "48f62ed034aa3a7978309579ac6ca00045e2ef0da73114e8af27cfd8e74dc05a",
  },
  "darwin-x64": {
    target: "x86_64-apple-darwin",
    sha256: "7f9fdd9584866245de9a79e0add8f9236fae6f40a8a45e2c4771ccc14db4e0fa",
  },
};
/**
 * Open-licence fonts recipes may name besides Typst's own (Libertinus Serif, New Computer Modern,
 * DejaVu Sans Mono): Poppins, a geometric sans, and Mukta, a humanist sans, each with Latin, the
 * rupee sign and Devanagari. SIL OFL 1.1, from google/fonts at this commit, checked by checksum.
 */
const FONTS_COMMIT = "35e77c3854970a550d9894a85aba21420813a019";
const FONT_FILES: ReadonlyArray<{ readonly path: string; readonly sha256: string }> = [
  {
    path: "ofl/poppins/Poppins-Regular.ttf",
    sha256: "7e65201e9b79159e2300267cc885e16c8dcef2424cdfa09a29bfb0980a94a7ba",
  },
  {
    path: "ofl/poppins/Poppins-Bold.ttf",
    sha256: "983676516167748b74de6f4771fb384c664fd913acb8b471122ecacf5da5ea6c",
  },
  {
    path: "ofl/mukta/Mukta-Regular.ttf",
    sha256: "2958e4af564507df2a856164df6f9978dacb03f999a4f34a0c269dc8a4de9688",
  },
  {
    path: "ofl/mukta/Mukta-Bold.ttf",
    sha256: "7d22891cd57507b04af95a67ffaf59b7073b3595a27d1cfbbcefb418de820a12",
  },
];
const MAX_FONT_BYTES = 2 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
const MAX_MEMBERS = 200;

/**
 * Why a Typst archive's listing isn't one Kin trusts: every member a plain file or folder inside
 * `root`, no absolute or climbing name, no link. `verbose` is `tar -tv` for the same members.
 */
export const tarProblem = (
  names: ReadonlyArray<string>,
  verbose: ReadonlyArray<string>,
  root: string,
): string | undefined => {
  if (names.length === 0 || names.length > MAX_MEMBERS || names.length !== verbose.length)
    return "a listing that doesn't add up";
  for (const [index, name] of names.entries()) {
    const line = verbose[index]!;
    if (
      name.startsWith("/") ||
      name.split("/").includes("..") ||
      (name !== root && name !== `${root}/` && !name.startsWith(`${root}/`))
    )
      return `a member named ${name}`;
    if (!/^[-d]/.test(line) || line.includes(" -> ") || line.includes(" link to "))
      return `a link at ${name}`;
  }
  return undefined;
};

const toolsRoot = (baseDir: string) => `${baseDir}/kin-tools`;
/** The directories an agent's shell reads and finds on its PATH; one per pinned tool. */
export const toolDirectories = (baseDir: string) => [
  `${toolsRoot(baseDir)}/typst-${TYPST_VERSION}`,
];
/** A font fetch gives up after this, and a failed one isn't tried again for the pause. */
const FONT_FETCH_TIMEOUT = "1 minute";
const FONT_RETRY_PAUSE_MS = 10 * 60_000;
const fontsDirectory = (baseDir: string) =>
  `${toolsRoot(baseDir)}/fonts-${FONTS_COMMIT.slice(0, 12)}`;
/** The pinned fonts' file names, as a page loads them (`KIN_VISUAL_FONTS`). */
export const PINNED_FONT_FILES = FONT_FILES.map((font) =>
  font.path.slice(font.path.lastIndexOf("/") + 1),
);
/** Where a pinned font's file is once fetched; `undefined` for a name that isn't one of them. */
export const pinnedFontPath = (baseDir: string, file: string) =>
  PINNED_FONT_FILES.includes(file) ? `${fontsDirectory(baseDir)}/${file}` : undefined;

export class KinToolchain extends Context.Service<
  KinToolchain,
  {
    /** The pinned Typst's path on this host, fetched first if need be, or why there is none. */
    readonly ensure: () => Effect.Effect<string, KinChatError>;
    /** The pinned Typst's path when this host already has it; never fetches. */
    readonly present: () => Effect.Effect<string | undefined>;
    /** The folder of Kin's pinned fonts, fetched first if need be; `undefined` when it can't be. */
    readonly fonts: () => Effect.Effect<string | undefined>;
  }
>()("t3/kin/gendocs/toolchain/KinToolchain") {}

const isChatError = Schema.is(KinChatError);
const unavailable = (message: string) => new KinChatError({ reason: "unavailable", message });

export const layer = Layer.effect(
  KinToolchain,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* ServerConfig;
    const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
    const runner = yield* ProcessRunner;
    const digest = yield* Digest.Digest;
    const lock = yield* Semaphore.make(1);
    const [directory] = toolDirectories(baseDir);
    const binary = `${directory!}/typst`;

    const sha256 = (bytes: Uint8Array) =>
      digest.digest(Digest.sha256, bytes).pipe(Effect.map(Hex.encode));
    // The program is hashed again only when the file changed since it last matched.
    const verified = yield* Ref.make<string | undefined>(undefined);
    /** The stamp names the pinned archive and the program it held; the program must still be it. */
    const installed = Effect.fn("KinToolchain.installed")(
      function* (archive: string) {
        const [stamped = "", program = ""] = (yield* fs.readFileString(`${directory!}/.sha256`))
          .trim()
          .split("\n");
        if (stamped !== archive || program === "") return false;
        const info = yield* fs.stat(binary);
        const seen = [
          program,
          info.dev,
          Option.getOrUndefined(info.ino),
          info.size,
          Option.getOrUndefined(info.mtime)?.getTime(),
        ].join(":");
        if ((yield* Ref.get(verified)) === seen) return true;
        const same = (yield* sha256(yield* fs.readFile(binary))) === program;
        yield* Ref.set(verified, same ? seen : undefined);
        return same;
      },
      Effect.orElseSucceed(() => false),
    );

    const typst = Effect.fn("KinToolchain.typst")(function* () {
      const platform = yield* HostProcess.Platform;
      const release = TYPST_RELEASES[`${platform}-${yield* HostProcess.Architecture}`];
      if (release === undefined)
        return yield* unavailable(
          `Avalon Flow has no Typst build for ${platform} on this processor, so it can't make PDFs here.`,
        );
      if (yield* installed(release.sha256)) return binary;
      yield* Effect.logInfo("Kin is fetching Typst for documents", { version: TYPST_VERSION });
      const url = `https://github.com/typst/typst/releases/download/v${TYPST_VERSION}/typst-${release.target}.tar.xz`;
      const response = yield* http.get(url);
      // Counted as it arrives: a length header is the sender's word, not a limit.
      const chunks: Array<Uint8Array> = [];
      let received = 0;
      const tooLarge = unavailable("Typst's download was larger than expected.");
      yield* response.stream.pipe(
        Stream.runForEach((chunk) => {
          received += chunk.length;
          if (received > MAX_DOWNLOAD_BYTES) return Effect.fail(tooLarge);
          chunks.push(chunk);
          return Effect.void;
        }),
      );
      const bytes = new Uint8Array(received);
      let at = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.length;
      }
      const sum = yield* sha256(bytes);
      if (sum !== release.sha256)
        return yield* unavailable(
          "Typst's download didn't match its pinned checksum, so Avalon Flow didn't use it.",
        );
      yield* fs.makeDirectory(toolsRoot(baseDir), { recursive: true });
      const scratch = yield* fs.makeTempDirectory({
        directory: toolsRoot(baseDir),
        prefix: ".typst-",
      });
      yield* Effect.gen(function* () {
        const archive = path.join(scratch, "typst.tar.xz");
        yield* fs.writeFile(archive, bytes);
        const root = `typst-${release.target}`;
        const list = (flags: string) =>
          runner
            .run({ command: "tar", args: [flags, archive], timeout: "2 minutes" })
            .pipe(
              Effect.map((out) => (out.code === 0 ? out.stdout.split("\n").filter(Boolean) : [])),
            );
        const problem = tarProblem(yield* list("-tJf"), yield* list("-tvJf"), root);
        if (problem !== undefined)
          return yield* unavailable(
            `Typst's archive holds ${problem}, so Avalon Flow didn't use it.`,
          );
        const unpacked = yield* runner.run({
          command: "tar",
          args: ["-xJf", archive, "-C", scratch, "--no-same-owner", "--no-same-permissions"],
          timeout: "2 minutes",
        });
        if (unpacked.code !== 0)
          return yield* unavailable(
            `Avalon Flow couldn't unpack Typst: ${unpacked.stderr.trim().slice(0, 200) || "tar failed"}. The host needs tar with xz.`,
          );
        // What tar made, looked at before anything in it runs: no links, and within the cap.
        let size = 0;
        for (const entry of yield* fs.readDirectory(path.join(scratch, root), {
          recursive: true,
        })) {
          const at = path.join(scratch, root, entry);
          if (
            yield* fs.readLink(at).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            )
          )
            return yield* unavailable(
              "Typst's archive unpacked a link, so Avalon Flow didn't use it.",
            );
          size += Number((yield* fs.stat(at)).size);
          if (size > MAX_UNPACKED_BYTES)
            return yield* unavailable(
              "Typst unpacked larger than expected, so Avalon Flow didn't use it.",
            );
        }
        const unpackedBinary = path.join(scratch, `typst-${release.target}`, "typst");
        const info = yield* fs.stat(unpackedBinary);
        if (info.type !== "File") return yield* unavailable("Typst's archive held no program.");
        yield* fs.chmod(unpackedBinary, 0o755);
        const version = yield* runner.run({
          command: unpackedBinary,
          args: ["--version"],
          timeout: "30 seconds",
        });
        if (!version.stdout.includes(TYPST_VERSION))
          return yield* unavailable("The Typst Avalon Flow fetched doesn't run on this host.");
        yield* fs.remove(directory!, { recursive: true, force: true });
        yield* fs.rename(path.dirname(unpackedBinary), directory!);
        yield* fs.writeFileString(
          `${directory!}/.sha256`,
          `${release.sha256}\n${yield* sha256(yield* fs.readFile(binary))}\n`,
        );
      }).pipe(
        Effect.ensuring(fs.remove(scratch, { recursive: true, force: true }).pipe(Effect.ignore)),
      );
      return binary;
    });

    const installTypst = typst().pipe(lock.withPermits(1));
    const ensure: KinToolchain["Service"]["ensure"] = Effect.fn("KinToolchain.ensure")(
      () => installTypst,
      Effect.catchIf(
        (cause) => !isChatError(cause),
        (cause) =>
          Effect.logWarning("Kin couldn't fetch a document tool", { cause }).pipe(
            Effect.andThen(
              Effect.fail(
                unavailable(
                  "Avalon Flow couldn't fetch Typst, which it renders documents with. Try again in a minute.",
                ),
              ),
            ),
          ),
      ),
    );
    const fontsDir = fontsDirectory(baseDir);
    const failedAt = yield* Ref.make<number | undefined>(undefined);
    /** Each pinned font, fetched once and checked; a font that won't fetch leaves Typst's own. */
    const fetchFonts = Effect.fn("KinToolchain.fetchFonts")(
      function* () {
        for (const font of FONT_FILES) {
          const target = path.join(fontsDir, path.basename(font.path));
          const have = yield* fs.readFile(target).pipe(
            Effect.flatMap(sha256),
            Effect.orElseSucceed(() => ""),
          );
          if (have === font.sha256) continue;
          const response = yield* http.get(
            `https://raw.githubusercontent.com/google/fonts/${FONTS_COMMIT}/${font.path}`,
          );
          const chunks: Array<Uint8Array> = [];
          let received = 0;
          yield* response.stream.pipe(
            Stream.runForEach((chunk) => {
              received += chunk.length;
              if (received > MAX_FONT_BYTES) return Effect.fail(unavailable("font too large"));
              chunks.push(chunk);
              return Effect.void;
            }),
          );
          const bytes = new Uint8Array(received);
          let at = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, at);
            at += chunk.length;
          }
          if ((yield* sha256(bytes)) !== font.sha256)
            return yield* unavailable(`${font.path} didn't match its pinned checksum`);
          yield* fs.makeDirectory(fontsDir, { recursive: true });
          const scratch = `${target}.tmp`;
          yield* fs.writeFile(scratch, bytes);
          yield* fs.rename(scratch, target);
        }
        return fontsDir;
      },
      Effect.timeout(FONT_FETCH_TIMEOUT),
      lock.withPermits(1),
    );
    const fonts: KinToolchain["Service"]["fonts"] = Effect.fn("KinToolchain.fonts")(function* () {
      const last = yield* Ref.get(failedAt);
      if (last !== undefined && (yield* Clock.currentTimeMillis) - last < FONT_RETRY_PAUSE_MS)
        return undefined;
      return yield* fetchFonts().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Kin couldn't fetch its fonts; recipes get Typst's own", {
            cause,
          }).pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.flatMap((now) => Ref.set(failedAt, now)),
            Effect.as(undefined),
          ),
        ),
      );
    });
    const present: KinToolchain["Service"]["present"] = Effect.fn("KinToolchain.present")(
      function* () {
        const release =
          TYPST_RELEASES[`${yield* HostProcess.Platform}-${yield* HostProcess.Architecture}`];
        return release !== undefined && (yield* installed(release.sha256)) ? binary : undefined;
      },
      lock.withPermits(1),
    );
    if ((yield* ServerActivation) !== undefined) {
      yield* installTypst.pipe(
        Effect.andThen(fetchFonts()),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning(
              "Kin couldn't warm the document toolchain. The next use tries again.",
              {
                cause,
              },
            ),
        ),
        forkParked,
      );
    }
    return KinToolchain.of({ ensure, present, fonts });
  }),
);
