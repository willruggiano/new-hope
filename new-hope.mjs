#!/usr/bin/env node
// Node >=22.19. Install beside this file (no manifest needed):
// npm install --no-save --package-lock=false @earendil-works/pi-durable@1.7.0 @earendil-works/pi-coding-agent@1.7.0 @earendil-works/pi-ai@1.7.0 @earendil-works/chord@1.7.0 parse5@8.0.0
// cd to the workspace; node /path/to/new-hope.mjs. PORT=3000 by default.
// NEW_HOPE_DB overrides the workspace-specific DB under XDG_STATE_HOME. Pi /login supplies credentials.
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { parse, serialize } from 'parse5';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { getSupportedThinkingLevels, clampThinkingLevel } from '@earendil-works/pi-ai/models';
import { Harness, AgentDoc, LiveDoc, configure, defineDoc, createRegistry, ConversationBusy } from '@earendil-works/pi-durable';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

const cwd = await realpath(process.cwd()), file = join(cwd, 'main.html');
const workspaceKey = createHash('sha256').update(cwd).digest('hex');
const dbPath = resolve(process.env.NEW_HOPE_DB || join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'new-hope', workspaceKey, 'session.sqlite'));
const maxHtml = 1024 * 1024;
const Html = defineDoc({ kind: 'app.html', version: 1, scope: 'conversation', history: 'rewindable', fork: 'asOf',
  initial: () => ({ html: '', entryId: null }), checkpointWhen: () => true });

// One atomic save: the document owns the source; the transcript entry identifies its version.
async function save(tx, conversationId, doc, html) {
  if (Buffer.byteLength(html) > maxHtml) throw Error('main.html exceeds 1 MiB');
  if (doc.entryId !== null && doc.html === html) return doc.entryId;
  const entry = await tx.appendEntry(conversationId, { kind: 'main.html' });
  doc.html = html; doc.entryId = entry.id;
  return entry.id;
}
function applyEdits(original, edits) {
  if (!edits.length) throw Error('No edits');
  const ranges = edits.map(({oldText, newText}) => {
    const at = original.indexOf(oldText);
    if (!oldText || at < 0 || original.indexOf(oldText, at + 1) >= 0) throw Error('Each oldText must match exactly once');
    return { at, end: at + oldText.length, newText };
  }).sort((a,b) => a.at - b.at);
  let offset = 0, result = '';
  for (const r of ranges) {
    if (r.at < offset) throw Error('Overlapping edits');
    result += original.slice(offset, r.at) + r.newText; offset = r.end;
  }
  return result + original.slice(offset);
}
const instructions = `Work in the repository. The user sees main.html rather than the transcript. Use read, write and edit on main.html: that path is a Durable document belonging to this conversation, NOT the disk file. Read it first; pass its entryId on write/edit (null for a first write). Do not use bash for main.html. Other paths use the workspace filesystem. Make self-contained HTML, CSS and optionally inline scripts using addEventListener (no inline event handlers or external resources). Fit one viewport, leave the bottom 10rem clear for the composer, use color-scheme:light dark and theme-aware colors.`;
const registry = createRegistry();
registry.install({ ...CodingTools, tools: CodingTools.tools.map(tool => {
  if (!['read','edit','write'].includes(tool.name)) return tool;
  const mutates = tool.name !== 'read';
  return { ...tool, parameters: mutates ? { ...tool.parameters, properties: { ...tool.parameters.properties,
    entryId: { anyOf: [{type:'integer'}, {type:'null'}], description:'For main.html only: entryId from read; null if absent.' } } } : tool.parameters,
    async execute(args, api, context) {
      // CodingTools accepts @path as well as relative and absolute paths.
      const path = args.path.replace(/^@/, '').replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ');
      if (resolve(cwd, path.startsWith('~/') ? join(homedir(), path.slice(2)) : path) !== file) return tool.execute(args, api, context);
      if (!mutates) {
        const {html, entryId} = await api.snapshot(Html, api.conversationId, context);
        const start = Math.max(0, (args.offset ?? 1) - 1), lines = html.split('\n');
        const slice = lines.slice(start, start + Math.max(1, Math.min(args.limit ?? 2000, 2000))).join('\n');
        const text = `main.html · entryId: ${entryId} · lines: ${lines.length}\n${slice.slice(0, 100_000)}${slice.length > 100_000 ? '\n[truncated]' : ''}`;
        return { output:[{type:'text',text}], structuredOutput:text };
      }
      const id = await api.commit(async tx => {
        const doc = await tx.doc(Html, api.conversationId);
        if (doc.entryId !== (args.entryId ?? null)) throw Error('main.html changed: read again and pass entryId');
        const html = tool.name === 'write' ? args.content : applyEdits(doc.html, args.edits);
        return save(tx, api.conversationId, doc, html);
      }, context);
      return {output:[{type:'text',text:`Saved main.html at entry ${id}`} ]};
    }
  };
}) });

