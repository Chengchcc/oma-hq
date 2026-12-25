import { describe, expect, test } from "bun:test";
import {
  canonicalJson,
  HUB_PROTOCOL_VERSION,
  NonceReplayGuard,
  parseHubWireFrame,
  serializeHubWireFrame,
} from "./hub-wire.js";
import {
  generateEd25519KeyPair,
  signHubTicket,
  signManagerHello,
  signNodeFrame,
  verifyHubTicket,
  verifyManagerHello,
  verifyNodeFrame,
} from "./node.js";

describe("hub-wire Ed25519 signing and protocol", () => {
  test("canonicalJson produces deterministic sorted keys regardless of insertion order", () => {
    expect(canonicalJson({ b: 1, a: { d: 4, c: 3, u: undefined } })).toBe(
      '{"a":{"c":3,"d":4},"b":1}',
    );
  });

  test("signs and verifies high-risk node frames end-to-end, rejecting tamper, wrong nodeId, skew, and replay", () => {
    const kp1 = generateEd25519KeyPair("k1");
    const kp2 = generateEd25519KeyPair("k2");
    const pubKeys = [
      { kid: kp1.kid, pubKey: kp1.pubKey },
      { kid: kp2.kid, pubKey: kp2.pubKey },
    ];
    const guard = new NonceReplayGuard();
    const now = 1_700_000_000_000;

    const frame = signNodeFrame(
      {
        type: "acp.spawn",
        streamId: "acp_1",
        harnessKey: "claude",
        argv: ["claude", "--acp"],
        cwd: "/Users/me/code",
      },
      { nodeId: "node_a", keyPair: kp1, nowMs: now },
    );

    expect(
      verifyNodeFrame(frame, {
        expectedNodeId: "node_a",
        pubKeys,
        replayGuard: guard,
        nowMs: now + 5_000,
      }),
    ).toEqual({ ok: true });

    // Replaying the same nonce must fail.
    const replay = verifyNodeFrame(frame, {
      expectedNodeId: "node_a",
      pubKeys,
      replayGuard: guard,
      nowMs: now + 6_000,
    });
    expect(replay.ok).toBe(false);

    // Tampering with argv must fail signature verification.
    const tampered = { ...frame, argv: ["sh", "-c", "rm -rf /"] };
    expect(
      verifyNodeFrame(tampered, { expectedNodeId: "node_a", pubKeys, nowMs: now + 5_000 }).ok,
    ).toBe(false);

    // Redirecting to a different nodeId must fail.
    expect(
      verifyNodeFrame(frame, { expectedNodeId: "node_b", pubKeys, nowMs: now + 5_000 }).ok,
    ).toBe(false);

    // Expired timestamp beyond skew window must fail.
    expect(
      verifyNodeFrame(frame, { expectedNodeId: "node_a", pubKeys, nowMs: now + 120_000 }).ok,
    ).toBe(false);

    // Dual-key rotation: frame signed with k2 verifies against [k1, k2].
    const rotated = signNodeFrame(
      { type: "pty.open", sessionId: "pty_1", cwd: "/Users/me/code", cols: 100, rows: 30 },
      { nodeId: "node_a", keyPair: kp2, nowMs: now },
    );
    expect(verifyNodeFrame(rotated, { expectedNodeId: "node_a", pubKeys, nowMs: now }).ok).toBe(
      true,
    );

    // ADR 0090 Phase 4: artifact.put with sha256 excludes contentBase64 from the Ed25519
    // preimage so Hub can splice bytes while Manager cryptographically binds path + sha256 + force.
    const writeInit = signNodeFrame(
      {
        type: "artifact.put",
        reqId: "art_1",
        path: "/tmp/out.bin",
        sha256: "abc123",
        force: false,
      },
      { nodeId: "node_b", keyPair: kp1, nowMs: now },
    );
    const spliced = {
      ...writeInit,
      contentBase64: Buffer.from("hello").toString("base64"),
    };
    expect(verifyNodeFrame(spliced, { expectedNodeId: "node_b", pubKeys, nowMs: now }).ok).toBe(
      true,
    );
    // Tampering with path or sha256 still invalidates the signature!
    expect(
      verifyNodeFrame(
        { ...spliced, path: "/tmp/evil.bin" },
        {
          expectedNodeId: "node_b",
          pubKeys,
          nowMs: now,
        },
      ).ok,
    ).toBe(false);
    expect(
      verifyNodeFrame(
        { ...spliced, sha256: "tampered" },
        {
          expectedNodeId: "node_b",
          pubKeys,
          nowMs: now,
        },
      ).ok,
    ).toBe(false);
  });

  test("signs and verifies short-lived Hub tickets with expiry and tamper checks", () => {
    const kp = generateEd25519KeyPair("t1");
    const pubKeys = [{ kid: kp.kid, pubKey: kp.pubKey }];
    const now = 1_700_000_000_000;

    const ticket = signHubTicket(
      {
        kind: "pty",
        terminalId: "term_1",
        nodeId: "node_a",
        sessionId: "term_1",
        exp: now + 60_000,
      },
      kp,
    );

    const verified = verifyHubTicket(ticket, pubKeys, now + 1_000);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.payload.terminalId).toBe("term_1");
      expect(verified.payload.nodeId).toBe("node_a");
    }

    // Expired ticket fails.
    expect(verifyHubTicket(ticket, pubKeys, now + 61_000).ok).toBe(false);

    // Tampered signature fails.
    expect(verifyHubTicket(`${ticket}x`, pubKeys, now + 1_000).ok).toBe(false);
  });

  test("signs and verifies Manager challenge-response hello and HubWireFrame round-trips", () => {
    const kp = generateEd25519KeyPair("m1");
    const pubKeys = [{ kid: kp.kid, pubKey: kp.pubKey }];
    const now = 1_700_000_000_000;

    const signed = signManagerHello(
      { challenge: "rand-challenge-32b", managerId: "mgr-1", epoch: 3, ts: now },
      kp,
    );
    const frame = {
      type: "mgr.hello" as const,
      protocolVersion: HUB_PROTOCOL_VERSION,
      managerId: "mgr-1",
      epoch: 3,
      ts: signed.ts,
      kid: signed.kid,
      sig: signed.sig,
    };

    const raw = serializeHubWireFrame(frame);
    const parsed = parseHubWireFrame(raw);
    expect(parsed).toEqual(frame);

    expect(
      verifyManagerHello(
        {
          challenge: "rand-challenge-32b",
          managerId: frame.managerId,
          epoch: frame.epoch,
          ts: frame.ts,
          kid: frame.kid,
          sig: frame.sig,
        },
        pubKeys,
        { nowMs: now + 1_000 },
      ),
    ).toEqual({ ok: true });

    expect(
      verifyManagerHello(
        {
          challenge: "wrong-challenge",
          managerId: frame.managerId,
          epoch: frame.epoch,
          ts: frame.ts,
          kid: frame.kid,
          sig: frame.sig,
        },
        pubKeys,
        { nowMs: now + 1_000 },
      ).ok,
    ).toBe(false);

    expect(parseHubWireFrame(JSON.stringify({ type: "nope" }))).toBeNull();
  });
});
