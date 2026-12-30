// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- runs in Better Auth endpoints, outside Effect.
/**
 * A SAML 2.0 service provider (https://docs.oasis-open.org/security/saml/v2.0/): it asks with an
 * unsigned `AuthnRequest` over HTTP-Redirect, and takes signed responses over HTTP-POST.
 *
 * Everything this returns is read from inside the one element whose signature was checked. What a
 * response says anywhere else can only make it be refused.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import * as Schema from "effect/Schema";

import {
  attributeOf,
  canonicalize,
  childElements,
  childrenNamed,
  escapeAttribute,
  parseXml,
  selfAndDescendants,
  textOf,
  type XmlElement,
  XmlError,
} from "./xml.ts";

const PROTOCOL = "urn:oasis:names:tc:SAML:2.0:protocol";
const ASSERTION = "urn:oasis:names:tc:SAML:2.0:assertion";
const DSIG = "http://www.w3.org/2000/09/xmldsig#";
const EXC_C14N = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ENVELOPED = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";
const POST_BINDING = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST";
const BEARER = "urn:oasis:names:tc:SAML:2.0:cm:bearer";
const SUCCESS = "urn:oasis:names:tc:SAML:2.0:status:Success";
const EMAIL_FORMAT = "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress";
const TRANSIENT_FORMAT = "urn:oasis:names:tc:SAML:2.0:nameid-format:transient";

/** How far the identity provider's clock may be off. */
const CLOCK_SKEW_MS = 2 * 60 * 1_000;
const MIN_RSA_BITS = 2_048;
const MAX_INCLUSIVE_PREFIXES = 32;
const MAX_PREFIX_LIST_LENGTH = 1_024;

const DIGESTS: Readonly<Record<string, string>> = {
  "http://www.w3.org/2001/04/xmlenc#sha256": "sha256",
  "http://www.w3.org/2001/04/xmlenc#sha512": "sha512",
};
/** SHA-1 is broken, and HMAC would take the public certificate for a secret. */
const SIGNATURES: Readonly<Record<string, { readonly hash: string; readonly key: "rsa" | "ec" }>> =
  {
    "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256": { hash: "sha256", key: "rsa" },
    "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512": { hash: "sha512", key: "rsa" },
    "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256": { hash: "sha256", key: "ec" },
  };

