/**
 * The fork's names and identifiers, in one place. Change one here, and the builds and the phone app's config follow.
 * (The literals in upstream's source that must agree with these are listed in FORK.md; fork/rebrand.test.ts holds them
 * to it.)
 */

export const PRODUCT = "Invincible";
export const CLI = "invapp";
export const ENV_PREFIX = "INVAPP_";
export const SCHEME = "invapp";
export const HOME_DIRECTORY = ".invincible-app";
export const SERVER_PORT = 7480;

/** The Mac (Electron) app: beside the owner's other apps for the trial. */
export const DESKTOP_ID = "sh.invincible.desk";

/** The iPhone app: it becomes the existing Invincible app, so it takes that app's id. */
export const IOS_BUNDLE_ID = "sh.invincible.bot";

/** The scheme that app's links have (invincible://), kept beside the fork's own. */
export const IOS_SCHEME = "invincible";
export const MOBILE_VERSION = "0.2.0";
/** The last build of the app this one takes over from, in TestFlight: every build here has a number above it. */
export const LAST_SWIFT_BUILD = 202612010212;

/** Android: it becomes the existing Invincible app (the owner, 4 Dec), so it takes that app's id, and that app's release key signs it. */
export const ANDROID_PACKAGE = "sh.invincible.bot";

/** RFC 6761: names under `.invalid` never resolve, so nothing built from this can reach a T3 host. */
export const NOWHERE = "unset.invalid";

/**
 * What a page of a server's localhost is called to the phone's web view (T3TunnelWebView.swift): an iPhone sends loopback to no
 * proxy. It is plain HTTP to a proxy in the app, which speaks TLS to the server, so it is let through App Transport Security.
 * `.test` is a name that is never resolved (RFC 6761), and the web view has no way to it but the proxy. As long as `localhost`:
 * the tunnel swaps the two in place.
 */
export const PREVIEW_HOST = "invi.test";