// Reuse Pi's configured providers and credential rotation, not its CLI/session runtime.
const models = await ModelRuntime.create(), catalog = await models.getAvailable();
const settings = SettingsManager.create(cwd), key = m => `${m.provider}/${m.id}`;
const defaultModel = catalog.find(m => key(m) === `${process.env.PI_PROVIDER || settings.getDefaultProvider()}/${process.env.PI_MODEL || settings.getDefaultModel()}`) || catalog[0];
const defaults = defaultModel ? { model:{provider:defaultModel.provider, modelId:defaultModel.id},
  thinkingLevel:clampThinkingLevel(defaultModel, process.env.PI_REASONING_LEVEL || settings.getDefaultThinkingLevel() || 'medium') } : {};
const agent = { ...defaults, cwd, instructions };
await mkdir(dirname(dbPath), { recursive:true, mode:0o700 });
// Durable requires a single owner. A separate SQLite connection holds a crash-released OS file lock.
const owner = new DatabaseSync(dbPath + '.owner');
try { owner.exec('BEGIN EXCLUSIVE'); } catch { owner.close(); throw Error(`Another process owns ${dbPath}`); }
const harness = await Harness.open(await openNodeSqliteStorage(dbPath), {
  models, registry, env:() => new NodeExecutionEnv({cwd}),
  async conversationCreated(tx, record) { await tx.doc(Html, record.id); },
}, ctx);
// Import only on creation of the root, never on reopen or into a different conversation.
const root = await harness.root(ctx, { agent, async init(tx, id) {
  try {
    if ((await stat(file)).size > maxHtml) throw Error('Existing main.html exceeds the 1 MiB import limit');
    await save(tx, id, await tx.doc(Html, id), await readFile(file, 'utf8'));
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
} });
harness.resume();

const esc = s => String(s).replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const attr = s => esc(s).replaceAll('\r','&#13;').replaceAll('\n','&#10;');
const cdn = 'https://cdn.jsdelivr.net/gh/starfederation/datastar@v1.0.4/bundles/datastar.js';
// srcdoc inherits the parent CSP. Authorize inline script *elements* only in the isolated
// frame, with this page's nonce. A second, tighter policy forbids network loads and eval
// even there. Never grant allow-same-origin or place generated markup directly in the shell.
const innerPolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
function iframe(doc, nonce) {
  let source = '';
  if (doc.entryId !== null) {
    const tree = parse(doc.html), html = tree.childNodes.find(n => n.tagName === 'html');
    const head = html.childNodes.find(n => n.tagName === 'head');
    head.childNodes.unshift({nodeName:'meta', tagName:'meta', namespaceURI:head.namespaceURI, parentNode:head, childNodes:[],
      attrs:[{name:'http-equiv',value:'Content-Security-Policy'}, {name:'content',value:innerPolicy}]});
    const nodes = [html];
    while (nodes.length) {
      const n = nodes.pop();
      if (n.tagName === 'script' && !n.attrs.some(a => a.name === 'src' || a.name === 'href')) {
        n.attrs = n.attrs.filter(a => a.name !== 'nonce'); n.attrs.push({name:'nonce',value:nonce});
      }
      for (const child of n.childNodes ?? []) nodes.push(child);
    }
    source = ` srcdoc="${attr(serialize(tree))}"`;
  }
  return `<iframe title="main.html" sandbox="allow-scripts" referrerpolicy="no-referrer"${source}></iframe>`;
}
const themeScript = `(() => {
  const key = 'new-hope.theme';
  let mode = 'system';
  try { mode = localStorage.getItem(key) } catch {}
  if (mode !== 'light' && mode !== 'dark') mode = 'system';
  const apply = value => { document.documentElement.style.colorScheme = value === 'system' ? 'light dark' : value };
  apply(mode);
  document.addEventListener('DOMContentLoaded', () => {
    const button = document.getElementById('theme');
    if (!button) return;
    const next = { system: 'light', light: 'dark', dark: 'system' };
    function render() {
      button.dataset.mode = mode;
      button.title = 'Theme: ' + mode + '. Switch to ' + next[mode];
      button.setAttribute('aria-label', button.title);
    }
    render();
    button.addEventListener('click', () => {
      mode = next[mode];
      apply(mode);
      render();
      try { localStorage.setItem(key, mode) } catch {}
    });
  });
})();`;

const style = `<style>
:root{color-scheme:light dark;--page:light-dark(#f8f7f3,#18201c);--ink:light-dark(#283228,#e3eade);--field:light-dark(#fffefa,#25312b);--control:light-dark(#f8f8f2,#2c3831);--line:light-dark(#cad1c7,#526257)}
*{box-sizing:border-box}html,body{height:100%;margin:0;overflow:hidden;background:var(--page);color:var(--ink);font:16px system-ui}main{position:absolute;inset:0}iframe{width:100%;height:100%;border:0}
#theme{display:grid;place-items:center;flex:none;width:2rem;height:2rem;padding:0;appearance:none;border:0;background:none;color:var(--ink);opacity:.75;cursor:pointer}#theme:hover,#theme:focus-visible{opacity:1}#theme svg{width:18px;height:18px}#theme g{display:none}#theme[data-mode=system] .system,#theme[data-mode=light] .light,#theme[data-mode=dark] .dark{display:inline}
form{position:fixed;z-index:1;bottom:50%;left:50%;transform:translate(-50%,50%);transition:bottom .3s,transform .3s;width:min(52rem,calc(100% - 2rem))}body:has(main > iframe[srcdoc]) form{bottom:1rem;transform:translate(-50%,0)}
textarea{display:block;width:100%;height:clamp(5rem,17dvh,9rem);resize:none;padding:1rem;font:1.15rem/1.4 system-ui;color:var(--ink);background:var(--field);border:1px solid light-dark(#aab4a6,#627468);border-radius:14px;box-shadow:0 5px 25px #25362315}body:has(main > iframe[srcdoc]) textarea{height:clamp(4rem,10dvh,5.5rem)}
footer{margin-top:.55rem;display:flex;align-items:center;justify-content:flex-end;gap:.4rem}select,output:not(:empty){min-width:0;max-width:52%;padding:.35rem;border:1px solid var(--line);border-radius:6px;color:var(--ink);background:var(--control)}output{margin-right:auto;font-size:.8rem;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}:focus-visible{outline:2px solid light-dark(#657e68,#b5d9ad)}@media(prefers-reduced-motion:reduce){form{transition:none}}
a,button{color:inherit}button{cursor:pointer}.links{margin-right:auto;display:flex;gap:.7rem;align-items:center;font:12px system-ui}.links button{font:inherit;border:0;background:none;text-decoration:underline}.links a{color:inherit}button:focus-visible{outline:2px solid currentColor}.archive{padding:1rem 2rem;max-height:90dvh;overflow:auto}.archive li{padding:.3rem}footer{flex-wrap:wrap}fieldset,#choices{display:contents}output:empty{display:none}
</style>`;

// The private nonce is per outer page, not a persisted signal. Its SSE connection sends
// it in a header (not a URL); this also works when reconnecting after a server restart.
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const noncePattern = /^[a-f\d]{48}$/;
const positive = s => /^[1-9]\d*$/.test(s ?? '') && Number.isSafeInteger(Number(s));
const frameCsp = nonce => `default-src 'self'; script-src 'nonce-${nonce}' 'unsafe-eval'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
function shell(body, nonce, interactive = false) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>New Hope · main.html</title>${style}<script nonce="${nonce}">${themeScript}</script>${interactive ? `<script type="module" nonce="${nonce}" src="${cdn}" integrity="sha384-twbOvafhSBQ0rJDNPzJdUw6DRvthVgAVfSIG1BQVmCiNO7Qh2zeVn7T5qstgjJ9q" crossorigin="anonymous"></script>` : ''}</head>${body}</html>`;
}
// Each fragment is rendered from its owning document, both on GET and on watch delivery.
function choices(agent) {
  const model = catalog.find(m => m.provider === agent.model?.provider && m.id === agent.model?.modelId) || defaultModel;
  const levels = model ? getSupportedThinkingLevels(model) : [];
  const effort = model && clampThinkingLevel(model, agent.thinkingLevel);
  const options = catalog.map(m => `<option value="${attr(key(m))}" data-levels="${getSupportedThinkingLevels(m)}"${m === model ? ' selected' : ''}>${esc(m.name || m.id)} · ${esc(m.provider)}</option>`);
  return `<span id="choices" data-ignore-morph><select name="model" aria-label="Model">${options.join('') || '<option value="">No models</option>'}</select>
<select name="effort" aria-label="Reasoning effort"${levels.length < 2 ? ' disabled' : ''}>${['off','minimal','low','medium','high','xhigh','max'].map(l => `<option value="${l}"${l === effort ? ' selected' : ''}${levels.includes(l) ? '' : ' disabled hidden'}>Effort: ${l}</option>`).join('')}</select></span>`;
}
function runControls(live, settings = '<span id="choices" data-ignore-morph></span>') {
  const notice = live.run ? 'Pi is working…' : live.runFailure ?
    [live.runFailure.reason, live.runFailure.detail].filter(Boolean).join(': ').slice(0, 500) :
    catalog.length ? '' : 'No model available. Configure Pi credentials, then restart.';
  return `<fieldset id="run-controls"${live.run || !catalog.length ? ' disabled' : ''}><output role="status" title="${attr(notice)}">${esc(notice)}</output>${settings}<button type="submit">Send</button></fieldset>`;
}

