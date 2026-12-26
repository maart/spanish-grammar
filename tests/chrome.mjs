// Real Chrome over a CDP pipe; importing this module does not launch it.
import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Callers remove this disposable profile in finally, after stopChrome().
export const profile = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'spanish-tests-'));
let chrome;
let sequence = 0, buffer = '', stderr = '';
const pending = new Map();
function rejectPending(error) {
  for (const request of pending.values()) request.reject(error);
  pending.clear();
}
export function launchChrome() {
  if (chrome && chrome.exitCode === null && chrome.signalCode === null && chrome.pid) throw Error('Chrome is already running');
  buffer = ''; stderr = '';
  chrome = spawn(process.env.CHROME_PATH || (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome'), [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
    `--user-data-dir=${profile}`, '--remote-debugging-pipe', 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  chrome.stderr.on('data', chunk => { stderr += chunk; });
  chrome.on('error', rejectPending);
  chrome.on('exit', (code, signal) => rejectPending(new Error(`Chrome exited (${code ?? signal})\n${stderr.slice(-2000)}`)));
  chrome.stdio[3].on('error', rejectPending);
  chrome.stdio[4].setEncoding('utf8');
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
export async function stopChrome() {
  if (!chrome?.pid || chrome.exitCode !== null || chrome.signalCode !== null) return;
  const exited = new Promise(resolve => chrome.once('exit', resolve));
  const killTimer = setTimeout(() => chrome.kill('SIGKILL'), 5000);
  // Let Chrome flush its storage before restarting the same profile. SIGTERM can
  // leave the disk cache several transactions behind on Linux.
  try {
    await cdp('Browser.close').catch(error => {
      if (chrome.exitCode === null && chrome.signalCode === null) throw error;
    });
    await exited;
    if (chrome.signalCode || chrome.exitCode !== 0) throw Error(`Chrome shutdown: ${chrome.signalCode ?? chrome.exitCode}`);
  } finally { clearTimeout(killTimer); }
}
export function cdp(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    if (!chrome?.pid || chrome.exitCode !== null || chrome.signalCode !== null) return reject(new Error('Chrome is not running; call launchChrome() first'));
    const id = ++sequence;
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}\n${stderr.slice(-2000)}`)); }, 15000);
    pending.set(id, { resolve: value => { clearTimeout(timeout); resolve(value); }, reject: error => { clearTimeout(timeout); reject(error); } });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
}
export async function evaluate(tab, expression) {
  const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, tab.sessionId);
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
export async function wait(tab, expression) {
  for (let i = 0; i < 150; i++) {
    if (await evaluate(tab, expression)) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out: ${expression}`);
}
export async function open(url) {
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  const tab = { targetId, sessionId };
  await cdp('Page.enable', {}, sessionId);
  await cdp('Page.navigate', { url }, sessionId);
  await wait(tab, `document.readyState === 'complete' && typeof openTextbookLesson === 'function'`);
  return tab;
}
// Only for disposable browser profiles: clear both the UI cache and the shared snapshot.
export async function clearStorage(tab) {
  await evaluate(tab, `new Promise((resolve, reject) => {
    localStorage.clear();
    const request = indexedDB.deleteDatabase('msg:textbook-progress');
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(Error('snapshot database connection leaked'));
  })`);
}
export async function reload(tab) {
  await evaluate(tab, 'window.__tabsReloadMarker = true');
  await cdp('Page.reload', {}, tab.sessionId);
  await wait(tab, `window.__tabsReloadMarker !== true && document.readyState === 'complete' && typeof openTextbookLesson === 'function'`);
}
