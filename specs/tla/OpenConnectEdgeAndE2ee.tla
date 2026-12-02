---- MODULE OpenConnectEdgeAndE2ee ----
(*
 * Formal TLA+ specification of OpenConnect link ownership, account unlinking,
 * signed capability enforcement, and v2 RPC E2EE single-init channel pinning:
 *   - infra/openconnect/src/worker.ts
 *     (`POST /v1/client/environment-links`, `DELETE /v1/client/environment-links/:environmentId`)
 *   - infra/openconnect/src/do/EnvironmentEdgeDO.ts
 *     (`registerLinkAndCredential`, `unlinkAccount`, `attachUplink`, `holdWebhook`, `drainDueWebhooks`)
 *   - apps/server/src/cloud/EdgeTunnelUplink.ts
 *     (`handleClientWsHello`, `handleClientE2eeInit`, `handleClientRpcData`, `cleanupWsChannel`)
 *
 * Models:
 *   - OC-02: unlink-account requires an active matching registration `(u, key)` before revoking
 *            and tears down credential, uplink, held hooks, and channels only on the last link.
 *   - OC-04: v2 RPC channels open their local loopback socket only after `E2EE_INIT` succeeds,
 *            pin at most one E2EE session, and transition channel + local socket to `closed` on
 *            any repeat `E2EE_INIT`.
 *   - OC-05: manual links never mutate managed edge state; managed provisioning requires a valid
 *            signed capability and matching edge public key.
 *)
EXTENDS Naturals

VARIABLES
  vaultLink,
  vaultKey,
  issuedCap,
  edgeCapProof,
  edgeReg,
  edgeRegKey,
  edgeKey,
  credActive,
  uplinkActive,
  heldHooks,
  uplinkTeardownReason,
  chanState,
  localSocket,
  e2eeSession,
  e2eePinCount

vars == <<
  vaultLink,
  vaultKey,
  issuedCap,
  edgeCapProof,
  edgeReg,
  edgeRegKey,
  edgeKey,
  credActive,
  uplinkActive,
  heldHooks,
  uplinkTeardownReason,
  chanState,
  localSocket,
  e2eeSession,
  e2eePinCount
>>

Users == {"u1", "u2"}
Keys == {"k1", "k2"}
MaxHooks == 2

VaultLinkKinds == {"none", "manual", "managed"}
TeardownReasons == {"none", "network_drop", "last_unlink"}
ChanStates == {"none", "awaiting_e2ee", "e2ee_ready", "closed"}
SocketStates == {"closed", "open"}
E2eeSessions == {"none", "s1", "s2"}

Init ==
  /\ vaultLink = [u \in Users |-> "none"]
  /\ vaultKey = [u \in Users |-> "none"]
  /\ issuedCap = [u \in Users |-> FALSE]
  /\ edgeCapProof = [u \in Users |-> FALSE]
  /\ edgeReg = [u \in Users |-> FALSE]
  /\ edgeRegKey = [u \in Users |-> "none"]
  /\ edgeKey = "none"
  /\ credActive = FALSE
  /\ uplinkActive = FALSE
  /\ heldHooks = 0
  /\ uplinkTeardownReason = "none"
  /\ chanState = "none"
  /\ localSocket = "closed"
  /\ e2eeSession = "none"
  /\ e2eePinCount = 0

\* --- Signed capability issuance (OC-05) ---

IssueSignedCap(u) ==
  /\ ~issuedCap[u]
  /\ issuedCap' = [issuedCap EXCEPT ![u] = TRUE]
  /\ UNCHANGED <<
       vaultLink, vaultKey, edgeCapProof, edgeReg, edgeRegKey, edgeKey,
       credActive, uplinkActive, heldHooks, uplinkTeardownReason,
       chanState, localSocket, e2eeSession, e2eePinCount
     >>

\* --- Manual link creation / removal (never mutates managed edge) ---

LinkManual(u, k) ==
  /\ vaultLink[u] \in {"none", "manual"}
  /\ ~edgeReg[u]
  /\ vaultLink' = [vaultLink EXCEPT ![u] = "manual"]
  /\ vaultKey' = [vaultKey EXCEPT ![u] = k]
  /\ UNCHANGED <<
       issuedCap, edgeCapProof, edgeReg, edgeRegKey, edgeKey,
       credActive, uplinkActive, heldHooks, uplinkTeardownReason,
       chanState, localSocket, e2eeSession, e2eePinCount
     >>

