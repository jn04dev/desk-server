import { encode } from "uqr";

export interface QrSvgModel {
  /** Total width and height in QR module units (including quiet-zone border). */
  readonly size: number;
  /** Compact SVG path `d` drawing every dark module as crisp 1x1 squares. */
  readonly pathData: string;
  /** Encoded payload string. */
  readonly value: string;
  /** ISO/IEC 18004 QR version (1..40). */
  readonly version: number;
}

/**
 * Picks the richest scannable payload for a one-time pairing QR code.
 * Full `#pair=` URLs auto-fill both the Tailscale host and pairing code in Desk OS;
 * falls back to the raw one-time code when no Tailscale URL is configured.
 */
export function getPairingQrPayload(input: {
  readonly pairUrl?: string | null;
  readonly code: string;
}): string {
  const url = input.pairUrl?.trim();
  if (url) return url;
  return input.code.trim();
}

/**
 * Synchronously encodes a string into a pure SVG path QR model (zero DOM/network I/O).
 * Uses Error Correction Level M (15% recovery) and a 4-module quiet zone for fast mobile scanning.
 */
export function buildQrSvgModel(value: string, border = 4): QrSvgModel | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const safeBorder = Number.isInteger(border) && border >= 0 ? border : 4;
  const result = encode(trimmed, { ecc: "M", border: safeBorder });
  const parts: string[] = [];
  for (let y = 0; y < result.size; y++) {
    const row = result.data[y];
    if (!row) continue;
    for (let x = 0; x < result.size; x++) {
      if (row[x]) {
        parts.push(`M${x} ${y}h1v1h-1z`);
      }
    }
  }
  return {
    size: result.size,
    pathData: parts.join(""),
    value: trimmed,
    version: result.version,
  };
}
