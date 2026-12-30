// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- plays the identity provider outside the server.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

const DSIG = "http://www.w3.org/2000/09/xmldsig#";
const EXC_C14N = "http://www.w3.org/2001/10/xml-exc-c14n#";

const der = (tag: number, ...parts: ReadonlyArray<Uint8Array>) => {
  const body = Buffer.concat(parts);
  const size = body.length < 128 ? [body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const utcTime = (at: Date) =>
  der(0x17, Buffer.from(`${at.toISOString().slice(2, 19).replace(/[-:T]/g, "")}Z`));

/** `node:crypto` reads certificates but makes none. */
const selfSigned = (keys: NodeCrypto.KeyPairKeyObjectResult, notAfter: Date) => {
  // 1.2.840.113549.1.1.11 and 1.2.840.10045.4.3.2
  const algorithm =
    keys.publicKey.asymmetricKeyType === "rsa"
      ? der(0x30, Buffer.from("06092a864886f70d01010b0500", "hex"))
      : der(0x30, Buffer.from("06082a8648ce3d040302", "hex"));
  const name = der(
    0x30,
    der(0x31, der(0x30, Buffer.from("0603550403", "hex"), der(0x0c, Buffer.from("idp.test")))),
  );
  const body = der(
    0x30,
    der(0xa0, Buffer.from("020102", "hex")),
    Buffer.from("020101", "hex"),
    algorithm,
    name,
    der(0x30, utcTime(new Date("2020-01-01")), utcTime(notAfter)),
    name,
    keys.publicKey.export({ format: "der", type: "spki" }),
  );
  const signature = NodeCrypto.sign("sha256", body, keys.privateKey);
  const certificate = der(0x30, body, algorithm, der(0x03, Buffer.from([0]), signature));
  return `-----BEGIN CERTIFICATE-----\n${certificate
    .toString("base64")
    .replace(/.{64}/g, "$&\n")}\n-----END CERTIFICATE-----\n`;
};

export const makeSamlKeys = (type: "rsa" | "ec" = "rsa", notAfter = new Date("2049-01-01")) => {
  const keys =
    type === "rsa"
      ? NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2_048 })
      : NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { privateKey: keys.privateKey, certificatePem: selfSigned(keys, notAfter) };
};
type Keys = ReturnType<typeof makeSamlKeys>;

/** The parts of a response, so that a test can replace any of them before it is signed. */
export interface SamlResponseInput {
  readonly requestId: string;
  readonly acsUrl: string;
  readonly spEntityId: string;
  readonly idpEntityId: string;
  readonly nameId: string;
  readonly attributes?: Readonly<Record<string, string | ReadonlyArray<string>>>;
  readonly assertionId?: string;
  readonly assertionRequestId?: string;
  readonly issuer?: string;
  readonly destination?: string;
  readonly recipient?: string;
  readonly audience?: string;
  readonly status?: string;
  readonly nameIdFormat?: string;
  readonly now?: number;
  /** In seconds from `now`. */
  readonly notBefore?: number;
  readonly notOnOrAfter?: number;
}

const inSeconds = ({ now = Date.now() }: SamlResponseInput, seconds: number) =>
  new Date(now + seconds * 1_000).toISOString();
