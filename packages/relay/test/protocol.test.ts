import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildPairUrl,
  errorText,
  MAX_SCAN_VALUE_BYTES,
  parseClientMessage,
  parsePairFragment,
} from "@barcode/protocol";

describe("message parsing", () => {
  it("accepts a well-formed hello", () => {
    const result = parseClientMessage(
      JSON.stringify({ type: "hello", role: "scanner", sessionId: "s", token: "t" }),
    );
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.message.type, "hello");
  });

  it("rejects an unknown role", () => {
    const result = parseClientMessage(
      JSON.stringify({ type: "hello", role: "admin", sessionId: "s", token: "t" }),
    );
    assert.deepEqual(result, { ok: false, code: "protocol_error" });
  });

  it("rejects malformed JSON, arrays and unknown types", () => {
    for (const raw of ["{", "[]", "null", '"x"', JSON.stringify({ type: "nope" })]) {
      assert.deepEqual(parseClientMessage(raw), { ok: false, code: "protocol_error" });
    }
  });

  it("rejects an oversized scan value by bytes, not characters", () => {
    // Multi-byte characters must count as their encoded length, or a 4k limit
    // silently becomes a 12k one.
    const value = "é".repeat(MAX_SCAN_VALUE_BYTES / 2 + 1);
    const result = parseClientMessage(
      JSON.stringify({ type: "scan", id: "1", value, format: "QR_CODE", ts: "now" }),
    );
    assert.deepEqual(result, { ok: false, code: "payload_too_large" });
  });

  it("passes a scan value through byte for byte", () => {
    const value = "  ABCD-EFGH  \n";
    const result = parseClientMessage(
      JSON.stringify({ type: "scan", id: "1", value, format: "CODE_39", ts: "now" }),
    );
    assert.ok(result.ok);
    // No trimming anywhere in the pipeline: whitespace can be significant.
    assert.equal(result.ok && result.message.type === "scan" && result.message.value, value);
  });

  it("drops unknown fields rather than passing them through", () => {
    const result = parseClientMessage(
      JSON.stringify({ type: "repair", evil: "<script>", extra: 1 }),
    );
    assert.deepEqual(result, { ok: true, message: { type: "repair" } });
  });
});

describe("error text", () => {
  it("makes unknown and expired sessions indistinguishable", () => {
    assert.equal(errorText("invalid_session"), errorText("session_expired"));
  });

  it("never interpolates anything into the message", () => {
    for (const code of ["invalid_token", "rate_limited", "protocol_error"] as const) {
      assert.ok(!errorText(code).includes("undefined"));
      assert.ok(errorText(code).length > 0);
    }
  });
});

describe("pairing URLs", () => {
  it("round-trips through the fragment", () => {
    const url = buildPairUrl("https://scanner.example", {
      sessionId: "abc",
      pairToken: "xyz",
    });
    assert.equal(url, "https://scanner.example/p#s=abc&t=xyz");

    const parsed = parsePairFragment(new URL(url).hash);
    assert.deepEqual(parsed, { sessionId: "abc", pairToken: "xyz" });
  });

  it("tolerates a trailing slash on the origin", () => {
    const url = buildPairUrl("https://scanner.example/", {
      sessionId: "a",
      pairToken: "b",
    });
    assert.equal(url, "https://scanner.example/p#s=a&t=b");
  });

  it("percent-encodes token characters that would break the fragment", () => {
    const url = buildPairUrl("https://x.test", { sessionId: "a&b", pairToken: "c=d" });
    const parsed = parsePairFragment(new URL(url).hash);
    assert.deepEqual(parsed, { sessionId: "a&b", pairToken: "c=d" });
  });

  it("returns null for anything that is not a pairing fragment", () => {
    for (const input of ["", "#", "#s=only", "#t=only", "#random=1"]) {
      assert.equal(parsePairFragment(input), null);
    }
  });
});
