import { describe, expect, it } from "vite-plus/test";

import {
  makeAssertion,
  makeSamlKeys,
  type SamlResponseInput,
  signedResponse,
  signedWholeResponse,
  signXml,
  toSamlResponse,
  withoutMarkers,
  wrapResponse,
} from "../testkit/samlProvider.ts";
import { readCertificate, readSamlResponse } from "./saml.ts";

const NOW = 1_800_000_000_000;
const keys = makeSamlKeys();
const input: SamlResponseInput = {
  now: NOW,
  requestId: "_cabri_1",
  acsUrl: "https://cloud.test/v1/auth/saml/acme/acs",
  spEntityId: "https://cloud.test/v1/auth/saml/acme/metadata",
  idpEntityId: "https://idp.test/entity",
  nameId: "sub-ada",
  attributes: { email: "Ada@Example.com", displayName: "Ada <&> L", groups: ["eng", "ops", "eng"] },
};
const read = (xml: string, certificatePem = keys.certificatePem) =>
  readSamlResponse({
    samlResponse: toSamlResponse(xml),
    certificatePem,
    idpEntityId: input.idpEntityId,
    spEntityId: input.spEntityId,
    acsUrl: input.acsUrl,
    groupAttribute: "groups",
    now: NOW,
  });
const evil = { ...input, nameId: "sub-root", attributes: { email: "root@example.com" } };

it("reads whom a signed assertion or a signed response names", () => {
  const ec = makeSamlKeys("ec");
  for (const [xml, certificate] of [
    [signedResponse(keys, input)],
    [signedResponse(keys, input, { hash: "sha512" })],
    [signedWholeResponse(keys, input)],
    [signedResponse(ec, input), ec.certificatePem],
  ] as const) {
    expect(read(xml, certificate)).toMatchObject({
      requestId: "_cabri_1",
      nameId: "sub-ada",
      email: "ada@example.com",
      name: "Ada <&> L",
      groups: ["eng", "ops"],
    });
  }
});

