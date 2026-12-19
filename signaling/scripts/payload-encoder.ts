// Test-only TS mirror of Studio.HashPayload.encode (brick-studio
// packages/brick-frame-studio/src/Studio/HashPayload.elm), working from
// already-quantised placements instead of an Elm Document. Used to build
// payload vectors for scripts/test-brick-payload.ts and test-competition.ts.
//
// Dictionary order mirrors Elm: main glued, main loose, every submodel's
// placements, then kit items — except that Elm lists a submodel's placements in
// file order (glued and loose interleaved) where this lists glued then loose.

import type { KitItem, Mode, Rotation } from "../src/brick-payload.ts";

export interface EncPlacement {
  part: string;
  color: number;
  rot?: Rotation;
  x: number;
  y: number;
  z: number;
}

export interface EncDoc {
  mode: Mode;
  kit?: KitItem[] | null;
  glued?: EncPlacement[];
  loose?: EncPlacement[];
  submodels?: { name: string; glued?: EncPlacement[]; loose?: EncPlacement[] }[];
}

const enc = new TextEncoder();

function stripDat(name: string): string {
  return name.toLowerCase().endsWith(".dat") ? name.slice(0, -4) : name;
}

function zigZag(n: number): number {
  return n >= 0 ? 2 * n : -2 * n - 1;
}

function leb128(v: number): number[] {
  const out: number[] = [];
  while (v >= 128) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}

export function encodePayload(doc: EncDoc): Uint8Array {
  const glued = doc.glued ?? [];
  const loose = doc.loose ?? [];
  const subs = doc.submodels ?? [];
  const subPlacements = subs.flatMap((s) => [...(s.glued ?? []), ...(s.loose ?? [])]);
  const kitItems = doc.mode === "puzzle" ? (doc.kit ?? []) : [];

  const parts: string[] = [];
  const colors: number[] = [];
  for (const p of [...glued, ...loose, ...subPlacements, ...kitItems]) {
    if (!parts.includes(p.part)) parts.push(p.part);
  }
  for (const p of [...glued, ...loose, ...subPlacements, ...kitItems]) {
    if (!colors.includes(p.color)) colors.push(p.color);
  }

  const out: number[] = [];
  const u8 = (v: number) => out.push(v & 255);
  const u16 = (v: number) => {
    u8(v & 255);
    u8((v >> 8) & 255);
  };
  const str = (s: string) => {
    const b = enc.encode(s);
    u8(b.length);
    out.push(...b);
  };

  const hasKit = doc.mode === "puzzle" && doc.kit !== undefined && doc.kit !== null;
  const flags = (doc.mode === "puzzle" ? 1 : 0) | (hasKit ? 2 : 0) | (glued.length > 0 ? 4 : 0) | (subs.length > 0 ? 8 : 0);
  out.push(0x42, 0x46, 0x01, flags);
  u8(parts.length);
  for (const p of parts) str(stripDat(p));
  u8(colors.length);
  for (const c of colors) u16(c);

  const list = (ps: EncPlacement[]) => {
    u16(ps.length);
    let px = 0;
    let py = 0;
    let pz = 0;
    for (const p of ps) {
      u8(parts.indexOf(p.part));
      u8(colors.indexOf(p.color));
      const rot = p.rot ?? { mode: 0, base: 0 };
      if (rot.mode === 0) u8(rot.base & 0x1f);
      else if (rot.mode === 1) {
        u8(0x40 | (rot.base & 0x1f));
        u16(rot.yaw ?? 0);
      } else {
        u8(0x80);
        for (const q of rot.q ?? [0, 0, 0]) u16(q & 0xffff);
      }
      for (const [cur, prev] of [
        [p.x, px],
        [p.y, py],
        [p.z, pz],
      ]) {
        out.push(...leb128(zigZag(cur - prev)));
      }
      px = p.x;
      py = p.y;
      pz = p.z;
    }
  };

  if (glued.length > 0) list(glued);
  list(loose);
  if (hasKit) {
    u8(doc.kit!.length);
    for (const k of doc.kit!) {
      u8(parts.indexOf(k.part));
      u8(colors.indexOf(k.color));
      u8(Math.min(255, Math.max(1, k.count)));
    }
  }
  if (subs.length > 0) {
    u8(subs.length);
    for (const s of subs) {
      str(s.name);
      list(s.glued ?? []);
      list(s.loose ?? []);
    }
  }
  return Uint8Array.from(out);
}
