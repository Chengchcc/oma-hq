import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import {
  canonicalJson,
  DEFAULT_SIGNATURE_MAX_SKEW_MS,
  type Ed25519KeyPair,
  type Ed25519PublicKeyEntry,
  type HubTicketPayload,
  type NonceReplayGuard,
  type SignableNodeFrame,
} from "./hub-wire.js";
import type { NodeCommandSignature } from "./node-wire.js";

/** ADR 0090 D2: Node/Bun Ed25519 signing and verification helpers (`@chengchenccc/message/node`). */

export function generateEd25519KeyPair(kid?: string): Ed25519KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  const resolvedKid = kid?.trim() || `mgr_${randomBytes(6).toString("hex")}`;
  return {
    kid: resolvedKid,
    pubKey: Buffer.from(spki).toString("base64url"),
    privKey: Buffer.from(pkcs8).toString("base64url"),
    createdAt: Date.now(),
  };
}

function sha256Base64Url(text: string): string {
  return createHash("sha256").update(text).digest("base64url");
}

function ed25519Sign(message: string, privKeyBase64Url: string): string {
  const key = createPrivateKey({
    key: Buffer.from(privKeyBase64Url, "base64url"),
    format: "der",
    type: "pkcs8",
  });
  return cryptoSign(null, Buffer.from(message, "utf8"), key).toString("base64url");
}

function ed25519Verify(message: string, sigBase64Url: string, pubKeyBase64Url: string): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(pubKeyBase64Url, "base64url"),
      format: "der",
      type: "spki",
    });
    return cryptoVerify(
      null,
      Buffer.from(message, "utf8"),
      key,
      Buffer.from(sigBase64Url, "base64url"),
    );
  } catch {
    return false;
  }
}

function stripSignature<T extends { sig?: NodeCommandSignature }>(frame: T): Omit<T, "sig"> {
  const { sig: _sig, ...rest } = frame;
  return rest;
}

function canonicalSignablePayload(frame: SignableNodeFrame): Record<string, unknown> {
  const stripped = stripSignature(frame) as Record<string, unknown>;
  // ADR 0090 Phase 4: when `artifact.put` declares a `sha256` content digest,
  // exclude `contentBase64` from the Ed25519 signature preimage so the Hub can
  // splice file bytes from Node A -> Node B without bouncing them through Manager.
  // Node B verifies both the Ed25519 signature and `sha256(bytes) === frame.sha256`.
  if (
    frame.type === "artifact.put" &&
    typeof frame.sha256 === "string" &&
    frame.sha256.length > 0
  ) {
    const { contentBase64: _bytes, ...rest } = stripped;
    return rest;
  }
  return stripped;
}

function nodeCommandPreimage(input: {
  kid: string;
  nodeId: string;
  type: string;
  ts: number;
  nonce: string;
  payloadHash: string;
}): string {
  return canonicalJson({
    domain: "oma-node-cmd-v1",
    kid: input.kid,
    nodeId: input.nodeId,
    type: input.type,
    ts: input.ts,
    nonce: input.nonce,
    payloadHash: input.payloadHash,
  });
}

/** Attach a Manager Ed25519 signature to a high-risk NodeWireFrame (ADR 0090 D2). */
export function signNodeFrame<T extends SignableNodeFrame>(
  frame: T,
  opts: {
    nodeId: string;
    keyPair: Pick<Ed25519KeyPair, "kid" | "privKey">;
    nowMs?: number;
    nonce?: string;
  },
): T {
  const ts = opts.nowMs ?? Date.now();
  const nonce = opts.nonce ?? randomBytes(12).toString("base64url");
  const payloadHash = sha256Base64Url(canonicalJson(canonicalSignablePayload(frame)));
  const preimage = nodeCommandPreimage({
    kid: opts.keyPair.kid,
    nodeId: opts.nodeId,
    type: frame.type,
    ts,
    nonce,
    payloadHash,
  });
  const sig: NodeCommandSignature = {
    kid: opts.keyPair.kid,
    nodeId: opts.nodeId,
    ts,
    nonce,
    sig: ed25519Sign(preimage, opts.keyPair.privKey),
  };
  return { ...frame, sig };
}

