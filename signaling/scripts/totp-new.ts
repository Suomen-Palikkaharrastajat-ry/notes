// Enroll a competition organizer for the TOTP gate (brick-play
// docs/plans/competition-mode.md §14):
//   npm run totp:new -- <label>
// Prints a fresh 20-byte base32 seed, its otpauth:// URI (paste into an
// authenticator app or a QR generator you trust) and the entry to append to the
// COMPETITION_TOTP_SEEDS secret. Nothing is stored or sent anywhere.

import { base32Encode, otpauthUri } from "../src/totp.ts";

const label = process.argv[2] ?? "";
if (!/^[a-z0-9_-]{1,32}$/.test(label)) {
  console.error("usage: npm run totp:new -- <label>   (label: [a-z0-9_-]{1,32})");
  process.exit(2);
}

const seed = base32Encode(crypto.getRandomValues(new Uint8Array(20)));
console.log(`Label:  ${label}`);
console.log(`Seed:   ${seed}`);
console.log(`URI:    ${otpauthUri(label, seed)}`);
console.log("");
console.log("Append to COMPETITION_TOTP_SEEDS (comma-separated), e.g.:");
console.log(`  ${label}:${seed}`);
console.log("then: npx wrangler secret put COMPETITION_TOTP_SEEDS");
console.log("(No QR library is bundled; render the URI as a QR code with a tool you trust.)");
