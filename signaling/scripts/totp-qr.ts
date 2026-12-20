// Show the enrollment QR code for an EXISTING organizer seed, e.g. to add it to
// a second phone or re-enroll after replacing one:
//   npm run totp:qr -- <label>                 (asks for the seed, not echoed)
//   npm run totp:qr -- <label>:<BASE32SEED>    (an entry copied from the secret)
//   npm run totp:qr -- ... --out alice.png     (also write an SVG/PNG image)
// Prefer the first form: a seed typed on the command line stays in shell
// history. Nothing is stored or sent anywhere.

import { base32Decode, otpauthUri } from "../src/totp.ts";
import { showQr, takeOutFlag } from "./totp-qr-lib.ts";

const USAGE =
  "usage: npm run totp:qr -- <label>[:<BASE32SEED>] [--out <file.svg|file.png>]";

async function readSeedHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    // Piped input: read one line.
    let data = "";
    for await (const chunk of stdin) data += chunk;
    return data.split(/\r?\n/)[0] ?? "";
  }
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve) => {
    let value = "";
    const onData = (key: string) => {
      for (const ch of key) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          resolve(value);
          return;
        } else if (ch === "\u0003") {
          process.stdout.write("\n");
          process.exit(130);
        } else if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
        } else {
          value += ch;
        }
      }
    };
    stdin.on("data", onData);
  });
}

const { file, rest } = takeOutFlag(process.argv.slice(2));
const arg = rest[0] ?? "";
const colon = arg.indexOf(":");
const label = colon >= 0 ? arg.slice(0, colon) : arg;
let seed = colon >= 0 ? arg.slice(colon + 1) : "";

if (!/^[a-z0-9_-]{1,32}$/.test(label)) {
  console.error(USAGE + "   (label: [a-z0-9_-]{1,32})");
  process.exit(2);
}
if (!seed) seed = await readSeedHidden(`Base32 seed for ${label}: `);
seed = seed.trim().replace(/\s+/g, "").toUpperCase();

const bytes = base32Decode(seed);
if (!bytes || bytes.length < 16) {
  console.error("That is not a valid seed (RFC 4648 base32, at least 16 bytes).");
  process.exit(2);
}

const uri = otpauthUri(label, seed);
console.log(`Label:  ${label}`);
await showQr(uri, { file });