describe("a response is refused when", () => {
  const good = signedResponse(keys, input);
  const assertionOf = (xml: string) => /<saml:Assertion.*<\/saml:Assertion>/s.exec(xml)![0];
  const forged = withoutMarkers(makeAssertion(evil).xml);
  const at = (part: Partial<SamlResponseInput>) => signedResponse(keys, { ...input, ...part });
  const signature = /<ds:Signature .*<\/ds:Signature>/s.exec(good)![0];
  const assertionId = /<saml:Assertion [^>]*ID="([^"]*)"/.exec(good)![1]!;

  it.each([
    [
      "nothing is signed",
      withoutMarkers(wrapResponse(input, makeAssertion(input).xml)),
      /not signed/,
    ],
    ["the assertion was changed", good.replace("sub-ada", "sub-eve"), /changed after/],
    ["an attribute was changed", good.replace("Ada@Example", "Root@Example"), /changed after/],
    [
      "the digest was changed along",
      good.replace(/<ds:DigestValue>[^<]*/, "<ds:DigestValue>AAAA"),
      /changed after/,
    ],
    ["another key signed it", signedResponse(makeSamlKeys(), input), /certificate/],
    ["SHA-1 signed it", signedResponse(keys, input, { hash: "sha1" }), /algorithm is not allowed/],
    [
      "HMAC signed it, whose secret would be the certificate",
      good.replace(/xmldsig-more#rsa-sha256/, "xmldsig-more#hmac-sha256"),
      /algorithm is not allowed/,
    ],
    // Signature wrapping: the signed assertion is genuine, and another one is there to be read.
    [
      "another assertion is before the signed one",
      good.replace("<saml:Assertion", `${forged}<saml:Assertion`),
      /exactly one assertion/,
    ],
    [
      "another assertion is after it",
      good.replace("</samlp:Response>", `${forged}</samlp:Response>`),
      /exactly one assertion/,
    ],
    [
      "the signed assertion hides in an extension",
      withoutMarkers(
        wrapResponse(input, `<samlp:Extensions>${assertionOf(good)}</samlp:Extensions>${forged}`),
      ),
      /exactly one assertion/,
    ],
    [
      "the signed assertion hides in the forged one's signature",
      withoutMarkers(
        wrapResponse(
          input,
          makeAssertion(evil).xml.replace(
            "<!--signature-->",
            signature.replace(
              "</ds:Signature>",
              `<ds:Object>${assertionOf(good)}</ds:Object></ds:Signature>`,
            ),
          ),
        ),
      ),
      /exactly one assertion/,
    ],
    [
      "a forged assertion took the signature along",
      withoutMarkers(
        wrapResponse(input, makeAssertion(evil).xml.replace("<!--signature-->", signature)),
      ),
      /another element/,
    ],
    [
      "a forged assertion took the id along too",
      withoutMarkers(
        wrapResponse(
          input,
          makeAssertion({ ...evil, assertionId }).xml.replace("<!--signature-->", signature),
        ),
      ),
      /changed after/,
    ],
    [
      "the signature is elsewhere",
      good.replace(signature, "").replace("</samlp:Response>", `${signature}</samlp:Response>`),
      /another element/,
    ],
    [
      "the assertion is of another namespace",
      good.replace(
        "</samlp:Response>",
        `<x:Assertion xmlns:x="urn:x"></x:Assertion></samlp:Response>`,
      ),
      /exactly one assertion/,
    ],
    [
      "it has two signatures",
      signXml(keys, {
        xml: wrapResponse(
          input,
          signedResponse(keys, input).match(/<saml:Assertion.*<\/saml:Assertion>/s)![0],
        ),
        id: "_response-1",
        marker: "<!--response-signature-->",
      }),
      /more than one signature/,
    ],
    [
      "an id is there twice",
      good.replace("<samlp:Status>", `<samlp:Status ID="${assertionId}">`),
      /id twice/,
    ],
    [
      "it has a document type",
      `<!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]>${good}`,
      /not allowed/,
    ],
    ["it uses an entity", good.replace("sub-ada", "&x;"), /entity/],
    // Some parsers read `sub-ada`, others only `sub-`.
    ["a comment splits a name", good.replace("sub-ada", "sub-<!---->ada"), /not allowed/],
    [
      "it is encrypted",
      withoutMarkers(wrapResponse(input, "<x:EncryptedAssertion xmlns:x='urn:x'/>")),
      /encrypted/,
    ],
    ["the provider refused", at({ status: "Requester" }), /did not sign you in/],
    ["it expired", at({ notOnOrAfter: -121 }), /expired/],
    ["it is not valid yet", at({ notBefore: 180 }), /not valid yet/],
    [
      "it is from another provider",
      at({ issuer: "https://evil.test" }),
      /another identity provider/,
    ],
    ["it is for another service", at({ audience: "https://other.test" }), /another service/],
    ["it is for another address", at({ destination: "https://other.test" }), /another address/],
    [
      "its assertion is for another address",
      at({ recipient: "https://other.test" }),
      /another address/,
    ],
    ["its assertion answers another request", at({ assertionRequestId: "_other" }), /started here/],
    ["it names no address", at({ attributes: {} }), /email address/],
    ["it is no response", "<a/>", /not a SAML response/],
  ])("%s", (_when, xml, message) => {
    expect(() => read(xml)).toThrow(message);
  });

  it("the clocks are more than two minutes apart, and not before", () => {
    expect(read(at({ notOnOrAfter: -100 })).nameId).toBe("sub-ada");
    expect(read(at({ notBefore: 100 })).nameId).toBe("sub-ada");
  });
});

it("takes certificates with or without their PEM frame, and no weak ones", () => {
  const bare = keys.certificatePem.replace(/-----[^-]*-----/g, "").replaceAll("\n", " ");
  expect(readCertificate(bare).toString()).toBe(readCertificate(keys.certificatePem).toString());
  for (const pem of ["", "nonsense!", "AAAA", keys.certificatePem.slice(0, 300)]) {
    expect(() => readCertificate(pem)).toThrow(/certificate/);
  }
});