const escape = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Already in canonical form, so what is signed here owes nothing to the code under test. */
export const makeAssertion = (input: SamlResponseInput) => {
  const { notBefore = -60, notOnOrAfter = 300 } = input;
  const id = input.assertionId ?? `_a${NodeCrypto.randomUUID()}`;
  const attributes = Object.entries(input.attributes ?? {}).map(
    ([name, values]) =>
      `<saml:Attribute Name="${name}">${[values]
        .flat()
        .map((value) => `<saml:AttributeValue>${escape(value)}</saml:AttributeValue>`)
        .join("")}</saml:Attribute>`,
  );
  return {
    id,
    xml:
      `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" IssueInstant="${inSeconds(input, 0)}" Version="2.0">` +
      `<saml:Issuer>${input.issuer ?? input.idpEntityId}</saml:Issuer>` +
      `<!--signature-->` +
      `<saml:Subject><saml:NameID Format="${input.nameIdFormat ?? "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent"}">${escape(input.nameId)}</saml:NameID>` +
      `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
      `<saml:SubjectConfirmationData InResponseTo="${input.assertionRequestId ?? input.requestId}" NotOnOrAfter="${inSeconds(input, notOnOrAfter)}" Recipient="${input.recipient ?? input.acsUrl}"></saml:SubjectConfirmationData>` +
      `</saml:SubjectConfirmation></saml:Subject>` +
      `<saml:Conditions NotBefore="${inSeconds(input, notBefore)}" NotOnOrAfter="${inSeconds(input, notOnOrAfter)}">` +
      `<saml:AudienceRestriction><saml:Audience>${input.audience ?? input.spEntityId}</saml:Audience></saml:AudienceRestriction>` +
      `</saml:Conditions>` +
      `<saml:AttributeStatement>${attributes.join("")}</saml:AttributeStatement>` +
      `</saml:Assertion>`,
  };
};

/** Where a signature may go. The server accepts no comments. */
export const withoutMarkers = (xml: string) => xml.replaceAll(/<!--[^>]*-->/g, "");

const RESPONSE_ID = "_response-1";
export const wrapResponse = (input: SamlResponseInput, content: string) =>
  `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" Destination="${input.destination ?? input.acsUrl}" ID="${RESPONSE_ID}" InResponseTo="${input.requestId}" IssueInstant="${inSeconds(input, 0)}" Version="2.0">` +
  `<!--response-signature-->` +
  `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:${input.status ?? "Success"}"></samlp:StatusCode></samlp:Status>` +
  `${content}</samlp:Response>`;

/** Replaces `marker` in canonical `xml` with the signature of the element with this id. */
export const signXml = (
  { privateKey }: Pick<Keys, "privateKey">,
  { xml, id, marker }: { readonly xml: string; readonly id: string; readonly marker: string },
  { hash = "sha256" }: { readonly hash?: "sha1" | "sha256" | "sha512" } = {},
) => {
  const isRsa = privateKey.asymmetricKeyType === "rsa";
  const more = "http://www.w3.org/2001/04/xmldsig-more#";
  const method = hash === "sha1" ? `${DSIG}rsa-sha1` : `${more}${isRsa ? "rsa" : "ecdsa"}-${hash}`;
  const digestMethod = hash === "sha1" ? `${DSIG}sha1` : `http://www.w3.org/2001/04/xmlenc#${hash}`;
  const digest = NodeCrypto.createHash(hash).update(withoutMarkers(xml)).digest("base64");
  const signedInfo = (namespace: string) =>
    `<ds:SignedInfo${namespace}><ds:CanonicalizationMethod Algorithm="${EXC_C14N}"></ds:CanonicalizationMethod>` +
    `<ds:SignatureMethod Algorithm="${method}"></ds:SignatureMethod>` +
    `<ds:Reference URI="#${id}"><ds:Transforms>` +
    `<ds:Transform Algorithm="${DSIG}enveloped-signature"></ds:Transform>` +
    `<ds:Transform Algorithm="${EXC_C14N}"></ds:Transform></ds:Transforms>` +
    `<ds:DigestMethod Algorithm="${digestMethod}"></ds:DigestMethod>` +
    `<ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
  const signature = NodeCrypto.sign(hash, Buffer.from(signedInfo(` xmlns:ds="${DSIG}"`)), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return xml.replace(
    marker,
    `<ds:Signature xmlns:ds="${DSIG}">${signedInfo("")}<ds:SignatureValue>${signature.toString("base64")}</ds:SignatureValue></ds:Signature>`,
  );
};

export const toSamlResponse = (xml: string) => Buffer.from(xml).toString("base64");

/** A whole response, signed as most identity providers do: the assertion only. */
export const signedResponse = (
  keys: Keys,
  input: SamlResponseInput,
  options?: Parameters<typeof signXml>[2],
) => {
  const assertion = makeAssertion(input);
  const signed = signXml(keys, { ...assertion, marker: "<!--signature-->" }, options);
  return withoutMarkers(wrapResponse(input, signed));
};

/** The same with the signature around everything. */
export const signedWholeResponse = (keys: Keys, input: SamlResponseInput) => {
  const xml = wrapResponse(input, makeAssertion(input).xml);
  return withoutMarkers(
    signXml(keys, { xml, id: RESPONSE_ID, marker: "<!--response-signature-->" }),
  );
};

/** What `login` asked for, as an identity provider reads it. */
export const readLoginUrl = (location: string) => {
  const url = new URL(location);
  const xml = NodeZlib.inflateRawSync(
    Buffer.from(url.searchParams.get("SAMLRequest")!, "base64"),
  ).toString();
  const attribute = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(xml)?.[1] ?? "";
  return {
    url,
    xml,
    requestId: attribute("ID"),
    acsUrl: attribute("AssertionConsumerServiceURL"),
    spEntityId: /<saml:Issuer>([^<]*)</.exec(xml)?.[1] ?? "",
    relayState: url.searchParams.get("RelayState"),
  };
};