/** Verify a signed high-risk NodeWireFrame end-to-end on the Node (ADR 0090 D2). */
export function verifyNodeFrame(
  frame: SignableNodeFrame,
  opts: {
    expectedNodeId: string;
    pubKeys: readonly Ed25519PublicKeyEntry[];
    replayGuard?: NonceReplayGuard;
    maxSkewMs?: number;
    nowMs?: number;
  },
): { ok: true } | { ok: false; reason: string } {
  const sig = frame.sig;
  if (!sig) return { ok: false, reason: "Missing Manager signature on executable node frame" };
  if (sig.nodeId !== opts.expectedNodeId) {
    return {
      ok: false,
      reason: `Signature nodeId mismatch (${sig.nodeId} != ${opts.expectedNodeId})`,
    };
  }
  const nowMs = opts.nowMs ?? Date.now();
  const maxSkewMs = opts.maxSkewMs ?? DEFAULT_SIGNATURE_MAX_SKEW_MS;
  if (!Number.isFinite(sig.ts) || Math.abs(nowMs - sig.ts) > maxSkewMs) {
    return { ok: false, reason: "Signature timestamp outside allowed skew window" };
  }
  const keyEntry = opts.pubKeys.find((k) => k.kid === sig.kid);
  if (!keyEntry) {
    return { ok: false, reason: `Unknown Manager signing key id: ${sig.kid}` };
  }
  const payloadHash = sha256Base64Url(canonicalJson(canonicalSignablePayload(frame)));
  const preimage = nodeCommandPreimage({
    kid: sig.kid,
    nodeId: sig.nodeId,
    type: frame.type,
    ts: sig.ts,
    nonce: sig.nonce,
    payloadHash,
  });
  if (!ed25519Verify(preimage, sig.sig, keyEntry.pubKey)) {
    return { ok: false, reason: "Invalid Ed25519 signature" };
  }
  if (opts.replayGuard && !opts.replayGuard.accept(sig.nonce, nowMs)) {
    return { ok: false, reason: "Replayed command nonce" };
  }
  return { ok: true };
}

export function signHubTicket(
  input: Omit<HubTicketPayload, "kid" | "nonce"> & { nonce?: string },
  keyPair: Pick<Ed25519KeyPair, "kid" | "privKey">,
): string {
  const payload: HubTicketPayload = {
    kid: keyPair.kid,
    kind: input.kind,
    nodeId: input.nodeId,
    ...(input.terminalId !== undefined ? { terminalId: input.terminalId } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    exp: input.exp,
    nonce: input.nonce ?? randomBytes(12).toString("base64url"),
  };
  const body = Buffer.from(canonicalJson(payload), "utf8").toString("base64url");
  const sig = ed25519Sign(`oma-hub-ticket-v1:${body}`, keyPair.privKey);
  return `${body}.${sig}`;
}

export function verifyHubTicket(
  token: string,
  pubKeys: readonly Ed25519PublicKeyEntry[],
  nowMs = Date.now(),
): { ok: true; payload: HubTicketPayload } | { ok: false; reason: string } {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) {
    return { ok: false, reason: "Malformed ticket" };
  }
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let payload: HubTicketPayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as HubTicketPayload;
  } catch {
    return { ok: false, reason: "Unparseable ticket payload" };
  }
  if (!payload || typeof payload.kid !== "string" || typeof payload.exp !== "number") {
    return { ok: false, reason: "Incomplete ticket payload" };
  }
  if (payload.exp < nowMs) {
    return { ok: false, reason: "Ticket expired" };
  }
  const keyEntry = pubKeys.find((k) => k.kid === payload.kid);
  if (!keyEntry) {
    return { ok: false, reason: `Unknown ticket signing key: ${payload.kid}` };
  }
  if (!ed25519Verify(`oma-hub-ticket-v1:${body}`, sig, keyEntry.pubKey)) {
    return { ok: false, reason: "Invalid ticket signature" };
  }
  return { ok: true, payload };
}

function managerHelloPreimage(input: {
  challenge: string;
  managerId: string;
  epoch: number;
  ts: number;
  kid: string;
}): string {
  return canonicalJson({
    domain: "oma-mgr-hello-v1",
    challenge: input.challenge,
    managerId: input.managerId,
    epoch: input.epoch,
    ts: input.ts,
    kid: input.kid,
  });
}

export function signManagerHello(
  input: { challenge: string; managerId: string; epoch: number; ts?: number },
  keyPair: Pick<Ed25519KeyPair, "kid" | "privKey">,
): { kid: string; ts: number; sig: string } {
  const ts = input.ts ?? Date.now();
  const preimage = managerHelloPreimage({
    challenge: input.challenge,
    managerId: input.managerId,
    epoch: input.epoch,
    ts,
    kid: keyPair.kid,
  });
  return { kid: keyPair.kid, ts, sig: ed25519Sign(preimage, keyPair.privKey) };
}

export function verifyManagerHello(
  input: {
    challenge: string;
    managerId: string;
    epoch: number;
    ts: number;
    kid: string;
    sig: string;
  },
  pubKeys: readonly Ed25519PublicKeyEntry[],
  opts?: { maxSkewMs?: number; nowMs?: number },
): { ok: true } | { ok: false; reason: string } {
  const nowMs = opts?.nowMs ?? Date.now();
  const maxSkewMs = opts?.maxSkewMs ?? DEFAULT_SIGNATURE_MAX_SKEW_MS;
  if (!Number.isFinite(input.ts) || Math.abs(nowMs - input.ts) > maxSkewMs) {
    return { ok: false, reason: "Manager hello timestamp outside allowed skew window" };
  }
  const keyEntry = pubKeys.find((k) => k.kid === input.kid);
  if (!keyEntry) {
    return { ok: false, reason: `Unknown Manager key id: ${input.kid}` };
  }
  const preimage = managerHelloPreimage(input);
  if (!ed25519Verify(preimage, input.sig, keyEntry.pubKey)) {
    return { ok: false, reason: "Invalid Manager hello signature" };
  }
  return { ok: true };
}
