# New Hope with pi-durable (proposal)

**One conversation-scoped document for `main.html`. No `_docked` field or separate UI document.** Before the first version exists, center the composer. Once a version exists, dock it—even if the HTML is an empty string. Submitting input does not change the layout.

## Document and entry

```ts
const Html = defineDoc<{ html: string; entryId: EntryId | null }>({
  kind: "app.html",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  fork: "asOf",
  initial: () => ({ html: "", entryId: null }),
  checkpointWhen: () => true,
});
```

`Html` is the application’s document token (`kind: 'app.html'`). `main.html` is the filename and the example’s entry kind. Neither is a Durable built-in. There is no new product or tool name to choose. `version: 1` identifies the schema; `entryId` identifies the entry committed with the current HTML.

Initialize the document in `conversationCreated` so a watch can attach immediately. An initialized document is **not** an existing version of the file: `entryId === null` means it has never been written. A first write of `''` still appends an entry. The document is authoritative; an exported workspace file is optional, not a second writer.

### Store one version

```ts
const entryId = await conversation.commit(async (tx) => {
  const doc = await tx.doc(Html, conversation.id);
  const entry = await tx.appendEntry(conversation.id, { kind: "main.html" });
  doc.html = html; // the original source string, unchanged
  doc.entryId = entry.id;
  return entry.id;
}, ctx);
```

With SQLite storage, both writes persist in the same commit. Read the latest with `harness.snapshot(Html, conversation.id, ctx)` or the value at the entry with `harness.snapshotAsOf(Html, conversation.id, entryId, ctx)`. The runnable example also rejects a stale base and skips a repeated save of identical content.

## Operations

| Action            | Durable API                                                                                                                                                                                                                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Send              | `conversation.submit({ type: 'input', content, requestId, whenBusy: 'reject' }, ctx)` returns a `Submission`. One Send, one request ID, no draft or layout write. `conversation.admit(tx, …)` is only needed if the host already needs a transaction containing other writes.                                                         |
| Configure         | `conversation.configure({ model, thinkingLevel }, ctx)`. `pi.agent` stores execution choices; `pi.live` describes work in progress. Don't duplicate those documents or store unsent text.                                                                                                                                             |
| Write `main.html` | In `conversation.commit` (or `api.commit` inside a tool), get the draft via `tx.doc`. Check the expected entry ID; on a change append an entry with `tx.appendEntry`, set `html` and `entryId`, and commit together. No separate UI update.                                                                                           |
| Render            | Watch `Html`, `LiveDoc` and `AgentDoc` for the conversation. Stream each watch’s acquisition value and committed changes as `datastar-patch-elements`: replace `main > iframe`, morph `#run-controls` (status and disabled fieldset), or replace `#choices` (model and effort selects), respectively. Stop the watches on disconnect. |
| Read              | `harness.snapshot` reads the current document. `harness.snapshotAsOf` reads it at a visible entry. Neither requires a browser-facing document endpoint.                                                                                                                                                                               |

The initial GET and watch callbacks use the same fragment renderers. A live-status morph leaves the model/effort subtree alone; only the agent watch replaces it. None of the watches targets the textarea. A Send reads native controls, keeps its request ID across a failed retry of the same draft, and clears the draft on a 204 acknowledgement. Neither the stream nor the POST exchanges Datastar signal patches.

**Markup:** the shell always contains a sandboxed iframe. With no version, omit `srcdoc`; otherwise serialize the complete HTML as its quoted `srcdoc` attribute. Dock with `body:has(main > iframe[srcdoc]) form`. Even `srcdoc=""` represents an existing version. No revision or docking signal, no follow-up GET. On reconnect send the current value rather than requiring missed events. Escape the attribute and use correct multiline SSE framing. [Datastar element patches](https://data-star.dev/reference/sse_events) · [srcdoc encoding](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe).

**Policy constraint:** `srcdoc` [inherits the outer page’s CSP](https://www.w3.org/TR/CSP3/#csp-inheriting-to-avoid-bypasses); it does not receive the independent restrictions and script permissions of the existing iframe response. Under the current shell policy, arbitrary generated inline scripts will not execute. Keep the sandbox (no `allow-same-origin`). If independently allowing frame scripts is required, keep the existing document response rather than relaxing the parent CSP.

## Host

Use one `Harness` over one SQLite database per workspace, one owning process. Install providers and required tools explicitly, open storage with `openNodeSqliteStorage`, call `Harness.open`, then `resume()` on startup. Scope HTTP commands and SSE to `ConversationId`; keep the sandboxed iframe, CSP and local Host/Origin checks. Import the existing `main.html` once into the chosen conversation. No filesystem polling is needed for the proposed document-backed view.

## Executable example

Run from the repository root with Node ≥22.19 (scripted provider, no API key). The example submits input, separately commits an empty file and a second version, reopens SQLite, reads history and forks at the first entry.

```sh
scratch=$(mktemp -d)
cp examples/durable-documents.mts "$scratch/"
cd "$scratch"
npm init -y
npm install @earendil-works/pi-durable@1.7.0 @earendil-works/pi-ai@1.7.0 @earendil-works/chord@1.7.0
node durable-documents.mts
```

Upstream: [Conversation and Submission](https://github.com/earendil-works/pi/blob/cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf/packages/durable/README.md#quick-start) · [document and entry example](https://github.com/earendil-works/pi/blob/cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf/packages/durable/test/examples/01-documents.ts) · [document watches](https://github.com/earendil-works/pi/blob/cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf/packages/durable/test/examples/04-watches.ts).
