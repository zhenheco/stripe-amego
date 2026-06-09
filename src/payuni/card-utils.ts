const textEncoder = new TextEncoder();

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

function extractFromCardNo(cardNo: string): [string, string] | null {
  const digits = cardNo.replace(/\D/g, "");
  if (digits.length < 10) {
    return null;
  }
  return [digits.slice(0, 6), digits.slice(-4)];
}

export async function generateCardFingerprint(
  card6No?: string,
  card4No?: string,
  cardNo?: string,
): Promise<string | null> {
  let prefix = card6No?.trim() || "";
  let suffix = card4No?.trim() || "";

  if (!prefix || !suffix) {
    const trimmedCardNo = cardNo?.trim() || "";
    if (trimmedCardNo) {
      const extracted = extractFromCardNo(trimmedCardNo);
      if (extracted) {
        prefix = extracted[0];
        suffix = extracted[1];
      }
    }
  }

  if (!prefix || !suffix) {
    return null;
  }

  return sha256Hex(prefix + suffix);
}

export function extractCardLast4(card4No?: string, cardNo?: string): string | null {
  const trimmed = card4No?.trim();
  if (trimmed) {
    return trimmed;
  }

  const trimmedCardNo = cardNo?.trim() || "";
  if (trimmedCardNo) {
    const extracted = extractFromCardNo(trimmedCardNo);
    if (extracted) {
      return extracted[1];
    }
  }

  return null;
}
