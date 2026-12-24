import { describe, expect, test } from "bun:test";
import {
  NODE_PROTOCOL_VERSION,
  parseNodeWireFrame,
  SpoolBuffer,
  serializeNodeWireFrame,
} from "./node-wire.js";

describe("node-wire", () => {
  test("round-trips valid frames and rejects invalid payloads", () => {
    const hello = {
      type: "node.hello" as const,
      protocolVersion: NODE_PROTOCOL_VERSION,
      nodeId: "node-macbook",
      name: "MacBook Pro",
      hostname: "mbp.local",
      os: "darwin" as const,
      arch: "arm64",
      version: "0.2.0",
      capabilities: ["acp" as const, "pty" as const, "sysmon" as const],
      harnesses: [{ key: "claude", command: "claude", available: true }],
      roots: ["/Users/alice/code"],
      maxConcurrentRuns: 4,
    };

    const raw = serializeNodeWireFrame(hello);
    expect(parseNodeWireFrame(raw)).toEqual(hello);
    expect(parseNodeWireFrame("not-json")).toBeNull();
    expect(parseNodeWireFrame(JSON.stringify({ type: "unknown.type" }))).toBeNull();
    expect(parseNodeWireFrame(JSON.stringify({ foo: "bar" }))).toBeNull();
  });

  test("SpoolBuffer enforces byte cap, monotonic seq, and replay truncation detection", () => {
    const spool = new SpoolBuffer(64);
    const s1 = spool.append("aaaaaaaaaaaaaaaaaaaa"); // 20 bytes
    const s2 = spool.append("bbbbbbbbbbbbbbbbbbbb"); // 20 bytes
    const s3 = spool.append("cccccccccccccccccccc"); // 20 bytes
    expect([s1, s2, s3]).toEqual([1, 2, 3]);
    expect(spool.byteLength()).toBe(60);
    expect(spool.since(1)).toEqual({
      truncated: false,
      chunks: [
        { seq: 2, data: "bbbbbbbbbbbbbbbbbbbb" },
        { seq: 3, data: "cccccccccccccccccccc" },
      ],
    });

    // Adding 20 more bytes pushes total to 80 > 64 -> evicts seq 1.
    const s4 = spool.append("dddddddddddddddddddd");
    expect(s4).toBe(4);
    expect(spool.byteLength()).toBe(60);

    const replayFromZero = spool.since(0);
    expect(replayFromZero.truncated).toBe(true);
    expect(replayFromZero.chunks.map((c) => c.seq)).toEqual([2, 3, 4]);

    const replayFromOne = spool.since(1);
    expect(replayFromOne.truncated).toBe(false);
    expect(replayFromOne.chunks.map((c) => c.seq)).toEqual([2, 3, 4]);
    expect(spool.snapshot()).toBe("bbbbbbbbbbbbbbbbbbbbccccccccccccccccccccdddddddddddddddddddd");
  });

  test("SpoolBuffer trims oversized single chunk to tail within maxBytes", () => {
    const spool = new SpoolBuffer(64);
    spool.append("hello");
    const big = `${"x".repeat(100)}TAIL`;
    spool.append(big);
    expect(spool.byteLength()).toBe(64);
    expect(spool.snapshot().endsWith("TAIL")).toBe(true);
  });
});
