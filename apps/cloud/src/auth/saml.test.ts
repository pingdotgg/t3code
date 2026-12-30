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

  it.each([
    [
      "one element declares thousands of namespaces, and thousands inherit them",
      `<a ${Array.from({ length: 8_000 }, (_, at) => `xmlns:n${at}="u"`).join(" ")}>${"<b/>".repeat(5_000)}</a>`,
      /too many namespaces/,
    ],
    [
      "nested elements declare more and more of them",
      `${Array.from({ length: 8 }, (_, depth) => `<a ${Array.from({ length: 10 }, (_, at) => `xmlns:n${depth}x${at}="u"`).join(" ")}>`).join("")}${"</a>".repeat(8)}`,
      /too many namespaces/,
    ],
    [
      "elements side by side declare them over and over",
      `<a>${'<b xmlns:n="u"/>'.repeat(3_000)}</a>`,
      /too many namespaces/,
    ],
    [
      "a long namespace would be written out for each element",
      `<a xmlns:n="${"u".repeat(100_000)}">${"<n:b/>".repeat(9_000)}</a>`,
      /too long/,
    ],
    [
      "the signature lists thousands of prefixes",
      good.replace(
        '<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#">',
        `$&<ec:InclusiveNamespaces xmlns:ec="http://www.w3.org/2001/10/xml-exc-c14n#" PrefixList="${Array.from({ length: 70_000 }, (_, at) => at.toString(36)).join(" ")}"/>`,
      ),
      /too many namespace prefixes/,
    ],
    [
      "the signature lists a few dozen prefixes",
      good.replace(
        '<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#">',
        `$&<ec:InclusiveNamespaces xmlns:ec="http://www.w3.org/2001/10/xml-exc-c14n#" PrefixList="${Array.from({ length: 33 }, (_, at) => `p${at}`).join(" ")}"/>`,
      ),
      /too many namespace prefixes/,
    ],
  ])("%s, at once", (_when, xml, message) => {
    const times = [1, 2, 3].map(() => {
      // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the bound is the feature: the first of these took 450 ms and 400 MB, and now takes 2 ms.
      const from = performance.now();
      expect(() => read(xml)).toThrow(message);
      // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- see above.
      return performance.now() - from;
    });
    // Far above what it takes, for a busy CI runner. The message above is what shows that a cap holds.
    expect(Math.min(...times)).toBeLessThan(500);
  });

  it("the clocks are more than two minutes apart, and not before", () => {
    expect(read(at({ notOnOrAfter: -100 })).nameId).toBe("sub-ada");
    expect(read(at({ notBefore: 100 })).nameId).toBe("sub-ada");
  });
});

it("takes the namespaces that providers declare on every value", () => {
  const groups = Array.from({ length: 200 }, (_, at) => `group-${at}`);
  const { id, xml } = makeAssertion({ ...input, attributes: { ...input.attributes, groups } });
  // Used on the element, or canonicalization would leave them out.
  const declared = xml.replaceAll(
    "<saml:AttributeValue>",
    '<saml:AttributeValue xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">',
  );
  const canonical = declared.replaceAll(/ xmlns:xs="[^"]*"/g, "");
  const signed = signXml(keys, { id, xml: canonical, marker: "<!--signature-->" });
  const response = withoutMarkers(wrapResponse(input, signed)).replaceAll(
    " xmlns:xsi=",
    ' xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi=',
  );
  expect(read(response).groups).toEqual(groups);
});

it("takes certificates with or without their PEM frame, and no weak ones", () => {
  const bare = keys.certificatePem.replace(/-----[^-]*-----/g, "").replaceAll("\n", " ");
  expect(readCertificate(bare).toString()).toBe(readCertificate(keys.certificatePem).toString());
  for (const pem of ["", "nonsense!", "AAAA", keys.certificatePem.slice(0, 300)]) {
    expect(() => readCertificate(pem)).toThrow(/certificate/);
  }
});
