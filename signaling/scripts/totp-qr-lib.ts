// Shared helpers for the TOTP enrollment scripts (totp-new.ts, totp-qr.ts):
// render an otpauth:// URI as a QR code in the terminal, or write it to an
// SVG/PNG file for printing or showing on another screen. Everything stays
// local: the URI contains the secret seed, so never use an online generator.

import { writeFileSync } from "node:fs";
import QRCode from "qrcode";

export interface QrOutput {
  /** Write an image to this path; `.svg` or `.png` picks the format. */
  file?: string;
}

/** The QR code as text for a terminal (two pixel rows per character line). */
export async function qrForTerminal(uri: string): Promise<string> {
  return QRCode.toString(uri, { type: "terminal", small: true, errorCorrectionLevel: "M" });
}

/** Write the QR code to `file` (SVG or PNG, from the extension). */
export async function writeQrFile(uri: string, file: string): Promise<void> {
  const lower = file.toLowerCase();
  if (lower.endsWith(".svg")) {
    const svg = await QRCode.toString(uri, { type: "svg", margin: 4, errorCorrectionLevel: "M" });
    writeFileSync(file, svg, { mode: 0o600 });
  } else if (lower.endsWith(".png")) {
    const png = await QRCode.toBuffer(uri, { type: "png", margin: 4, width: 512, errorCorrectionLevel: "M" });
    writeFileSync(file, png, { mode: 0o600 });
  } else {
    throw new Error(`unsupported image type for ${file} (use .svg or .png)`);
  }
}

/** Print the terminal QR code and optionally write an image file. */
export async function showQr(uri: string, out: QrOutput = {}): Promise<void> {
  console.log("");
  console.log("Scan with the authenticator app (Aegis, Google Authenticator, 1Password, …):");
  console.log("");
  console.log(await qrForTerminal(uri));
  if (out.file) {
    await writeQrFile(uri, out.file);
    console.log(`QR code written to ${out.file} (contains the secret seed: delete it after enrolling).`);
  }
}

/** Pull `--out <file>` / `--out=<file>` from argv; returns the rest. */
export function takeOutFlag(argv: string[]): { file?: string; rest: string[] } {
  const rest: string[] = [];
  let file: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") {
      file = argv[++i];
    } else if (arg.startsWith("--out=")) {
      file = arg.slice("--out=".length);
    } else {
      rest.push(arg);
    }
  }
  return { file, rest };
}