UnlinkManual(u) ==
  /\ vaultLink[u] = "manual"
  /\ ~edgeReg[u]
  /\ vaultLink' = [vaultLink EXCEPT ![u] = "none"]
  /\ vaultKey' = [vaultKey EXCEPT ![u] = "none"]
  /\ UNCHANGED <<
       issuedCap, edgeCapProof, edgeReg, edgeRegKey, edgeKey,
       credActive, uplinkActive, heldHooks, uplinkTeardownReason,
       chanState, localSocket, e2eeSession, e2eePinCount
     >>

\* --- Managed link provisioning with signed capability + key match (OC-05) ---

ProvisionManaged(u, k) ==
  /\ issuedCap[u]
  /\ (edgeKey = "none" \/ edgeKey = k)
  /\ ~edgeReg[u]
  /\ vaultLink' = [vaultLink EXCEPT ![u] = "managed"]
  /\ vaultKey' = [vaultKey EXCEPT ![u] = k]
  /\ edgeCapProof' = [edgeCapProof EXCEPT ![u] = TRUE]
  /\ edgeReg' = [edgeReg EXCEPT ![u] = TRUE]
  /\ edgeRegKey' = [edgeRegKey EXCEPT ![u] = k]
  /\ edgeKey' = k
  /\ credActive' = TRUE
  /\ uplinkTeardownReason' = IF uplinkTeardownReason = "last_unlink" THEN "none" ELSE uplinkTeardownReason
  /\ UNCHANGED <<
       issuedCap, uplinkActive, heldHooks,
       chanState, localSocket, e2eeSession, e2eePinCount
     >>

\* --- Unlink-account requiring active matching registration (OC-02) ---

UnlinkManaged(u, k) ==
  /\ edgeReg[u]
  /\ edgeRegKey[u] = k
  /\ LET hasOtherActive == \E other \in Users : other /= u /\ edgeReg[other]
     IN
       /\ edgeReg' = [edgeReg EXCEPT ![u] = FALSE]
       /\ edgeRegKey' = [edgeRegKey EXCEPT ![u] = "none"]
       /\ edgeCapProof' = [edgeCapProof EXCEPT ![u] = FALSE]
       /\ issuedCap' = [issuedCap EXCEPT ![u] = FALSE]
       /\ vaultLink' = [vaultLink EXCEPT ![u] = IF vaultLink[u] = "managed" THEN "none" ELSE vaultLink[u]]
       /\ vaultKey' = [vaultKey EXCEPT ![u] = IF vaultLink[u] = "managed" THEN "none" ELSE vaultKey[u]]
       /\ IF hasOtherActive
          THEN
            UNCHANGED <<
              edgeKey, credActive, uplinkActive, heldHooks, uplinkTeardownReason,
              chanState, localSocket, e2eeSession, e2eePinCount
            >>
          ELSE
            /\ edgeKey' = "none"
            /\ credActive' = FALSE
            /\ uplinkActive' = FALSE
            /\ heldHooks' = 0
            /\ uplinkTeardownReason' = "last_unlink"
            /\ chanState' = IF chanState \in {"awaiting_e2ee", "e2ee_ready"} THEN "closed" ELSE chanState
            /\ localSocket' = "closed"
            /\ UNCHANGED <<e2eeSession, e2eePinCount>>

\* --- Managed edge uplink and held hooks ---

AttachUplink ==
  /\ credActive
  /\ \E u \in Users : edgeReg[u]
  /\ ~uplinkActive
  /\ uplinkActive' = TRUE
  /\ uplinkTeardownReason' = "none"
  /\ UNCHANGED <<
       vaultLink, vaultKey, issuedCap, edgeCapProof, edgeReg, edgeRegKey,
       edgeKey, credActive, heldHooks,
       chanState, localSocket, e2eeSession, e2eePinCount
     >>

DropUplink ==
  /\ uplinkActive
  /\ uplinkActive' = FALSE
  /\ uplinkTeardownReason' = "network_drop"
  /\ chanState' = IF chanState \in {"awaiting_e2ee", "e2ee_ready"} THEN "closed" ELSE chanState
  /\ localSocket' = "closed"
  /\ UNCHANGED <<
       vaultLink, vaultKey, issuedCap, edgeCapProof, edgeReg, edgeRegKey,
       edgeKey, credActive, heldHooks, e2eeSession, e2eePinCount
     >>

