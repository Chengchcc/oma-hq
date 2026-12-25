import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseNodeWireFrame, serializeNodeWireFrame } from "@chengchenccc/message";
import { generateEd25519KeyPair, verifyNodeFrame } from "@chengchenccc/message/node";
import { openDb } from "../../infra/sqlite/db.js";
import { createNodeGateway, type NodeSocketLike } from "./gateway.js";
import { createNodeService } from "./service.js";
import { collectSkillBundle, syncSkillRootsToNode } from "./skill-sync.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oma-skill-sync-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("ADR 0089 D6 skill-sync", () => {
  test("collects skill root deterministically and invalidates hash on content edit", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "my-skill", "refs"), { recursive: true });
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(dir, "my-skill", "SKILL.md"), "---\nname: my-skill\n---\n# v1\n");
    writeFileSync(join(dir, "my-skill", "refs", "a.md"), "details");

    const b1 = collectSkillBundle(dir);
    expect(b1).not.toBeNull();
    expect(b1!.chunks.flat().map((f) => f.relativePath)).toEqual([
      "my-skill/SKILL.md",
      "my-skill/refs/a.md",
    ]);

    writeFileSync(join(dir, "my-skill", "SKILL.md"), "---\nname: my-skill\n---\n# v2\n");
    const b2 = collectSkillBundle(dir);
    expect(b2!.contentHash).not.toBe(b1!.contentHash);
  });

  test("syncs signed skill bundles over NodeGateway and returns remote materialized paths", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "alpha"), { recursive: true });
    writeFileSync(join(dir, "alpha", "SKILL.md"), "# Alpha skill\n");

    const db = openDb(":memory:");
    const kp = generateEd25519KeyPair("mgr-sk");
    const pubKeys = [{ kid: kp.kid, pubKey: kp.pubKey }];
    const svc = createNodeService(db, { managerPubKeys: () => pubKeys });
    const gw = createNodeGateway(svc, { managerKeyPair: kp });
    const { token } = svc.createPairingToken({
      label: "mac",
      hubPublicUrl: "http://127.0.0.1:3000",
    });
    const paired = svc.pairNode({ token, name: "Mac", os: "darwin", arch: "arm64" });

    const seenHashes = new Set<string>();
    const sock: NodeSocketLike = {
      send(raw) {
        const frame = parseNodeWireFrame(raw);
        if (frame?.type === "skill.sync") {
          expect(verifyNodeFrame(frame, { expectedNodeId: paired.nodeId, pubKeys })).toEqual({
            ok: true,
          });
          const key = `${frame.bundleId}:${frame.contentHash}`;
          const skipped = seenHashes.has(key);
          seenHashes.add(key);
          gw.handleSocketMessage(
            paired.nodeId,
            serializeNodeWireFrame({
              type: "skill.sync_res",
              reqId: frame.reqId,
              bundleId: frame.bundleId,
              rootPath: `/Users/me/.oma/node/skill-cache/${frame.bundleId}/${frame.contentHash}`,
              skipped,
            }),
          );
        }
      },
      close() {},
    };

    try {
      gw.handleSocketOpen(paired.nodeId, sock);
      const roots1 = await syncSkillRootsToNode(gw, paired.nodeId, [dir]);
      expect(roots1).toHaveLength(1);
      expect(roots1[0]).toContain("/Users/me/.oma/node/skill-cache/");

      // Second sync hits cache on the Node and returns the identical remote path.
      const roots2 = await syncSkillRootsToNode(gw, paired.nodeId, [dir]);
      expect(roots2).toEqual(roots1);
    } finally {
      gw.dispose();
    }
  });
});
