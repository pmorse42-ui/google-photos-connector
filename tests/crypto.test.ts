import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decryptString, encryptString, safeEqual, signPayload, verifyPayload } from "../src/crypto.js";
import { fullDownloadUrl, withAutoclose } from "../src/google.js";

describe("crypto", () => {
  it("compares bearer secrets without treating different lengths as equal", () => {
    assert.equal(safeEqual("same-value", "same-value"), true);
    assert.equal(safeEqual("short", "short-but-longer"), false);
    assert.equal(safeEqual("aaaa", "aaab"), false);
  });

  it("round-trips an encrypted refresh token and rejects tampering", () => {
    const secret = "test-encryption-key-0123456789";
    const token = "refresh-token-do-not-store-plaintext";
    const encrypted = encryptString(token, secret);
    assert.equal(encrypted.includes(token), false);
    assert.equal(decryptString(encrypted, secret), token);
    const [version, iv, tag, data] = encrypted.split(".");
    const flippedTag = `${tag.startsWith("A") ? "B" : "A"}${tag.slice(1)}`;
    const tampered = [version, iv, flippedTag, data].join(".");
    assert.throws(() => decryptString(tampered, secret), /decrypt|encrypted format/i);
    assert.throws(() => decryptString(encrypted, "different-encryption-key"), /decrypt/i);
  });

  it("signs a payload for one purpose only", () => {
    const token = signPayload({ ok: true }, "signing-secret", "media");
    assert.deepEqual(verifyPayload(token, "signing-secret", "media"), { ok: true });
    assert.equal(verifyPayload(token, "signing-secret", "oauth-state"), null);
    assert.equal(verifyPayload(`${token}x`, "signing-secret", "media"), null);
  });
});

describe("picker urls", () => {
  it("appends /autoclose without dropping the query string", () => {
    const uri = withAutoclose("https://photos.google.com/picker/session/abc?hl=en");
    const url = new URL(uri);
    assert.equal(url.pathname, "/picker/session/abc/autoclose");
    assert.equal(url.searchParams.get("hl"), "en");
    assert.equal(withAutoclose(uri), uri);
  });

  it("uses =d for photos and =dv for videos", () => {
    const base = "https://lh3.googleusercontent.com/pw/photo";
    assert.equal(fullDownloadUrl(base, false), `${base}=d`);
    assert.equal(fullDownloadUrl(base, true), `${base}=dv`);
    assert.equal(fullDownloadUrl(`${base}=w2048-h1024`, false), `${base}=d`);
    assert.equal(fullDownloadUrl(`${base}=d`, true), `${base}=dv`);
  });
});