/** The message is for the person signing in and whoever set the provider up. */
export class SamlError extends Schema.TaggedError<SamlError>()("SamlError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
const refuse = (detail: string): never => {
  throw new SamlError({ detail });
};

const isSamlError = Schema.is(SamlError);
const isXmlError = Schema.is(XmlError);

/** Throws what is wrong with it, for whoever pastes one. */
export const readCertificate = (pem: string) => {
  // Identity providers often show the bare base64.
  const body = pem.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return refuse("The certificate is not in PEM format.");
  let certificate: NodeCrypto.X509Certificate;
  try {
    certificate = new NodeCrypto.X509Certificate(Buffer.from(body, "base64"));
  } catch {
    return refuse("The certificate could not be read.");
  }
  const { publicKey } = certificate;
  if (publicKey.asymmetricKeyType === "rsa") {
    if ((publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) {
      return refuse(`The certificate's RSA key is shorter than ${MIN_RSA_BITS} bits.`);
    }
  } else if (publicKey.asymmetricKeyType !== "ec") {
    return refuse("The certificate holds neither an RSA nor an elliptic curve key.");
  }
  return certificate;
};

export const createRequestId = () => `_cabri_${NodeCrypto.randomBytes(20).toString("hex")}`;
export const isRequestId = (text: string) => /^_cabri_[0-9a-f]{40}$/.test(text);

export const buildLoginUrl = (input: {
  readonly requestId: string;
  readonly ssoUrl: string;
  readonly spEntityId: string;
  readonly acsUrl: string;
  readonly issuedAt: Date;
}) => {
  const attribute = escapeAttribute;
  const request =
    `<samlp:AuthnRequest xmlns:samlp="${PROTOCOL}" xmlns:saml="${ASSERTION}" ID="${input.requestId}"` +
    ` Version="2.0" IssueInstant="${input.issuedAt.toISOString()}"` +
    ` Destination="${attribute(input.ssoUrl)}" ProtocolBinding="${POST_BINDING}"` +
    ` AssertionConsumerServiceURL="${attribute(input.acsUrl)}">` +
    `<saml:Issuer>${attribute(input.spEntityId)}</saml:Issuer>` +
    `<samlp:NameIDPolicy AllowCreate="true"/></samlp:AuthnRequest>`;
  const url = new URL(input.ssoUrl);
  url.searchParams.set("SAMLRequest", NodeZlib.deflateRawSync(request).toString("base64"));
  url.searchParams.set("RelayState", input.requestId);
  return url.toString();
};

export const buildMetadata = (input: { readonly spEntityId: string; readonly acsUrl: string }) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${escapeAttribute(input.spEntityId)}">
  <md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" protocolSupportEnumeration="${PROTOCOL}">
    <md:NameIDFormat>${EMAIL_FORMAT}</md:NameIDFormat>
    <md:AssertionConsumerService Binding="${POST_BINDING}" Location="${escapeAttribute(input.acsUrl)}" index="0" isDefault="true"/>
  </md:SPSSODescriptor>
</md:EntityDescriptor>
`;

const only = (elements: ReadonlyArray<XmlElement>, what: string) =>
  elements.length === 1
    ? elements[0]!
    : refuse(`The response needs exactly one ${what}, and has ${elements.length}.`);

const algorithmOf = (element: XmlElement) => attributeOf(element, "Algorithm") ?? "";

const decodeBase64 = (text: string | null, what: string) => {
  const compact = (text ?? "").replace(/\s/g, "");
  return compact !== "" && /^[A-Za-z0-9+/]+={0,2}$/.test(compact)
    ? Buffer.from(compact, "base64")
    : refuse(`The ${what} is not base64.`);
};

const inclusivePrefixesOf = (method: XmlElement) => {
  const children = childElements(method);
  if (children.length === 0) return [];
  const [list] = childrenNamed(method, EXC_C14N, "InclusiveNamespaces");
  if (children.length > 1 || !list) {
    return refuse("The signature uses a canonicalization that is not supported.");
  }
  const tooMany = "The signature lists too many namespace prefixes.";
  const listed = attributeOf(list, "PrefixList") ?? "";
  // Before splitting it, which would make an array of whatever a stranger sent.
  if (listed.length > MAX_PREFIX_LIST_LENGTH) return refuse(tooMany);
  const prefixes = new Set(listed.split(/\s+/));
  prefixes.delete("");
  return prefixes.size > MAX_INCLUSIVE_PREFIXES ? refuse(tooMany) : [...prefixes];
};

/**
 * Checks the only signature of the document, and returns the element it is for. It has to be a
 * direct child of that element, which has to be the response or its only assertion: with that,
 * there is nowhere left to wrap another assertion around the signed one.
 */
const verifySignature = (
  response: XmlElement,
  assertion: XmlElement,
  certificate: NodeCrypto.X509Certificate,
): XmlElement => {
  const all = selfAndDescendants(response);
  const ids = all.flatMap((element) =>
    element.attributes.flatMap(({ local, value }) => (/^id$/i.test(local) ? [value] : [])),
  );
  if (new Set(ids).size < ids.length) refuse("The response uses an id twice.");
  // By name alone: one in another namespace has no business here either.
  const found = all.filter(({ local }) => local === "Signature");
  if (found.length > 1) {
    refuse(
      "The response has more than one signature. Set the identity provider to sign either the response or the assertion, not both.",
    );
  }
  const signature = found[0] ?? refuse("The response is not signed.");
  const signed = signature.parent;
  if (signature.uri !== DSIG || !signed || (signed !== response && signed !== assertion)) {
    return refuse("The signature is not where it belongs.");
  }
  if (
    childElements(signature).some(
      ({ uri, local }) =>
        uri !== DSIG || !["SignedInfo", "SignatureValue", "KeyInfo"].includes(local),
    )
  ) {
    refuse("The signature holds something that is not supported.");
  }
  const signedInfo = only(childrenNamed(signature, DSIG, "SignedInfo"), "SignedInfo");
  const part = (parent: XmlElement, local: string) =>
    only(childrenNamed(parent, DSIG, local), local);

  const c14nMethod = part(signedInfo, "CanonicalizationMethod");
  if (algorithmOf(c14nMethod) !== EXC_C14N) {
    refuse("The signature uses a canonicalization that is not supported.");
  }
  const method = algorithmOf(part(signedInfo, "SignatureMethod"));
  const algorithm = Object.hasOwn(SIGNATURES, method) ? SIGNATURES[method] : undefined;
  const { publicKey } = certificate;
  if (!algorithm || publicKey.asymmetricKeyType !== algorithm.key) {
    return refuse(
      "The signature's algorithm is not allowed. Use RSA-SHA256, RSA-SHA512 or ECDSA-SHA256, as the certificate has it.",
    );
  }

  const reference = part(signedInfo, "Reference");
  const id = attributeOf(signed, "ID");
  if (!id || attributeOf(reference, "URI") !== `#${id}`) {
    refuse("The signature is for another element than the one it is in.");
  }
  const transforms = childElements(part(reference, "Transforms"));
  const [enveloped, exclusive] = transforms;
  if (
    transforms.length !== 2 ||
    transforms.some(({ uri, local }) => uri !== DSIG || local !== "Transform") ||
    algorithmOf(enveloped!) !== ENVELOPED ||
    childElements(enveloped!).length > 0 ||
    algorithmOf(exclusive!) !== EXC_C14N
  ) {
    refuse("The signature uses a transform that is not supported.");
  }
  const digestMethod = algorithmOf(part(reference, "DigestMethod"));
  const hash = Object.hasOwn(DIGESTS, digestMethod) ? DIGESTS[digestMethod] : undefined;
  if (!hash) return refuse("The signature's digest is not allowed. Use SHA-256 or SHA-512.");
  const digest = NodeCrypto.createHash(hash)
    .update(
      canonicalize(signed, {
        without: signature,
        inclusivePrefixes: inclusivePrefixesOf(exclusive!),
      }),
    )
    .digest();
  const expected = decodeBase64(textOf(part(reference, "DigestValue")), "digest");
  if (digest.length !== expected.length || !NodeCrypto.timingSafeEqual(digest, expected)) {
    refuse("The response was changed after it was signed.");
  }
  const isGenuine = NodeCrypto.verify(
    algorithm.hash,
    Buffer.from(canonicalize(signedInfo, { inclusivePrefixes: inclusivePrefixesOf(c14nMethod) })),
    // XML signatures write the two numbers of ECDSA one after the other.
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    decodeBase64(textOf(part(signature, "SignatureValue")), "signature"),
  );
  return isGenuine ? signed : refuse("The signature does not match the provider's certificate.");
};

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const instantOf = (element: XmlElement, name: string) => {
  const text = attributeOf(element, name);
  if (text === undefined) return undefined;
  const at = INSTANT.test(text) ? Date.parse(text) : Number.NaN;
  return Number.isNaN(at) ? refuse(`The response's ${name} is not a date.`) : at;
};