// Draft, unsubmitted choices and an in-flight POST belong to this form, not to Durable.
function wireComposer() {
  const form = document.querySelector('#composer'), fields = form.elements;
  const prompt = fields.namedItem('prompt'), pending = fields.namedItem('pending'), error = document.querySelector('#send-error');
  let requestId;
  form.addEventListener('input', () => { requestId = undefined; error.textContent = ''; });
  form.addEventListener('change', event => {
    if (event.target.name !== 'model') return;
    const levels = event.target.selectedOptions[0].dataset.levels.split(','), effort = fields.namedItem('effort');
    for (const o of effort.options) o.disabled = o.hidden = !levels.includes(o.value);
    if (!levels.includes(effort.value)) effort.value = levels[0];
    effort.disabled = levels.length < 2;
  });
  form.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault(); if (!event.repeat) form.requestSubmit();
    }
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (pending.disabled || form.querySelector('#run-controls').disabled || !prompt.value.trim()) return;
    const model = fields.namedItem('model'), effort = fields.namedItem('effort');
    const body = { prompt:prompt.value, requestId:requestId ||= crypto.randomUUID() };
    if (!model.selectedOptions[0].defaultSelected || !effort.selectedOptions[0]?.defaultSelected) {
      body.model = model.value; body.effort = effort.value;
    }
    pending.disabled = prompt.readOnly = true; error.textContent = '';
    try {
      const response = await fetch(form.action, {method:'POST', headers:{'Content-Type':'application/json','Datastar-Request':'true'}, body:JSON.stringify(body)});
      if (response.status !== 204) throw Error(await response.text() || 'Send failed.');
      prompt.value = ''; requestId = undefined;
    } catch (e) { error.textContent = e.message || 'Send failed.'; }
    finally { pending.disabled = prompt.readOnly = false; }
  });
}
async function page(conversation, nonce) {
  const { id } = conversation, url = '/c/' + id;
  const [html, live, agent] = await Promise.all([harness.snapshot(Html,id,ctx), harness.snapshot(LiveDoc,id,ctx), conversation.agent(ctx)]);
  return shell(`<body data-init="@get('${url}/events',{headers:{'X-Frame-Nonce':'${nonce}'},openWhenHidden:true})">
<main>${iframe(html,nonce)}</main><form id="new" action="/conversations" method="post" hidden></form>
<form id="composer" action="${url}/turn" method="post">
<textarea name="prompt" required autofocus aria-label="Prompt" maxlength="16000" placeholder="What would you like to explore?" title="Ctrl+Enter to send"></textarea>
<footer><span class="links"><button form="new" type="submit">New</button><a href="${url}?history">History</a></span><output id="send-error" role="alert"></output>
<button id="theme" type="button" data-mode="system" aria-label="Change theme"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><g class="system"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 17v3m-4 0h8"/></g><g class="light"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></g><g class="dark"><path d="M20.5 14.2A9 9 0 0 1 9.8 3.5a9 9 0 1 0 10.7 10.7Z"/></g></svg></button>
<fieldset name="pending">${runControls(live, choices(agent))}</fieldset></footer></form><script nonce="${nonce}">(${wireComposer})();</script></body>`,nonce,true);
}
async function history(conversation, before, nonce) {
  const {items,next} = await conversation.entries({order:'descending', ...(before ? {maxEntryId:before} : {})}, 40, undefined, ctx);
  const saves = items.filter(e => e.kind === 'main.html');
  return shell(`<body><section class="archive"><a href="/c/${conversation.id}">← Conversation</a><h1>main.html</h1><p>Saved versions, newest first.</p>
<ul>${saves.map(e => `<li><a href="?entry=${e.id}">Entry ${e.id}</a></li>`).join('') || '<li>No file versions on this page.</li>'}</ul>
${next && items.length ? `<a href="?history&amp;before=${items.at(-1).id - 1}">Older entries →</a>` : ''}</section></body>`,nonce);
}

