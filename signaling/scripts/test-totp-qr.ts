// Tests for the TOTP enrollment QR helpers (scripts/totp-qr-lib.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { otpauthUri } from "../src/totp.ts";
import { qrForTerminal, takeOutFlag, writeQrFile } from "./totp-qr-lib.ts";

const URI = otpauthUri("alice", "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");

test("takeOutFlag: both --out forms, rest kept in order", () => {
  assert.deepEqual(takeOutFlag(["alice", "--out", "a.svg"]), { file: "a.svg", rest: ["alice"] });
  assert.deepEqual(takeOutFlag(["--out=b.png", "bob:SEED"]), { file: "b.png", rest: ["bob:SEED"] });
  assert.deepEqual(takeOutFlag(["carol"]), { file: undefined, rest: ["carol"] });
});

test("qrForTerminal renders a block-character QR code", async () => {
  const text = await qrForTerminal(URI);
  const lines = text.trim().split("\n");
  assert.ok(lines.length >= 15, "has the rows of a QR code");
  assert.match(text, /[█▀▄]/);
  assert.ok(!text.includes("GEZDGNBV"), "the seed is not printed in plain text");
});

test("writeQrFile writes SVG and PNG readable only by the owner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "totp-qr-"));
  try {
    const svg = join(dir, "a.svg");
    const png = join(dir, "a.png");
    await writeQrFile(URI, svg);
    await writeQrFile(URI, png);
    assert.match(readFileSync(svg, "utf8"), /^<svg[\s\S]*<\/svg>\s*$/);
    assert.deepEqual([...readFileSync(png).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    if (process.platform !== "win32") {
      assert.equal(statSync(svg).mode & 0o777, 0o600);
      assert.equal(statSync(png).mode & 0o777, 0o600);
    }
    await assert.rejects(writeQrFile(URI, join(dir, "a.jpg")), /unsupported image type/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
