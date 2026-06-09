import { describe, it, expect } from "vitest";
import { md5 } from "./md5";

describe("md5 (pure-JS, lowercase hex, UTF-8 byte-exact)", () => {
  // Canonical RFC 1321 / well-known vectors.
  it("hashes the empty string", () => {
    expect(md5("")).toBe("d41d8cd98f00b204e9800998ecf8427e");
  });

  it("hashes 'a'", () => {
    expect(md5("a")).toBe("0cc175b9c0f1b6a831c399e269772661");
  });

  it("hashes 'abc'", () => {
    expect(md5("abc")).toBe("900150983cd24fb0d6963f7d28e17f72");
  });

  it("hashes 'message digest'", () => {
    expect(md5("message digest")).toBe("f96b697d7cb7938d525a2f31aaf161d0");
  });

  it("hashes the alphabet", () => {
    expect(md5("abcdefghijklmnopqrstuvwxyz")).toBe("c3fcd3d76192e4007dfb496cca67e13b");
  });

  it("hashes a 62-char alphanumeric string", () => {
    expect(
      md5("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"),
    ).toBe("d174ab98d277d9f5a5611c2c9f419d9f");
  });

  it("hashes an 80-char numeric string (multi-block input)", () => {
    expect(
      md5("12345678901234567890123456789012345678901234567890123456789012345678901234567890"),
    ).toBe("57edf4a22be3c955ac49da2e2107b67a");
  });

  it("hashes a CJK string UTF-8 byte-exact (md5 of UTF-8 bytes)", () => {
    // Reference: crypto.createHash('md5').update(Buffer.from('消費者','utf8')).
    expect(md5("消費者")).toBe("286c618b6d2aff60715847239cd2bcc2");
  });

  it("hashes a mixed ASCII + CJK string byte-exact", () => {
    // Reference: md5(UTF-8("發票data123時間")).
    expect(md5("發票data123時間")).toBe("2087f52e1a7767125cdbe78e439bd103");
  });

  it("returns 32 lowercase hex chars", () => {
    const h = md5("Guest Autopilot");
    expect(h).toMatch(/^[0-9a-f]{32}$/);
  });
});
