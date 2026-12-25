import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_TICKET_TTL_MS,
  type Ed25519KeyPair,
  type Ed25519PublicKeyEntry,
  type SignableNodeFrame,
} from "@chengchenccc/message";
import { generateEd25519KeyPair, signHubTicket, signNodeFrame } from "@chengchenccc/message/node";

interface StoredManagerKeys {
  active: Ed25519KeyPair;
  /** Previous public keys kept for zero-downtime key rotation. */
  previous?: Ed25519PublicKeyEntry[];
}

export interface ManagerKeyAuthority {
  readonly keyPath: string;
  /** Public-keys-only JSON file safe to mount into Zero-DB Hub (never contains `privKey`). */
  readonly publicKeysPath: string;
  activeKeyPair(): Ed25519KeyPair;
  publicKeys(): Ed25519PublicKeyEntry[];
  signNodeCommand<T extends SignableNodeFrame>(nodeId: string, frame: T): T;
  signPtyTicket(opts: {
    terminalId: string;
    nodeId: string;
    sessionId: string;
    ttlMs?: number;
  }): string;
}

/**
 * ADR 0090 D2: Manager Ed25519 signing authority.
 * Private key stays strictly in Manager's dataDir (`0600`); Hub and Nodes
 * receive only `publicKeys()` (also exported to `manager-pubkeys.json`) so a
 * compromised Hub cannot forge tickets or executable Node commands.
 */
export function loadOrCreateManagerKeys(dataDir: string): ManagerKeyAuthority {
  const keyPath = join(dataDir, "manager-ed25519.json");
  const publicKeysPath = join(dataDir, "manager-pubkeys.json");
  let stored: StoredManagerKeys | null = null;
  if (existsSync(keyPath)) {
    try {
      const parsed = JSON.parse(readFileSync(keyPath, "utf8")) as Partial<StoredManagerKeys>;
      if (
        parsed.active &&
        typeof parsed.active.kid === "string" &&
        typeof parsed.active.pubKey === "string" &&
        typeof parsed.active.privKey === "string"
      ) {
        stored = {
          active: parsed.active,
          ...(Array.isArray(parsed.previous) ? { previous: parsed.previous } : {}),
        };
      }
    } catch {
      stored = null;
    }
  }

  if (!stored) {
    stored = { active: generateEd25519KeyPair() };
    mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
    writeFileSync(keyPath, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
  }

  const current = stored;
  const pubList: Ed25519PublicKeyEntry[] = [
    { kid: current.active.kid, pubKey: current.active.pubKey },
    ...(current.previous ?? []).map((k) => ({ kid: k.kid, pubKey: k.pubKey })),
  ];
  mkdirSync(dirname(publicKeysPath), { recursive: true, mode: 0o700 });
  writeFileSync(publicKeysPath, `${JSON.stringify({ publicKeys: pubList }, null, 2)}\n`, {
    mode: 0o644,
  });

  return {
    keyPath,
    publicKeysPath,
    activeKeyPair() {
      return current.active;
    },
    publicKeys() {
      return pubList.map((k) => ({ ...k }));
    },
    signNodeCommand<T extends SignableNodeFrame>(nodeId: string, frame: T): T {
      return signNodeFrame(frame, { nodeId, keyPair: current.active });
    },
    signPtyTicket(opts) {
      return signHubTicket(
        {
          kind: "pty",
          terminalId: opts.terminalId,
          nodeId: opts.nodeId,
          sessionId: opts.sessionId,
          exp: Date.now() + (opts.ttlMs ?? DEFAULT_TICKET_TTL_MS),
        },
        current.active,
      );
    },
  };
}