HoldWebhook ==
  /\ credActive
  /\ \E u \in Users : edgeReg[u]
  /\ ~uplinkActive
  /\ heldHooks < MaxHooks
  /\ heldHooks' = heldHooks + 1
  /\ UNCHANGED <<
       vaultLink, vaultKey, issuedCap, edgeCapProof, edgeReg, edgeRegKey,
       edgeKey, credActive, uplinkActive, uplinkTeardownReason,
       chanState, localSocket, e2eeSession, e2eePinCount
     >>

DrainWebhook ==
  /\ uplinkActive
  /\ heldHooks > 0
  /\ heldHooks' = heldHooks - 1
  /\ UNCHANGED <<
       vaultLink, vaultKey, issuedCap, edgeCapProof, edgeReg, edgeRegKey,
       edgeKey, credActive, uplinkActive, uplinkTeardownReason,
       chanState, localSocket, e2eeSession, e2eePinCount
     >>

\* --- v2 RPC channel & E2EE single-init pinning (OC-04) ---

OpenV2RpcChannel ==
  /\ uplinkActive
  /\ chanState \in {"none", "closed"}
  /\ chanState' = "awaiting_e2ee"
  /\ localSocket' = "closed"
  /\ e2eeSession' = "none"
  /\ e2eePinCount' = 0
  /\ UNCHANGED <<
       vaultLink, vaultKey, issuedCap, edgeCapProof, edgeReg, edgeRegKey,
       edgeKey, credActive, uplinkActive, heldHooks, uplinkTeardownReason
     >>

ClientE2eeInitFirst ==
  /\ uplinkActive
  /\ chanState = "awaiting_e2ee"
  /\ e2eePinCount = 0
  /\ e2eeSession = "none"
  /\ chanState' = "e2ee_ready"
  /\ localSocket' = "open"
  /\ e2eeSession' = "s1"
  /\ e2eePinCount' = 1
  /\ UNCHANGED <<
       vaultLink, vaultKey, issuedCap, edgeCapProof, edgeReg, edgeRegKey,
       edgeKey, credActive, uplinkActive, heldHooks, uplinkTeardownReason
     >>

ClientE2eeInitFailed ==
  /\ uplinkActive
  /\ chanState = "awaiting_e2ee"
  /\ chanState' = "closed"
  /\ localSocket' = "closed"
  /\ UNCHANGED <<
       vaultLink, vaultKey, issuedCap, edgeCapProof, edgeReg, edgeRegKey,
       edgeKey, credActive, uplinkActive, heldHooks, uplinkTeardownReason,
       e2eeSession, e2eePinCount
     >>

\* OC-04: Repeat E2EE_INIT on an already-pinned v2 RPC channel closes channel & local socket.
ClientE2eeInitRepeat ==
  /\ uplinkActive
  /\ chanState = "e2ee_ready"
  /\ chanState' = "closed"
  /\ localSocket' = "closed"
  /\ UNCHANGED <<
       vaultLink, vaultKey, issuedCap, edgeCapProof, edgeReg, edgeRegKey,
       edgeKey, credActive, uplinkActive, heldHooks, uplinkTeardownReason,
       e2eeSession, e2eePinCount
     >>

RejectPlaintextRpcBeforeE2ee ==
  /\ uplinkActive
  /\ chanState = "awaiting_e2ee"
  /\ chanState' = "closed"
  /\ localSocket' = "closed"
  /\ UNCHANGED <<
       vaultLink, vaultKey, issuedCap, edgeCapProof, edgeReg, edgeRegKey,
       edgeKey, credActive, uplinkActive, heldHooks, uplinkTeardownReason,
       e2eeSession, e2eePinCount
     >>

CloseV2RpcChannel ==
  /\ chanState \in {"awaiting_e2ee", "e2ee_ready"}
  /\ chanState' = "closed"
  /\ localSocket' = "closed"
  /\ UNCHANGED <<
       vaultLink, vaultKey, issuedCap, edgeCapProof, edgeReg, edgeRegKey,
       edgeKey, credActive, uplinkActive, heldHooks, uplinkTeardownReason,
       e2eeSession, e2eePinCount
     >>

