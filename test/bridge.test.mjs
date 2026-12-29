import test from "node:test";
import assert from "node:assert/strict";
import { createBridgeServer, messagesToPrompt } from "../scripts/bridge.mjs";

const fakeBackend = {
  id: "fake",
  label: "Fake",
  async probe() {
    return { signedIn: true };
  },
  async models() {
    return [{ id: "fake-model", label: "Fake Model" }];
  },
  async run({ prompt, model, onDelta }) {
    if (model === "boom") throw new Error("backend exploded");
    if (model === "streamy") {
      onDelta("hel");
      onDelta("lo");
    }
    return { text: `echo:${prompt}`, usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } };
  },
};

async function withServer(fn) {
  const server = createBridgeServer({ backends: [fakeBackend], port: 0, cwd: process.cwd() });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("messagesToPrompt flattens messages", () => {
  assert.equal(messagesToPrompt([{ role: "user", content: "hi" }]), "hi");
  assert.equal(
    messagesToPrompt([
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
    ]),
    "System: be brief\n\nuser: hi\n\nassistant: yo",
  );
  assert.equal(messagesToPrompt([{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }]), "a\nb");
});

test("GET /health lists backends and sign-in", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.bridge, "cli-provider-bridge");
    assert.deepEqual(
      body.backends.map((b) => ({ id: b.id, signedIn: b.signedIn })),
      [{ id: "fake", signedIn: true }],
    );
  });
});

test("GET /<backend>/v1/models returns OpenAI list", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/fake/v1/models`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.object, "list");
    assert.equal(body.data[0].id, "fake-model");
  });
});

test("POST chat/completions non-stream returns chat.completion + usage", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/fake/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fake-model", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.object, "chat.completion");
    assert.equal(body.choices[0].message.content, "echo:hi");
    assert.deepEqual(body.usage, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
  });
});

test("POST chat/completions stream emits delta chunks, usage chunk and [DONE]", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/fake/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "streamy", messages: [{ role: "user", content: "hi" }], stream: true }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    const events = text.split("\n\n").filter(Boolean).map((e) => e.replace(/^data: /, ""));
    assert.equal(events.at(-1), "[DONE]");
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
    assert.equal(new Set(chunks.map((c) => c.id)).size, 1, "one completion id across all chunks");
    const textDeltas = chunks.map((c) => c.choices?.[0]?.delta?.content).filter(Boolean);
    assert.deepEqual(textDeltas, ["hel", "lo"]);
    const usageChunk = chunks.find((c) => c.usage);
    assert.deepEqual(usageChunk.choices, []);
    assert.equal(usageChunk.usage.total_tokens, 10);
    assert.equal(chunks.some((c) => c.choices?.[0]?.finish_reason === "stop"), true);
  });
});

test("backend errors become OpenAI-style error JSON", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/fake/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "boom", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.match(body.error.message, /backend exploded/);
    assert.equal(body.error.type, "backend_error");
  });
});

test("unknown backend and unknown path return 404 error JSON", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/nope/v1/models`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.match(body.error.message, /Unknown backend/);
    const res2 = await fetch(`${base}/whatever`);
    assert.equal(res2.status, 404);
  });
});

test("client abort aborts the backend run", async () => {
  let aborted = false;
  const slowBackend = {
    id: "slow",
    label: "Slow",
    async probe() {
      return { signedIn: true };
    },
    async models() {
      return [];
    },
    run({ signal }) {
      return new Promise((resolve) => {
        if (signal?.aborted) {
          aborted = true;
          resolve({ text: "" });
          return;
        }
        signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve({ text: "" });
          },
          { once: true },
        );
      });
    },
  };
  const server = createBridgeServer({ backends: [slowBackend], port: 0, cwd: process.cwd() });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const ac = new AbortController();
    const pending = fetch(`http://127.0.0.1:${port}/slow/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
      signal: ac.signal,
    }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    ac.abort();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(aborted, true, "backend AbortSignal should fire when the client disconnects");
    await pending;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("null bytes in messages are stripped before the backend sees the prompt", async () => {
  let seen = "";
  const spyBackend = {
    id: "spy",
    async probe() {
      return { signedIn: true };
    },
    async models() {
      return [];
    },
    async run({ prompt }) {
      seen = prompt;
      return { text: "ok" };
    },
  };
  const server = createBridgeServer({ backends: [spyBackend], port: 0, cwd: process.cwd() });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/spy/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "a\u0000b" }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(seen.includes("\u0000"), false);
    assert.equal(seen, "a b");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
