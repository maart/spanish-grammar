#!/usr/bin/env node
// Real Chrome, isolated profile, CDP pipe; no npm dependencies.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';

const htmlPath = resolve('spanish-grammar.html');
const profile = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'spanish-tabs-'));
let chrome;
let sequence = 0, buffer = '', stderr = '';
const pending = new Map();
function launchChrome() {
  buffer = ''; stderr = '';
  chrome = spawn(process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
    `--user-data-dir=${profile}`, '--remote-debugging-pipe', 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  chrome.stderr.on('data', chunk => { stderr += chunk; });
  chrome.on('error', error => { for (const { reject } of pending.values()) reject(error); });
  chrome.stdio[4].on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      if (!message.id) continue;
      const request = pending.get(message.id);
      if (!request) continue;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(JSON.stringify(message.error)));
      else request.resolve(message.result);
    }
  });
}
async function stopChrome() {
  if (!chrome.pid || chrome.exitCode !== null || chrome.signalCode !== null) return;
  const exited = new Promise(resolve => chrome.once('exit', resolve));
  chrome.kill('SIGTERM'); await exited;
}
launchChrome();
function cdp(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}\n${stderr.slice(-2000)}`)); }, 15000);
    pending.set(id, { resolve: value => { clearTimeout(timeout); resolve(value); }, reject: error => { clearTimeout(timeout); reject(error); } });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
}
async function evaluate(tab, expression) {
  const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, tab.sessionId);
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function wait(tab, expression) {
  for (let i = 0; i < 150; i++) {
    if (await evaluate(tab, expression)) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out: ${expression}`);
}
async function open(url) {
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  const tab = { targetId, sessionId };
  await cdp('Page.enable', {}, sessionId);
  await cdp('Page.navigate', { url }, sessionId);
  await wait(tab, `document.readyState === 'complete' && typeof openTextbookLesson === 'function'`);
  return tab;
}
async function reload(tab) {
  await evaluate(tab, 'window.__tabsReloadMarker = true');
  await cdp('Page.reload', {}, tab.sessionId);
  await wait(tab, `window.__tabsReloadMarker !== true && document.readyState === 'complete' && typeof openTextbookLesson === 'function'`);
}
async function prepare(tab, lesson) {
  await evaluate(tab, `openTextbookLesson(${lesson}); Array.from(document.querySelectorAll('[data-textbook-toggle]'), el => el.dataset.textbookToggle).forEach(id => document.querySelector('[data-textbook-toggle="' + id + '"]').click());`);
}
function typeExpression(key, answer) {
  return `(() => { const el = document.querySelector('[data-textbook-answer="${key}"]'); if (!el) throw Error('missing input ${key}'); el.focus(); el.value = ${JSON.stringify(answer)}; el.setSelectionRange(el.value.length, el.value.length); el.dispatchEvent(new Event('input', {bubbles:true})); })()`;
}
async function input(tab, lesson, key, answer) {
  await prepare(tab, lesson);
  await evaluate(tab, typeExpression(key, answer));
}
async function followupRegressions(a, b) {
  for (const [writer, stale] of [[a, b], [b, a]]) {
    await fresh(a, b);
    await input(writer, 1, '1.2:0', 'wrong'); await check(writer, '1.2');
    await reload(stale);
    await prepare(writer, 1);
    await evaluate(writer, 'window.confirm = () => true; document.querySelector("[data-textbook-retry]").click()'); await settle(writer);
    await input(stale, 1, '1.2:0', 'resurrect'); await settle(stale);
    const removed = (await drafts(stale))[0];
    assert.ok(removed);
    await evaluate(stale, `(async () => { const draft = textbookDrafts()[0]; await commitTextbookChange(draft.id, draft.value, true); })()`);
    assert.deepEqual(field(await progress(stale), 1, '1.2:0'), [null, null, 1], 'force must not resurrect a retried field');
    await input(stale, 1, '1.2:1', 'jefa'); await settle(stale);
    assert.deepEqual(field(await progress(stale), 1, '1.2:1'), ['jefa', null, 0], 'field barrier does not block unrelated question');
  }
  console.log('PASS retry field barrier blocks force, not other fields (both tab orders)');

  for (const [writer, stale] of [[a, b], [b, a]]) {
    await fresh(a, b);
    await input(writer, 1, '1.2:0', 'señora'); await check(writer, '1.2');
    await prepare(stale, 1);
    for (let length = 1; length <= 'borrador'.length; length++) {
      await evaluate(stale, typeExpression('1.2:0', 'borrador'.slice(0, length))); await settle(stale);
      assert.equal((await drafts(stale)).length, 1, 'one latest draft, not one draft per letter');
      assert.equal((await drafts(stale))[0].value.after[0], 'borrador'.slice(0, length));
    }
    await evaluate(stale, ['rapid', 'rapid input', 'rapid final'].map(value => typeExpression('1.2:0', value)).join(';')); await settle(stale);
    assert.equal((await drafts(stale)).length, 1);
    assert.equal((await drafts(stale))[0].value.after[0], 'rapid final');
    await resolveSaved(stale);
    assert.deepEqual(field(await progress(stale), 1, '1.2:0'), ['señora', true, 1]);
    await input(stale, 1, '1.2:0', 'otra'); await settle(stale);
    assert.deepEqual(field(await progress(stale), 1, '1.2:0'), ['otra', null, 1]);
    await check(stale, '1.2');
    assert.deepEqual(field(await progress(stale), 1, '1.2:0'), ['otra', false, 2]);
  }
  console.log('PASS character-by-character conflict + accept saved + next edit/check (both orders)');

  for (const [writer, stale] of [[a, b], [b, a]]) for (const kind of ['retry', 'reset', 'import']) for (const conflictBefore of [true, false]) {
    await fresh(a, b);
    await input(writer, 1, '1.2:0', 'wrong'); await check(writer, '1.2');
    await reload(stale);
    if (conflictBefore) {
      await input(writer, 1, '1.2:0', 'new wrong'); await check(writer, '1.2');
      await input(stale, 1, '1.2:0', 'draft before'); await settle(stale);
      assert.equal((await drafts(stale)).length, 1);
    }
    if (kind === 'import') {
      await importBackup(writer, {format:'spanish-grammar-backup',version:1,data:{'msg:textbookProgress':JSON.stringify({version:2,lessons:{1:{answers:{'1.2:0':'señora'},checked:{'1.2:0':{correct:true}},attempts:{'1.2:0':4}}}})}});
    } else {
      await prepare(writer, 1);
      await evaluate(writer, `window.confirm = () => true; document.querySelector('[data-textbook-${kind}]').click()`); await settle(writer);
    }
    if (!conflictBefore) { await input(stale, 1, '1.2:0', 'draft after'); await settle(stale); }
    await wait(stale, `document.querySelector('[data-textbook-resolution="draft"]')?.disabled === true`);
    const expected = kind === 'import' ? ['señora', true, 4] : [null, null, kind === 'reset' ? 0 : conflictBefore ? 2 : 1];
    assert.deepEqual(field(await progress(stale), 1, '1.2:0'), expected);
    await resolveSaved(stale);
    assert.equal((await drafts(stale)).length, 0);
    await input(stale, 1, '1.2:0', 'señora'); await settle(stale);
    assert.deepEqual(field(await progress(stale), 1, '1.2:0'), ['señora', null, expected[2]]);
    await check(stale, '1.2');
    assert.deepEqual(field(await progress(stale), 1, '1.2:0'), ['señora', true, expected[2] + 1]);
  }
  console.log('PASS accept saved after retry/reset/import, conflicts before/after, both tab orders');

  await fresh(a, b);
  await input(a, 1, '1.2:0', 'señora'); await input(a, 1, '1.2:1', 'jefa'); await check(a, '1.2');
  await input(b, 1, '1.2:0', 'draft zero'); await input(b, 1, '1.2:1', 'draft one'); await settle(b);
  assert.equal((await drafts(b)).length, 2);
  await evaluate(b, `(() => { const draft = textbookDrafts().find(item => item.value.key === '1.2:0'); document.querySelector('[data-textbook-resolve="' + draft.id + '"][data-textbook-resolution="saved"]').click(); })()`); await settle(b);
  assert.equal((await drafts(b)).length, 1);
  await input(b, 1, '1.2:0', 'changed after accepting'); await settle(b);
  assert.deepEqual(field(await progress(b), 1, '1.2:0'), ['changed after accepting', null, 1], 'accept one field while another draft remains');
  assert.equal((await drafts(b)).length, 1, 'other field draft remains intact');
  console.log('PASS accept one field without losing another unresolved draft');

  await fresh(a, b);
  await evaluate(a, 'Object.defineProperty(navigator, "locks", {value:undefined, configurable:true}); Object.defineProperty(crypto, "randomUUID", {value:undefined, configurable:true})');
  await input(a, 1, '1.2:0', 'insecure draft'); await settle(a);
  assert.equal((await drafts(a)).length, 1);
  assert.equal((await drafts(a))[0].value.after[0], 'insecure draft');
  await reload(a);
  assert.equal((await drafts(a))[0].value.after[0], 'insecure draft');
  console.log('PASS getRandomValues fallback without Web Locks or randomUUID');
  await fresh(a, b);
}
async function resolveSaved(tab) {
  await evaluate(tab, `document.querySelector('[data-textbook-resolution="saved"]').click()`); await settle(tab);
  await prepare(tab, 1);
}
async function fresh(a, b) {
  await settle(a); await settle(b);
  await evaluate(a, 'localStorage.clear()'); await reload(a); await reload(b);
}
async function check(tab, exercise) {
  await evaluate(tab, `document.querySelector('[data-textbook-check="${exercise}"]').click()`); await settle(tab);
  await new Promise(resolve => setTimeout(resolve, 80));
}
async function importBackup(tab, backup) {
  await evaluate(tab, `window.__tabsReloadMarker = true; window.confirm = () => true; window.alert = message => { throw Error(message); }; void importProgress({text: async () => ${JSON.stringify(JSON.stringify(backup))}})`);
  await wait(tab, `window.__tabsReloadMarker !== true && document.readyState === 'complete' && typeof openTextbookLesson === 'function'`);
}
async function drafts(tab) { await settle(tab); return evaluate(tab, 'textbookDrafts()'); }
function field(saved, lesson, key) {
  const entry = saved.lessons[lesson];
  return [entry?.answers[key] ?? null, entry?.checked[key]?.correct ?? null, entry?.attempts[key] ?? 0];
}
async function settle(tab) { await evaluate(tab, `typeof textbookWriteQueue === 'undefined' ? Promise.resolve() : textbookWriteQueue`); }
async function backup(tab) {
  return evaluate(tab, `(async () => { URL.createObjectURL = blob => { window.__testBackupBlob = blob; return 'blob:test'; }; HTMLAnchorElement.prototype.click = () => {}; await exportProgress(); return JSON.parse(await window.__testBackupBlob.text()); })()`);
}
async function progress(tab) { await settle(tab); return evaluate(tab, 'readTextbookProgress()'); }
const html = await readFile(htmlPath);
const server = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const modes = [pathToFileURL(htmlPath).href, `http://localhost:${server.address().port}/spanish-grammar.html`];
try {
  console.log('Chrome:', (await cdp('Browser.getVersion')).product);
  for (const url of modes) {
    const a = await open(url);
    await evaluate(a, 'localStorage.clear()'); await reload(a);
    const b = await open(url);
    await input(a, 1, '1.2:0', 'guardado'); await settle(a);
    await input(b, 1, '1.2:0', 'antes'); await settle(b);
    const oldBackup = await backup(b);
    await evaluate(b, typeExpression('1.2:0', 'después')); await settle(b);
    await importBackup(b, oldBackup);
    assert.deepEqual((await drafts(b)).map(d => d.value.after[0]).sort(), ['antes', 'después']);
    await importBackup(b, oldBackup);
    assert.equal((await drafts(b)).length, 2, 'reimport must not duplicate drafts');
    await fresh(a, b);
    await followupRegressions(a, b);
    console.log(new URL(url).protocol, 'Web Locks:', await evaluate(a, 'Boolean(navigator.locks?.request)'));
    await input(a, 1, '1.2:0', 'primero'); await settle(a);
    await input(b, 2, '2.2:0', 'segundo'); await settle(b);
    let saved = await progress(a);
    assert.equal(saved.lessons[1]?.answers['1.2:0'], 'primero', 'first answer survives stale second tab');
    assert.equal(saved.lessons[2]?.answers['2.2:0'], 'segundo');
    await reload(a); await reload(b);
    saved = await progress(a);
    assert.equal(saved.lessons[1].answers['1.2:0'], 'primero');
    assert.equal(saved.lessons[2].answers['2.2:0'], 'segundo');
    console.log('PASS independent lessons + reload');

    for (const [first, second] of [[a, b], [b, a]]) {
      await fresh(a, b);
      await input(first, 1, '1.2:0', 'señora'); await settle(first);
      await input(second, 1, '1.2:1', 'jefa'); await settle(second);
      saved = await progress(a);
      assert.deepEqual(field(saved, 1, '1.2:0'), ['señora', null, 0]);
      assert.deepEqual(field(saved, 1, '1.2:1'), ['jefa', null, 0]);
    }
    console.log('PASS independent questions, both tab orders');

    await fresh(a, b);
    await input(a, 1, '1.2:0', 'señora'); await check(a, '1.2');
    assert.deepEqual(field(await progress(a), 1, '1.2:0'), ['señora', true, 1]);
    await evaluate(a, typeExpression('1.2:0', 'otra'));
    await settle(a);
    assert.deepEqual(field(await progress(a), 1, '1.2:0'), ['otra', null, 1]);
    assert.deepEqual(await evaluate(a, `({value:document.activeElement.value, start:document.activeElement.selectionStart, key:document.activeElement.dataset.textbookAnswer})`), {value:'otra',start:4,key:'1.2:0'});
    await check(a, '1.2');
    assert.deepEqual(field(await progress(a), 1, '1.2:0'), ['otra', false, 2]);
    console.log('PASS editing clears result, retains attempts + focus/caret');

    await fresh(a, b);
    await prepare(a, 1);
    await evaluate(a, `document.querySelector('[data-textbook-choice="1.1:0"][data-textbook-value="F"]').click()`);
    await check(a, '1.1');
    assert.deepEqual(field(await progress(a), 1, '1.1:0'), ['F', true, 1]);
    await evaluate(a, `document.querySelector('[data-textbook-choice="1.1:0"][data-textbook-value="M"]').click()`); await settle(a);
    assert.deepEqual(field(await progress(a), 1, '1.1:0'), ['M', null, 1]);
    await check(a, '1.1');
    assert.deepEqual(field(await progress(a), 1, '1.1:0'), ['M', false, 2]);
    console.log('PASS choice input + recheck preserve answer/result/attempts consistency');

    await fresh(a, b);
    await prepare(a, 1); await prepare(b, 1);
    await Promise.all([evaluate(a, typeExpression('1.2:0', 'señora')), evaluate(b, typeExpression('1.2:1', 'jefa'))]);
    await settle(a); await settle(b);
    assert.deepEqual(field(await progress(a), 1, '1.2:0'), ['señora', null, 0]);
    assert.deepEqual(field(await progress(a), 1, '1.2:1'), ['jefa', null, 0]);
    console.log('PASS simultaneous independent writes');
    // Repeat on untouched fields: the lock must protect a snapshot read, not only its write.
    for (let index = 2; index < 12; index += 2) {
      await Promise.all([evaluate(a, typeExpression(`1.2:${index}`, `left-${index}`)), evaluate(b, typeExpression(`1.2:${index + 1}`, `right-${index + 1}`))]);
      await settle(a); await settle(b);
    }
    await reload(a);
    saved = await progress(a);
    for (let index = 2; index < 12; index += 2) {
      assert.deepEqual(field(saved, 1, `1.2:${index}`), [`left-${index}`, null, 0]);
      assert.deepEqual(field(saved, 1, `1.2:${index + 1}`), [`right-${index + 1}`, null, 0]);
    }
    console.log('PASS repeated simultaneous writes + reload');

    await fresh(a, b);
    await prepare(a, 1); await prepare(b, 1);
    await Promise.all([evaluate(a, typeExpression('1.2:0', 'señora')), evaluate(b, typeExpression('1.2:0', 'borrador'))]);
    await settle(a); await settle(b);
    const conflicts = await drafts(a);
    assert.equal(conflicts.length, 1, 'one loser survives as draft');
    const winner = field(await progress(a), 1, '1.2:0')[0];
    const loser = conflicts[0].value.after[0];
    assert.notEqual(winner, loser);
    await wait(b, '!document.querySelector("#textbookSyncNotice").hidden');
    await reload(a); await reload(b);
    assert.equal((await drafts(a))[0].value.after[0], loser);
    await evaluate(a, `document.querySelector('[data-textbook-resolution="draft"]').click()`); await settle(a);
    assert.deepEqual(field(await progress(a), 1, '1.2:0'), [loser, null, 0]);
    assert.equal((await drafts(a)).length, 0);
    console.log('PASS same-field conflict survives reload + explicit draft choice');

    await fresh(a, b);
    await input(a, 1, '1.2:0', 'wrong'); await check(a, '1.2');
    await input(a, 1, '1.2:1', 'jefa'); await check(a, '1.2');
    await reload(b);
    await prepare(a, 1);
    await evaluate(a, 'window.confirm = () => true; document.querySelector("[data-textbook-retry]").click()'); await settle(a);
    saved = await progress(a);
    assert.deepEqual(field(saved, 1, '1.2:0'), [null, null, 2]);
    assert.deepEqual(field(saved, 1, '1.2:1'), ['jefa', true, 1]);
    await input(b, 1, '1.2:0', 'obsolete'); await settle(b);
    assert.deepEqual(field(await progress(a), 1, '1.2:0'), [null, null, 2]);
    assert.equal((await drafts(b)).length, 1);
    console.log('PASS retry wrong answers cannot be undone by stale edit');

    await fresh(a, b);
    await input(a, 1, '1.2:0', 'señora'); await check(a, '1.2'); await reload(b);
    await evaluate(a, 'window.confirm = () => true; document.querySelector("[data-textbook-reset]").click()'); await settle(a);
    await input(b, 1, '1.2:1', 'jefa'); await settle(b);
    assert.deepEqual(field(await progress(a), 1, '1.2:0'), [null, null, 0]);
    assert.deepEqual(field(await progress(a), 1, '1.2:1'), [null, null, 0]);
    assert.equal((await drafts(b)).length, 1);
    await reload(b);
    assert.equal(await evaluate(b, 'document.querySelector("[data-textbook-resolution=draft]").disabled'), true, 'reset barrier cannot be overridden by stale draft');
    console.log('PASS reset barrier + retained draft');

    await fresh(a, b);
    await input(a, 1, '1.2:0', 'señora'); await check(a, '1.2');
    await input(b, 2, '2.2:0', 'la gata'); await settle(b);
    assert.deepEqual(field(await progress(b), 2, '2.2:0'), ['la gata', null, 0], JSON.stringify(await drafts(b)));
    const exported = await backup(a);
    assert.deepEqual(field(JSON.parse(exported.data['msg:textbookProgress']), 2, '2.2:0'), ['la gata', null, 0], 'export sees other tab before import');
    assert.deepEqual(field(JSON.parse(exported.data['msg:textbookProgress']), 1, '1.2:0'), ['señora', true, 1]);
    await importBackup(a, exported);
    await input(b, 2, '2.2:1', 'stale after import'); await settle(b);
    saved = await progress(a);
    assert.deepEqual(field(saved, 1, '1.2:0'), ['señora', true, 1]);
    assert.deepEqual(field(saved, 2, '2.2:0'), ['la gata', null, 0]);
    assert.deepEqual(field(saved, 2, '2.2:1'), [null, null, 0]);
    assert.equal((await drafts(b)).length, 1, JSON.stringify(await drafts(b)));
    await importBackup(a, {format:'spanish-grammar-backup',version:1,data:{'msg:textbookProgress':JSON.stringify({version:1,lessons:{1:{answers:{'1.2:0':'legacy'},checked:{'1.2:0':{correct:false}},attempts:{'1.2:0':3}}}})}});
    assert.deepEqual(field(await progress(a), 1, '1.2:0'), ['legacy', false, 3]);
    assert.equal((await drafts(a)).length, 1, 'import preserves unresolved draft');
    console.log('PASS export/import + stale tab barrier + old JSON');

    await fresh(a, b);
    await evaluate(a, `Storage.prototype.setItem = function() { throw new DOMException('blocked', 'QuotaExceededError'); }`);
    await input(a, 1, '1.2:0', 'memory only'); await settle(a);
    assert.equal(await evaluate(a, '!document.querySelector("#storageNotice").hidden'), true);
    const failureBackup = await evaluate(a, 'progressBackup()');
    assert.equal(Object.keys(failureBackup.data).filter(key => key.startsWith('msg:textbookDraft:')).length, 1);
    assert.equal(await evaluate(b, 'localStorage.getItem("msg:textbookProgress")'), null);
    console.log('PASS storage failure: visible notice, draft export, shared data intact');

    await fresh(a, b);
    await evaluate(a, 'Object.defineProperty(navigator, "locks", {value:undefined, configurable:true})');
    await input(a, 1, '1.2:0', 'without locks'); await settle(a);
    assert.equal(await evaluate(b, 'localStorage.getItem("msg:textbookProgress")'), null);
    assert.equal((await drafts(a))[0].value.after[0], 'without locks');
    assert.equal(await evaluate(a, '!document.querySelector("#textbookSyncNotice").hidden'), true);
    await reload(a);
    assert.equal((await drafts(a))[0].value.after[0], 'without locks');
    console.log('PASS no Web Locks: separate durable draft, no unsafe snapshot overwrite');

    await fresh(a, b);
    await evaluate(a, 'state.cards = ["ser"]; persist("cards")');
    await evaluate(b, 'state.cards = ["estar"]; persist("cards")');
    assert.deepEqual(await evaluate(b, 'JSON.parse(localStorage.getItem("msg:cards"))'), ['estar']);
    await evaluate(a, 'state.learningChecks = {A1:{passed:true}}; persist("learningChecks")');
    await evaluate(b, 'state.learningChecks = {A2:{passed:true}}; persist("learningChecks")');
    assert.deepEqual(Object.keys(await evaluate(b, 'JSON.parse(localStorage.getItem("msg:learningLevelChecks"))')), ['A2']);
    console.log('KNOWN RISK (outside 01.1): favorites and level checks still replace stale snapshots');
    await fresh(a, b);
    await input(a, 1, '1.2:0', 'señora'); await check(a, '1.2');
    await input(b, 2, '2.2:0', 'la gata'); await settle(b);
    const restartBackup = await backup(a);
    await stopChrome(); launchChrome();
    const restarted = await open(url);
    saved = await progress(restarted);
    assert.deepEqual(field(saved, 1, '1.2:0'), ['señora', true, 1]);
    assert.deepEqual(field(saved, 2, '2.2:0'), ['la gata', null, 0]);
    await evaluate(restarted, 'localStorage.clear()'); await reload(restarted);
    await importBackup(restarted, restartBackup);
    saved = await progress(restarted);
    assert.deepEqual(field(saved, 1, '1.2:0'), ['señora', true, 1]);
    assert.deepEqual(field(saved, 2, '2.2:0'), ['la gata', null, 0]);
    console.log('PASS real Chrome restart + JSON transfer into empty storage');
    await evaluate(restarted, 'localStorage.clear()');
    await cdp('Target.closeTarget', { targetId: restarted.targetId });
  }
} finally {
  await new Promise(resolve => server.close(resolve));
  await stopChrome();
  await rm(profile, { recursive: true, force: true });
}