// A watch's acquisition value is its SSE baseline. Never broadcast across conversations.
const streams = new Set();
async function events(res, conversation, nonce) {
  const stopped = new AbortController(), watches = [];
  const close = () => {
    stopped.abort(); streams.delete(res);
    for (const w of watches) void w.stop();
  };
  streams.add(res); res.once('close',close);
  res.writeHead(200, {'Content-Type':'text/event-stream', 'X-Accel-Buffering':'no'});
  res.flushHeaders();
  async function send(event) {
    if (stopped.signal.aborted) return;
    if (!res.write(event + '\n\n')) await once(res, 'drain', {signal:stopped.signal});
  }
  const elements = (selector, mode, html) => send(`event: datastar-patch-elements\ndata: selector ${selector}\ndata: mode ${mode}\n${html.split(/\r\n?|\n/).map(line => 'data: elements ' + line).join('\n')}`);
  // Do not churn controls on unrelated Durable commits; always emit the acquisition value.
  const fragment = (selector, mode, render) => {
    let previous;
    return async value => {
      const html = render(value);
      if (html !== previous) { previous = html; await elements(selector, mode, html); }
    };
  };
  async function follow(token, render) {
    const w = await harness.watchDoc(token, conversation.id, ctx);
    if (!w) throw Error(`Missing ${token.definition.kind}`);
    watches.push(w);
    if (stopped.signal.aborted) { await w.stop(); return; }
    await render(w.value);
    w.start(async call => { if (call.kind === 'value') await render(call.value); });
    void w.closed.then(() => { if (!res.destroyed) res.end(); });
  }
  try {
    await follow(Html, doc => elements('main > iframe', 'replace', iframe(doc,nonce)));
    await follow(LiveDoc, fragment('#run-controls', 'outer', runControls));
    await follow(AgentDoc, fragment('#choices', 'replace', choices));
  } catch (e) { if (!res.destroyed) res.destroy(); if (!stopped.signal.aborted) console.error(e.message); }
}
async function readInput(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    if ((size += chunk.length) > 100_000) throw Object.assign(Error('Input too large'),{status:413});
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(Error('Invalid JSON'),{status:400}); }
}
let closing = false;
const server = createServer(async (req, res) => {
  const send = (status, type, body) => { res.writeHead(status,{'Content-Type':type}); res.end(body); };
  const text = (code,msg) => send(code,'text/plain; charset=utf-8',msg);
  const redirect = id => { res.writeHead(303,{Location:`/c/${id}`}); res.end(); };
  res.setHeader('Cache-Control','no-store'); res.setHeader('X-Content-Type-Options','nosniff'); res.setHeader('Referrer-Policy','no-referrer');
  try {
    if (closing) return text(503,'Server closing');
    const {host,origin} = req.headers, port = server.address().port;
    if (![`127.0.0.1:${port}`,`localhost:${port}`].includes(host) || (origin && origin !== `http://${host}`)) return text(403,'Local only');
    const url = new URL(req.url, `http://${host}`);
    if (req.method === 'GET' && url.pathname === '/') {
      if (url.searchParams.has('session')) return text(400,'Old Pi session URLs are not Durable conversation IDs. Open / for the root conversation.');
      return redirect(root.id);
    }
    if (req.method === 'POST' && url.pathname === '/conversations') {
      if (origin !== `http://${host}`) return text(403,'Expected same-origin form');
      return redirect((await harness.createConversation({ownership:{kind:'ownerless'},agent},ctx)).id);
    }
    const route = /^\/c\/([1-9]\d*)(?:\/(events|turn))?$/.exec(url.pathname);
    if (!route || !positive(route[1])) return text(404,'Not found');
    const conversation = await harness.conversation(Number(route[1]),ctx);
    if (!conversation) return text(404,'Unknown conversation');
    if (req.method === 'GET' && !route[2]) {
      const nonce = randomBytes(24).toString('hex');
      res.setHeader('Content-Security-Policy',frameCsp(nonce));
      let body;
      if (url.searchParams.has('entry')) {
        const raw = url.searchParams.get('entry');
        if (!positive(raw)) return text(400,'Expected a positive entry ID');
        const entry = Number(raw), found = await conversation.entries({minEntryId:entry,maxEntryId:entry},1,undefined,ctx);
        if (found.items[0]?.kind !== 'main.html') return text(404,'Not a main.html entry in this conversation');
        const doc = await harness.snapshotAsOf(Html,conversation.id,entry,ctx);
        if (doc?.entryId !== entry) return text(404,'No HTML at this entry');
        body = shell(`<body><main>${iframe(doc,nonce)}</main><form><a href="?history">← History</a> · Entry ${entry} (read only) · <a href="/c/${conversation.id}">Conversation</a></form></body>`,nonce);
      } else if (url.searchParams.has('history')) {
        const before = url.searchParams.get('before');
        if (before !== null && !positive(before)) return text(400,'Invalid history position');
        body = await history(conversation, Number(before), nonce);
      } else body = await page(conversation,nonce);
      return send(200,'text/html; charset=utf-8',body);
    }
    if (req.method === 'GET' && route[2] === 'events') {
      const nonce = req.headers['x-frame-nonce'];
      if (typeof nonce !== 'string' || !noncePattern.test(nonce) || req.headers['datastar-request'] !== 'true') return text(400,'Expected page event stream');
      return await events(res,conversation,nonce);
    }
    if (req.method !== 'POST' || route[2] !== 'turn') return text(404,'Not found');
    if (req.headers['datastar-request'] !== 'true' || req.headers['content-type']?.split(';')[0] !== 'application/json') return text(415,'Expected Datastar JSON');
    const input = await readInput(req);
    if (!input || typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 16000 || !uuid.test(input.requestId))
      return text(400,'Expected a request ID and a prompt of up to 16,000 characters.');
    const draft = {type:'input',content:input.prompt.trim(),requestId:input.requestId,whenBusy:'reject'};
    if (input.model === undefined && input.effort === undefined) {
      // The usual path: no app or configuration write accompanies Send.
      await conversation.submit(draft,ctx);
    } else {
      const selected = catalog.find(m => key(m) === input.model);
      if (!selected || !getSupportedThinkingLevels(selected).includes(input.effort)) return text(400,'Choose a supported model and effort.');
      // Persist changed pi.agent choices with admission, never on a rejected or duplicate Send.
      await conversation.commit(async tx => {
        if (await tx.submissionByRequest(conversation.id,draft.requestId)) return;
        await configure(tx,conversation.id,{model:{provider:selected.provider,modelId:selected.id},thinkingLevel:input.effort});
        await conversation.admit(tx,draft);
      },ctx);
    }
    res.writeHead(204); res.end();
  } catch (e) {
    if (res.headersSent) { res.destroy(); return; }
    if (e instanceof ConversationBusy) return text(409,'The conversation is still working.');
    if (!e.status) console.error('New Hope:',e.message);
    return text(e.status || 500,e.status ? e.message : 'Request failed; see server log.');
  }
});
server.listen(Number(process.env.PORT ?? 3000),'127.0.0.1',() => console.log(`New Hope → http://127.0.0.1:${server.address().port}/c/${root.id}\nSQLite: ${dbPath}`));
async function shutdown() {
  if (closing) return; closing = true;
  for (const res of streams) res.end();
  await new Promise(resolve => server.close(resolve));
  try { await harness.close(ctx); await models.settleCredentialWrites(); } finally { owner.close(); }
}
for (const sig of ['SIGINT','SIGTERM']) process.once(sig,() => shutdown().catch(e => { console.error(e); process.exitCode = 1; }));
