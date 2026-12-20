// Enroll a competition organizer for the TOTP gate (brick-play
// docs/plans/competition-mode.md §14):
//   npm run totp:new -- <label> [--out alice.svg|alice.png]
// Prints a fresh 20-byte base32 seed, its otpauth:// URI, a QR code to scan
// with an authenticator app, and the entry to append to the
// COMPETITION_TOTP_SEEDS secret. Nothing is stored or sent anywhere (an image
// file is written only with --out).

import { base32Encode, otpauthUri } from "../src/totp.ts";
import { showQr, takeOutFlag } from "./totp-qr-lib.ts";

const { file, rest } = takeOutFlag(process.argv.slice(2));
const label = rest[0] ?? "";
if (!/^[a-z0-9_-]{1,32}$/.test(label)) {
  console.error("usage: npm run totp:new -- <label> [--out <file.svg|file.png>]   (label: [a-z0-9_-]{1,32})");
  process.exit(2);
}

const seed = base32Encode(crypto.getRandomValues(new Uint8Array(20)));
const uri = otpauthUri(label, seed);
console.log(`Label:  ${label}`);
console.log(`Seed:   ${seed}`);
console.log(`URI:    ${uri}`);
await showQr(uri, { file });
console.log("Append to COMPETITION_TOTP_SEEDS (comma-separated), e.g.:");
console.log(`  ${label}:${seed}`);
console.log("then: npx wrangler secret put COMPETITION_TOTP_SEEDS");
