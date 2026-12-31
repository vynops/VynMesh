import assert from "node:assert/strict";
import test from "node:test";
import { resolveAiEndpoint } from "../src/lib/ai-providers.ts";

test("built-in providers resolve to their provider-owned endpoints", () => {
  assert.equal(resolveAiEndpoint("groq"), "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(resolveAiEndpoint("openai"), "https://api.openai.com/v1/chat/completions");
  assert.equal(resolveAiEndpoint("anthropic", "https://ignored.example"), "https://api.anthropic.com/v1/messages");
  assert.equal(resolveAiEndpoint("google"), "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
});

test("custom providers require and preserve a supplied endpoint", () => {
  assert.throws(() => resolveAiEndpoint("custom"), /Endpoint URL is required/);
  assert.equal(resolveAiEndpoint("custom", " https://mesh.example/v1/chat/completions "), "https://mesh.example/v1/chat/completions");
});
