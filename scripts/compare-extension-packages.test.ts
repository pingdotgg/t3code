import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import JSZip from "jszip";

import { compareExtensionPackages } from "./compare-extension-packages.ts";

const pack = (
  options: {
    readonly version?: string;
    readonly comment?: string;
    readonly consent?: string;
    readonly run?: string;
    readonly permissions?: ReadonlyArray<string>;
  } = {},
) =>
  Effect.promise(() => {
    const { version = "1.0.0", permissions = ["tabs"] } = options;
    const zip = new JSZip();
    zip.file("manifest.json", JSON.stringify({ version, version_name: version, permissions }));
    zip.file(
      "popup.js",
      `// ../../node_modules/effect@${options.comment ?? "1"}/index.js\nvar own = "${version}";\n` +
        (options.consent === undefined
          ? ""
          : `// src/popup/consentText.ts\nvar text = "${options.consent}";\n`) +
        `// src/popup/Popup.ts\n${options.run ?? "run(own, text);"}\n`,
    );
    return zip.generateAsync({ type: "uint8array" });
  });

// This decides what reaches every store user without a person looking.
it.effect("submits changed code, and asks a person about permissions and the consent text", () =>
  Effect.gen(function* () {
    const live = yield* pack({ consent: "Agree?" });
    const verdict = (next: Parameters<typeof pack>[0]) =>
      Effect.flatMap(pack(next), (bytes) =>
        Effect.map(compareExtensionPackages(live, bytes), (result) => result.verdict),
      );
    assert.strictEqual(
      yield* verdict({ version: "1.1.0", comment: "2", consent: "Agree?" }),
      "same",
    );
    assert.strictEqual(yield* verdict({ consent: "Agree?", run: "other(own, text);" }), "submit");
    assert.strictEqual(
      yield* verdict({ consent: "Agree?", permissions: ["tabs", "cookies"] }),
      "ask",
    );
    assert.strictEqual(yield* verdict({ consent: "Agree to more?" }), "ask");
    assert.strictEqual(yield* verdict({}), "ask");
  }),
);
