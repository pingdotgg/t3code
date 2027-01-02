import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { assert, it } from "@effect/vitest";

import * as ComposerApi from "./ComposerApi.ts";

const memoryEnvironmentId = EnvironmentId.make("local");

it("files up to 2 GiB attach on this machine, over a direct LAN and over Tailscale, the usual cap elsewhere, as apps/web", () => {
  const at = (httpBaseUrl: string) => ({
    target: new PrimaryConnectionTarget({
      environmentId: memoryEnvironmentId,
      label: "Local",
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
    }),
    httpBaseUrl,
  });
  const offer = { maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES };
  const limit = ComposerApi.fileAttachmentMaxBytes;
  assert.strictEqual(
    limit(offer, at("http://127.0.0.1:3773/")),
    PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  );
  assert.strictEqual(
    limit(offer, at("http://100.101.102.103:3773/")),
    PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  );
  assert.strictEqual(
    limit(offer, at("http://192.168.1.10:3773/")),
    PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  );
  assert.strictEqual(
    limit(offer, at("https://desk.example.com/")),
    PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  );
  assert.strictEqual(limit(offer, null), PROVIDER_SEND_TURN_MAX_FILE_BYTES);
  assert.isNull(limit(undefined, at("http://127.0.0.1:3773/")));
});
