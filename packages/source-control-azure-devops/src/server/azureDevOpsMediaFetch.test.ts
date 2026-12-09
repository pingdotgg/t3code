import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import {
  attachmentAllowed,
  make,
  MAX_MEDIA_BYTES,
  sniffMediaType,
} from "./azureDevOpsMediaFetch.ts";

const GUID = "00000000-0000-4000-8000-000000000a02";
const URL_IN_ACME = `https://dev.azure.com/acme/_apis/wit/attachments/${GUID}?fileName=shot.png`;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

/** A fetch whose `az` writes `bytes` to the out-file it is handed and records its arguments. */
function fetcher(bytes: () => Uint8Array, calls: string[][]) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* make.pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeFileSystem.layer,
          Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
            execute: ({ args }) => {
              calls.push([...args]);
              const file = args[args.indexOf("--out-file") + 1]!;
              return fs
                .writeFile(file, bytes())
                .pipe(Effect.orDie, Effect.as(TestSourceControlHost.processOutput("")));
            },
          }),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeFileSystem.layer));
}

const request = (url: string, repository?: string) => ({
  url,
  headers: {},
  ...(repository === undefined ? {} : { repository }),
});

describe("azureDevOpsMediaFetch", () => {
  it("allows only the checkout's own dev.azure.com organization", () => {
    const acme = { organizationUrl: "https://dev.azure.com/acme", organization: "acme" };
    expect(attachmentAllowed(acme, "ACME/web")).toBe(true);
    expect(attachmentAllowed(acme, "other/web")).toBe(false);
    expect(attachmentAllowed(acme, undefined)).toBe(false);
    expect(
      attachmentAllowed(
        { organizationUrl: "https://acme.visualstudio.com", organization: "acme" },
        "acme/web",
      ),
    ).toBe(false);
  });

  it("tells images and videos by their bytes, nothing else", () => {
    expect(sniffMediaType(PNG)).toBe("image/png");
    expect(sniffMediaType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffMediaType(new TextEncoder().encode("GIF89a..."))).toBe("image/gif");
    expect(sniffMediaType(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffMediaType(new TextEncoder().encode("\0\0\0\x18ftypmp42"))).toBe("video/mp4");
    expect(sniffMediaType(new TextEncoder().encode(' <svg xmlns="x"/>'))).toBe("image/svg+xml");
    expect(sniffMediaType(new TextEncoder().encode("<html><body>sign in</body></html>"))).toBe(
      null,
    );
    expect(sniffMediaType(new TextEncoder().encode("%PDF-1.7"))).toBeNull();
  });

  it.effect("reads an attachment by GUID through az, once, as an image", () =>
    Effect.gen(function* () {
      const calls: string[][] = [];
      const fetchMedia = yield* fetcher(() => PNG, calls);
      const response = yield* Effect.scoped(fetchMedia(request(URL_IN_ACME, "acme/web")));
      expect(response?.status).toBe(200);
      expect(response?.headers["content-type"]).toBe("image/png");
      const body = yield* Effect.scoped(
        Effect.flatMap(fetchMedia(request(URL_IN_ACME, "acme/web")), (again) => again!.arrayBuffer),
      );
      expect(new Uint8Array(body)).toEqual(PNG);
      // The second read came from memory.
      expect(calls).toHaveLength(1);
      const args = calls[0]!;
      expect(args.slice(0, 2)).toEqual(["devops", "invoke"]);
      expect(args[args.indexOf("--organization") + 1]).toBe("https://dev.azure.com/acme");
      expect(args[args.indexOf("--route-parameters") + 1]).toBe(`id=${GUID}`);
      expect(args[args.indexOf("--resource") + 1]).toBe("attachments");
      // A read: no method other than GET, no body, and no URL from the content.
      expect(args).not.toContain("--http-method");
      expect(args).not.toContain("--in-file");
      expect(args.join(" ")).not.toContain("fileName");
      expect(args).not.toContain("--debug");
    }),
  );

  it.effect("refuses another organization, bytes that are not media, and oversized files", () =>
    Effect.gen(function* () {
      const calls: string[][] = [];
      let bytes = new TextEncoder().encode("<html>sign in</html>");
      const fetchMedia = yield* fetcher(() => bytes, calls);
      expect(yield* Effect.scoped(fetchMedia(request(URL_IN_ACME, "other/web")))).toBeNull();
      expect(yield* Effect.scoped(fetchMedia(request(URL_IN_ACME)))).toBeNull();
      expect(
        yield* Effect.scoped(fetchMedia(request("https://example.com/x.png", "acme/web"))),
      ).toBeNull();
      expect(calls).toHaveLength(0);

      const html = yield* Effect.scoped(fetchMedia(request(URL_IN_ACME, "acme/web")));
      expect(html?.status).toBe(415);
      bytes = new Uint8Array(MAX_MEDIA_BYTES + 1);
      bytes.set(PNG);
      const huge = yield* Effect.scoped(
        fetchMedia(request(URL_IN_ACME.replace(GUID, GUID.replace("8", "9")), "acme/web")),
      );
      expect(huge?.status).toBe(413);
    }),
  );
});
