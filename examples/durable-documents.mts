// Standalone pi-durable example. Run instructions: ARCHITECTURE.md.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { Harness, createRegistry, defineDoc, type EntryId } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

// Application-defined document token. The filename is main.html.
const Html = defineDoc<{ html: string; entryId: EntryId | null }>({
  kind: 'app.html', version: 1, scope: 'conversation', history: 'rewindable', fork: 'asOf',
  initial: () => ({ html: '', entryId: null }), checkpointWhen: () => true,
});
const faux = fauxProvider();
const models = createModels(); models.setProvider(faux.provider);
const directory = await mkdtemp(join(tmpdir(), 'new-hope-'));
async function open() {
  const storage = await openNodeSqliteStorage(join(directory, 'session.sqlite'));
  const harness = await Harness.open(storage, {
    models, registry: createRegistry(),
    async conversationCreated(tx, record) { await tx.doc(Html, record.id); },
  }, ctx);
  harness.resume(); return harness;
}
let harness = await open();
try {
  const conversation = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
  faux.setResponses([fauxAssistantMessage('OK')]);
  const input = { type: 'input', content: 'Explain this file.', requestId: 'send-1', whenBusy: 'reject' } as const;
  const submission = await conversation.submit(input, ctx);
  assert.equal((await submission.wait(ctx)).status, 'done');
  assert.equal((await conversation.submit(input, ctx)).id, submission.id);
  // Admission alone did not create a main.html version.
  assert.equal((await harness.snapshot(Html, conversation.id, ctx))?.entryId, null);

  // Two explicit host writes. A Durable tool can use this same transaction via api.commit.
  const entries: EntryId[] = [];
  const htmlSource = '<p title="A &amp; B">Second version</p>';
  for (const html of ['', htmlSource]) {
    const expected = entries.at(-1) ?? null;
    const entryId = await conversation.commit(async tx => {
      const doc = await tx.doc(Html, conversation.id);
      if (doc.entryId !== expected) throw Error('main.html has changed');
      if (doc.entryId !== null && doc.html === html) return doc.entryId;
      const entry = await tx.appendEntry(conversation.id, { kind: 'main.html' });
      doc.html = html; doc.entryId = entry.id;
      return entry.id;
    }, ctx);
    entries.push(entryId);
  }
  await harness.close(ctx); harness = await open();
  const resumed = await harness.root(ctx);
  const empty = await harness.snapshotAsOf(Html, resumed.id, entries[0], ctx);
  assert.deepEqual(empty, { html: '', entryId: entries[0] }); // present, even though empty
  const latest = await harness.snapshot(Html, resumed.id, ctx);
  assert.deepEqual(latest, { html: htmlSource, entryId: entries[1] });
  console.log('After reopening SQLite:', JSON.stringify([empty, latest], null, 2));
  const fork = await resumed.fork(entries[0], { ownership: { kind: 'ownerless' } }, ctx);
  assert.deepEqual(await harness.snapshot(Html, fork.id, ctx), empty);
  console.log('OK: submission, retry, absence vs empty main.html, history, reopen and fork.');
} finally { await harness.close(ctx); await rm(directory, { recursive: true, force: true }); }
