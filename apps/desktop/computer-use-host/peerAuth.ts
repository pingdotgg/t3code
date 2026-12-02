export type VerifiedMode = "developer-id" | "ad-hoc-protected" | "probe-only";

// The private pipe child only accepts evidence from the launcher after the native UID,
// live code, and static code checks have all succeeded. No socket frame supplies evidence.
export function verifiedPeer(evidence: unknown) {
  if (!evidence || typeof evidence !== "object") return undefined;
  const peer = evidence as Record<string, unknown>;
  const { verifiedPeerPid, signatureMode, installProtected, securityFusesVerified } = peer;
  if (
    typeof verifiedPeerPid !== "number" ||
    !Number.isInteger(verifiedPeerPid) ||
    verifiedPeerPid <= 1 ||
    verifiedPeerPid > 0x7fffffff ||
    (signatureMode !== "developer-id" && signatureMode !== "ad-hoc") ||
    installProtected !== true ||
    typeof securityFusesVerified !== "boolean"
  )
    return undefined;
  const diagnosticReason = securityFusesVerified ? undefined : "RUN_AS_NODE_NOT_DISABLED";
  const verifiedMode: VerifiedMode = diagnosticReason
    ? "probe-only"
    : signatureMode === "ad-hoc"
      ? "ad-hoc-protected"
      : "developer-id";
  const supportsControl = verifiedMode !== "probe-only";
  return {
    verifiedPeerPid,
    verifiedMode,
    supportsObserve: supportsControl,
    supportsControl,
    ...(diagnosticReason ? { diagnosticReason } : {}),
  };
}

export function isAuthenticateFrame(frame: unknown) {
  return (
    !!frame &&
    typeof frame === "object" &&
    "type" in frame &&
    frame.type === "authenticate" &&
    Object.keys(frame).length === 1
  );
}
