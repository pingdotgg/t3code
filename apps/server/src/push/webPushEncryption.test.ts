import { describe, expect, it } from "@effect/vitest";

import { encryptWebPush } from "./webPushEncryption.ts";

const decode = (value: string) => Buffer.from(value.replace(/\s/g, ""), "base64url");

describe("encryptWebPush", () => {
  it("reproduces the RFC 8291 Appendix A message", () => {
    const body = encryptWebPush({
      payload: decode("V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24"),
      p256dh:
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
      senderPrivateKey: decode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
      salt: decode("DGv6ra1nlYgDCS1FRnbzlw"),
    });
    // The RFC lists the 86-octet header and the ciphertext separately.
    const header = decode(`DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z 9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
      mlMoZIIgDll6e3vCYLocInmYWAmS6Tlz AC8wEqKK6PBru3jl7A8`);
    const ciphertext = decode(`8pfeW0KbunFT06SuDKoJH9Ql87S1QUrd irN6GcG7sFz1y1sqLgVi1VhjVkHsUoEs
      bI_0LpXMuGvnzQ`);
    expect(Buffer.from(body).toString("hex")).toBe(
      Buffer.concat([header, ciphertext]).toString("hex"),
    );
  });
});
