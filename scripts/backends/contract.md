# Backend adapter contract

Each backend module (`scripts/backends/<id>.mjs`) `export default`s one adapter object:

```js
export default {
  id: "grok",          // URL prefix: /<id>/v1/models, /<id>/v1/chat/completions
  label: "Grok",       // human name for /health + provider label

  // Is the CLI installed and signed in? Never throw; return a result.
  async probe(): Promise<{ signedIn: boolean, detail?: string }>,

  // Models this backend can run right now: [{ id, label? }]. Never throw (return []).
  async models(): Promise<Array<{ id: string, label?: string }>>,

  // Run one completion.
  //   input.prompt  — full prompt text (system + conversation, already flattened)
  //   input.model   — exact model id from models()
  //   input.cwd     — working directory for the CLI (default: process.cwd())
  //   input.signal  — AbortSignal; abort must kill the child process
  //   input.onDelta — optional; called with text chunks as they arrive when streaming
  // Returns: { text: string, usage?: { input_tokens?, output_tokens?, total_tokens? } }
  // Throws Error with a readable message on failure (not signed in, CLI missing, ...).
  async run(input): Promise<{ text: string, usage?: object }>,
};
```

Rules:
- Node >= 20, zero npm dependencies; use `node:child_process` / `node:os` etc.
- Never read or print secrets; sign-in state lives in the CLI's own store.
- Streaming: call `onDelta` when the CLI can stream; the bridge still sends the
  whole `text` as one chunk if a backend can only produce the full answer.
- Keep prompts bounded: the bridge flattens `system` + `user` + prior assistant
  turns into `prompt`; adapters pass it through as one prompt argument.

Wire contract the bridge must satisfy (from ZCode's pinned AI SDK
`@ai-sdk/openai-compatible`): request `POST <baseUrl>/chat/completions`;
stream = SSE `data: {"choices":[{"index":0,"delta":{"content":"..."}}]}` chunks,
optional `{"choices":[],"usage":{prompt_tokens,completion_tokens,total_tokens}}`
chunk, then `data: [DONE]`. Non-stream = `chat.completion` JSON. A text-only
reply (no `tool_calls`) is valid.