Next ==
  \/ \E u \in Users : IssueSignedCap(u)
  \/ \E u \in Users, k \in Keys : LinkManual(u, k)
  \/ \E u \in Users : UnlinkManual(u)
  \/ \E u \in Users, k \in Keys : ProvisionManaged(u, k)
  \/ \E u \in Users, k \in Keys : UnlinkManaged(u, k)
  \/ AttachUplink
  \/ DropUplink
  \/ HoldWebhook
  \/ DrainWebhook
  \/ OpenV2RpcChannel
  \/ ClientE2eeInitFirst
  \/ ClientE2eeInitFailed
  \/ ClientE2eeInitRepeat
  \/ RejectPlaintextRpcBeforeE2ee
  \/ CloseV2RpcChannel

Spec ==
  /\ Init
  /\ [][Next]_vars

\* --- Safety invariants ---

TypeOK ==
  /\ vaultLink \in [Users -> VaultLinkKinds]
  /\ vaultKey \in [Users -> (Keys \cup {"none"})]
  /\ issuedCap \in [Users -> BOOLEAN]
  /\ edgeCapProof \in [Users -> BOOLEAN]
  /\ edgeReg \in [Users -> BOOLEAN]
  /\ edgeRegKey \in [Users -> (Keys \cup {"none"})]
  /\ edgeKey \in (Keys \cup {"none"})
  /\ credActive \in BOOLEAN
  /\ uplinkActive \in BOOLEAN
  /\ heldHooks \in 0..MaxHooks
  /\ uplinkTeardownReason \in TeardownReasons
  /\ chanState \in ChanStates
  /\ localSocket \in SocketStates
  /\ e2eeSession \in E2eeSessions
  /\ e2eePinCount \in 0..2

NoManualLinkMutatesManagedEdge ==
  /\ \A u \in Users :
       (vaultLink[u] = "manual") =>
         (~edgeReg[u] /\ edgeRegKey[u] = "none" /\ ~edgeCapProof[u])
  /\ (\A u \in Users : ~edgeReg[u]) =>
       (edgeKey = "none" /\ ~credActive /\ ~uplinkActive /\ heldHooks = 0)

ManagedProvisionRequiresSignedCap ==
  \A u \in Users :
    (vaultLink[u] = "managed" \/ edgeReg[u]) =>
      (issuedCap[u] /\ edgeCapProof[u] /\ edgeReg[u] /\ vaultLink[u] = "managed" /\ edgeRegKey[u] = edgeKey /\ edgeKey /= "none")

ActiveLinksProtectUplink ==
  /\ ((\E u \in Users : edgeReg[u]) => (credActive /\ uplinkTeardownReason /= "last_unlink"))
  /\ (uplinkActive => (credActive /\ \E u \in Users : edgeReg[u]))
  /\ ((heldHooks > 0) => (credActive /\ \E u \in Users : edgeReg[u]))

E2eeSessionPinnedOnce ==
  /\ e2eePinCount <= 1
  /\ e2eeSession \in {"none", "s1"}
  /\ (e2eePinCount = 0) <=> (e2eeSession = "none")
  /\ (chanState = "awaiting_e2ee") => (e2eePinCount = 0 /\ e2eeSession = "none")
  /\ (chanState = "e2ee_ready") => (e2eePinCount = 1 /\ e2eeSession = "s1" /\ uplinkActive)

ClosedChannelHasNoLocalSocket ==
  /\ (chanState \in {"none", "awaiting_e2ee", "closed"}) => (localSocket = "closed")
  /\ (localSocket = "open") => (chanState = "e2ee_ready" /\ uplinkActive /\ e2eePinCount = 1)

ManualLinkNeverMutatesEdge ==
  [][ (\E u \in Users : vaultLink'[u] = "manual" /\ vaultLink'[u] /= vaultLink[u]) =>
        UNCHANGED <<edgeReg, edgeRegKey, edgeCapProof, edgeKey, credActive, uplinkActive, heldHooks>> ]_vars

RepeatE2eeInitClosesChannel ==
  [][ (chanState = "e2ee_ready" /\ chanState' = "closed") =>
        (localSocket' = "closed" /\ e2eePinCount' = e2eePinCount /\ e2eeSession' = e2eeSession) ]_vars

(* TLC_CFG
SPECIFICATION Spec
INVARIANT TypeOK
INVARIANT NoManualLinkMutatesManagedEdge
INVARIANT ManagedProvisionRequiresSignedCap
INVARIANT ActiveLinksProtectUplink
INVARIANT E2eeSessionPinnedOnce
INVARIANT ClosedChannelHasNoLocalSocket
PROPERTY ManualLinkNeverMutatesEdge
PROPERTY RepeatE2eeInitClosesChannel
*)

====
