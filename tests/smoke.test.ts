import assert from "node:assert/strict";
import test from "node:test";
import { extractConversationIdFromUrl, normalizeConversationId } from "../src/gemini.js";

test("extractConversationIdFromUrl parses standard and multi-account Gemini URLs", () => {
  assert.equal(
    extractConversationIdFromUrl("https://gemini.google.com/app/f831a4b310c69e0f?pli=1"),
    "f831a4b310c69e0f"
  );
  assert.equal(
    extractConversationIdFromUrl("https://gemini.google.com/u/1/app/1767c111edc9ca74"),
    "1767c111edc9ca74"
  );
  assert.equal(extractConversationIdFromUrl("https://gemini.google.com/app?pli=1"), null);
});

test("normalizeConversationId accepts raw hex, c_ prefix, and full URL", () => {
  assert.deepEqual(normalizeConversationId("f831a4b310c69e0f"), {
    id: "f831a4b310c69e0f",
    url: "https://gemini.google.com/app/f831a4b310c69e0f",
  });
  assert.deepEqual(normalizeConversationId("c_1767c111edc9ca74"), {
    id: "1767c111edc9ca74",
    url: "https://gemini.google.com/app/1767c111edc9ca74",
  });
  assert.deepEqual(
    normalizeConversationId("https://gemini.google.com/app/2ee062b2a851ccdd?pli=1"),
    {
      id: "2ee062b2a851ccdd",
      url: "https://gemini.google.com/app/2ee062b2a851ccdd",
    }
  );
  assert.throws(() => normalizeConversationId("not-valid-id"));
});