/** Returns when it ends, if it says so. */
const requireValid = (element: XmlElement, now: number) => {
  const notBefore = instantOf(element, "NotBefore");
  const notOnOrAfter = instantOf(element, "NotOnOrAfter");
  if (notBefore !== undefined && now < notBefore - CLOCK_SKEW_MS) {
    refuse("The response is not valid yet. Check the clocks of both servers.");
  }
  if (notOnOrAfter !== undefined && now >= notOnOrAfter + CLOCK_SKEW_MS) {
    refuse("The response has expired. Sign in again.");
  }
  return notOnOrAfter;
};

export interface SamlIdentity {
  readonly requestId: string;
  readonly assertionId: string;
  /** From then on the assertion is refused for its age. */
  readonly expiresAt: Date;
  readonly nameId: string;
  /** The provider makes up another name for the person at every sign-in. */
  readonly isTransient: boolean;
  readonly email: string;
  readonly name: string;
  readonly groups: ReadonlyArray<string>;
}

const EMAIL_ATTRIBUTES = [
  "email",
  "mail",
  "emailaddress",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  "urn:oid:0.9.2342.19200300.100.1.3",
];
const NAME_ATTRIBUTES = [
  "displayname",
  "name",
  "cn",
  "http://schemas.microsoft.com/identity/claims/displayname",
  "urn:oid:2.16.840.1.113730.3.1.241",
  "urn:oid:2.5.4.3",
];
const GIVEN_NAME_ATTRIBUTES = [
  "givenname",
  "firstname",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname",
  "urn:oid:2.5.4.42",
];
const SURNAME_ATTRIBUTES = [
  "surname",
  "lastname",
  "sn",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname",
  "urn:oid:2.5.4.4",
];
const MAX_GROUPS = 200;

/**
 * Whom the response vouches for. Throws a `SamlError` unless it is signed with this certificate, and
 * answers a request to this provider, for this server, right now. The caller still checks that the
 * request is one of its own and that neither it nor the assertion was used before.
 */
export const readSamlResponse = (input: {
  /** As the browser posts it. */
  readonly samlResponse: string;
  readonly certificatePem: string;
  readonly idpEntityId: string;
  readonly spEntityId: string;
  readonly acsUrl: string;
  readonly groupAttribute: string | null;
  readonly now: number;
}): SamlIdentity => {
  let response: XmlElement;
  try {
    response = parseXml(
      new TextDecoder("utf-8", { fatal: true }).decode(
        decodeBase64(input.samlResponse, "response"),
      ),
    );
  } catch (error) {
    if (isSamlError(error)) throw error;
    return refuse(isXmlError(error) ? error.detail : "The response is not UTF-8.");
  }
  if (response.uri !== PROTOCOL || response.local !== "Response") {
    refuse("This is not a SAML response.");
  }
  // Before anything else, or a refusal at the provider would only read as a missing signature.
  const status = childrenNamed(
    only(childrenNamed(response, PROTOCOL, "Status"), "Status"),
    PROTOCOL,
    "StatusCode",
  );
  if (status.length !== 1 || attributeOf(status[0]!, "Value") !== SUCCESS) {
    refuse("The identity provider did not sign you in.");
  }
  const all = selfAndDescendants(response);
  if (all.some(({ local }) => local === "EncryptedAssertion" || local === "EncryptedID")) {
    refuse("The assertion is encrypted. Turn encryption off at the identity provider.");
  }
  const assertion = only(
    all.filter(({ local }) => local === "Assertion"),
    "assertion",
  );
  if (assertion.uri !== ASSERTION || assertion.parent !== response) {
    refuse("The assertion is not where it belongs.");
  }
  verifySignature(response, assertion, readCertificate(input.certificatePem));

  // From here on only `assertion` is trusted: it is either signed itself or part of what is.
  for (const element of [response, assertion]) {
    if (attributeOf(element, "Version") !== "2.0") refuse("The response is not SAML 2.0.");
  }
  const issuers = [
    ...childrenNamed(response, ASSERTION, "Issuer"),
    only(childrenNamed(assertion, ASSERTION, "Issuer"), "issuer"),
  ];
  if (issuers.some((issuer) => textOf(issuer) !== input.idpEntityId)) {
    refuse("The response is from another identity provider than the one configured.");
  }
  if (attributeOf(response, "Destination") !== input.acsUrl) {
    refuse("The response is meant for another address.");
  }

  const conditions = only(childrenNamed(assertion, ASSERTION, "Conditions"), "Conditions");
  const conditionsEnd = requireValid(conditions, input.now);
  const restrictions = childrenNamed(conditions, ASSERTION, "AudienceRestriction");
  if (
    restrictions.length === 0 ||
    !restrictions.every((restriction) =>
      childrenNamed(restriction, ASSERTION, "Audience").some(
        (audience) => textOf(audience) === input.spEntityId,
      ),
    )
  ) {
    refuse(
      "The response is meant for another service. Check the audience at the identity provider.",
    );
  }

  const subject = only(childrenNamed(assertion, ASSERTION, "Subject"), "Subject");
  const confirmation = only(
    childrenNamed(subject, ASSERTION, "SubjectConfirmation").filter(
      (element) => attributeOf(element, "Method") === BEARER,
    ),
    "bearer confirmation",
  );
  const confirmed = only(
    childrenNamed(confirmation, ASSERTION, "SubjectConfirmationData"),
    "SubjectConfirmationData",
  );
  if (attributeOf(confirmed, "Recipient") !== input.acsUrl) {
    refuse("The assertion is meant for another address.");
  }
  const confirmationEnd =
    requireValid(confirmed, input.now) ?? refuse("The assertion does not say when it expires.");
  const requestId = attributeOf(confirmed, "InResponseTo");
  if (!requestId || attributeOf(response, "InResponseTo") !== requestId) {
    return refuse("The response does not answer a sign-in that was started here.");
  }
  const assertionId = attributeOf(assertion, "ID");
  if (!assertionId) return refuse("The assertion has no id.");

  const nameIdElement = only(childrenNamed(subject, ASSERTION, "NameID"), "NameID");
  const nameId = textOf(nameIdElement);
  if (!nameId) return refuse("The assertion names nobody.");
  const format = attributeOf(nameIdElement, "Format");
  const attributes = childrenNamed(assertion, ASSERTION, "AttributeStatement").flatMap(
    (statement) => childrenNamed(statement, ASSERTION, "Attribute"),
  );
  const namesOf = (attribute: XmlElement) => [
    attributeOf(attribute, "Name"),
    attributeOf(attribute, "FriendlyName"),
  ];
  const valuesOf = (attribute: XmlElement) =>
    childrenNamed(attribute, ASSERTION, "AttributeValue").flatMap((value) => textOf(value) || []);
  const first = (names: ReadonlyArray<string>) =>
    attributes
      .filter((attribute) =>
        namesOf(attribute).some((name) => names.includes(name?.toLowerCase() ?? "")),
      )
      .flatMap(valuesOf)[0];
  const email = (
    first(EMAIL_ATTRIBUTES) ?? (format === EMAIL_FORMAT || nameId.includes("@") ? nameId : "")
  ).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
    refuse("The identity provider did not share your email address.");
  }
  const { groupAttribute } = input;
  const fullName = [first(GIVEN_NAME_ATTRIBUTES), first(SURNAME_ATTRIBUTES)]
    .filter((part) => part !== undefined)
    .join(" ");
  return {
    requestId,
    assertionId,
    expiresAt: new Date(Math.max(conditionsEnd ?? 0, confirmationEnd) + CLOCK_SKEW_MS),
    nameId,
    isTransient: format === TRANSIENT_FORMAT,
    email,
    name: first(NAME_ATTRIBUTES) ?? (fullName || email.split("@")[0]!),
    groups:
      groupAttribute === null
        ? []
        : [
            ...new Set(
              attributes
                .filter((attribute) => namesOf(attribute).includes(groupAttribute))
                .flatMap(valuesOf),
            ),
          ].slice(0, MAX_GROUPS),
  };
};
