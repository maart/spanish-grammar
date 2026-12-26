#!/usr/bin/env node
// UI journeys in real Chrome, using only a disposable file:// profile.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchChrome, stopChrome, open, evaluate, cdp, wait, reload, clearStorage, profile } from './chrome.mjs';

async function click(tab, selector) {
  await wait(tab, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el && !el.disabled && el.getClientRects().length; })()`);
  await evaluate(tab, `document.querySelector(${JSON.stringify(selector)}).click()`);
  await evaluate(tab, 'textbookWriteQueue');
}
async function input(tab, selector, value) {
  await wait(tab, `Boolean(document.querySelector(${JSON.stringify(selector)}))`);
  await evaluate(tab, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.focus(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
}
async function view(tab, name) {
  const selector = `.tab[data-view="${name}"]`;
  if (await evaluate(tab, `Boolean(document.querySelector(${JSON.stringify(selector)})?.getClientRects().length)`)) await click(tab, selector);
  else {
    await click(tab, '#tabMoreButton');
    await click(tab, `[data-more-view="${name}"]`);
  }
}
async function lesson(tab) {
  await view(tab, 'textbook');
  if (!await evaluate(tab, `Boolean(document.querySelector('[data-textbook-toggle="1.2"]'))`)) {
    await click(tab, '[data-textbook-groups="open"]');
    await click(tab, '.textbook-catalog [data-textbook-open="1"]');
  }
  if (await evaluate(tab, `document.querySelector('[data-textbook-toggle="1.2"]').getAttribute('aria-expanded') === 'false'`)) await click(tab, '[data-textbook-toggle="1.2"]');
}
async function answerState(tab) {
  return evaluate(tab, `(() => { const el = document.querySelector('[data-textbook-question="1.2:0"]'); return {answer:el.querySelector('input').value, correct:el.classList.contains('is-correct'), wrong:el.classList.contains('is-wrong'), feedback:el.querySelector('.textbook-feedback')?.textContent || ''}; })()`);
}
async function levelSnapshot(tab) {
  return evaluate(tab, `Array.from(document.querySelectorAll('[data-check-question]'), el => ({prompt:el.querySelector('.textbook-prompt').textContent, value:el.querySelector('input')?.value ?? el.querySelector('[aria-pressed="true"]')?.dataset.checkValue ?? ''}))`);
}
async function download(tab) {
  const dir = join(profile, 'downloads');
  await mkdir(dir);
  await cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir });
  await click(tab, '#exportProgressButton');
  for (let i = 0; i < 150; i++) {
    const files = (await readdir(dir)).filter(name => name.endsWith('.json'));
    if (files.length) {
      assert.equal(files.length, 1);
      const path = join(dir, files[0]);
      const backup = JSON.parse(await readFile(path, 'utf8'));
      assert.equal(backup.format, 'spanish-grammar-backup');
      assert.equal(backup.version, 1);
      return { path, backup };
    }
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw Error('Export did not download a JSON file');
}
async function importFile(tab, path) {
  // Accept the destructive confirmation only in this throwaway profile.
  await evaluate(tab, `window.confirm = () => true; window.__tabsReloadMarker = true`);
  await cdp('Page.setInterceptFileChooserDialog', { enabled: true }, tab.sessionId);
  await click(tab, '#importProgressButton');
  const { root } = await cdp('DOM.getDocument', {}, tab.sessionId);
  const { nodeId } = await cdp('DOM.querySelector', { nodeId: root.nodeId, selector: '#importProgressInput' }, tab.sessionId);
  await cdp('DOM.setFileInputFiles', { nodeId, files: [path] }, tab.sessionId);
  await wait(tab, `window.__tabsReloadMarker !== true && document.readyState === 'complete' && typeof openTextbookLesson === 'function'`);
}

try {
  launchChrome();
  console.log('Chrome:', (await cdp('Browser.getVersion')).product);
  const tab = await open(pathToFileURL(resolve('spanish-grammar.html')).href);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, tab.sessionId);

  assert.match(await evaluate(tab, `document.querySelector('label[for="searchInput"]').textContent`), /шпаргалк.*урок/i);
  // Local catalog filters must neither hide global matches nor be reset by them.
  await view(tab, 'tables');
  await input(tab, '#tableSearchInput', 'local-no-results');
  await evaluate(tab, `(() => { const el = document.querySelector('[data-table-level]'); el.value = 'b2'; el.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await view(tab, 'textbook');
  await click(tab, '[data-textbook-level="a1"]');
  await view(tab, 'verbs');
  // Exact destinations and both return paths, also at phone width.
  for (const width of [1280, 390]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false }, tab.sessionId);
    for (const [query, selector, destination] of [
      ['fui', '[data-verb-pick="ir"]', '.verb-card h2'],
      ['por para', '[data-search-table]', '.table-card h2'],
      ['125', '[data-search-lesson="125"]', '.textbook-lesson-heading h2'],
    ]) {
      for (const browserBack of [false, true]) {
        await view(tab, 'verbs');
        await input(tab, '#searchInput', query);
        const result = '#verbSearchResults ' + selector;
        await wait(tab, `Boolean(document.querySelector(${JSON.stringify(result)}))`);
        await evaluate(tab, `document.querySelector(${JSON.stringify(result)}).scrollIntoView({block:'center', behavior:'instant'})`);
        const scroll = await evaluate(tab, 'window.scrollY');
        const title = await evaluate(tab, `document.querySelector(${JSON.stringify(result)}).textContent.trim()`);
        await click(tab, result);
        await wait(tab, `Boolean(document.querySelector(${JSON.stringify(destination)}))`);
        if (query === 'por para') assert.equal(await evaluate(tab, `document.querySelector(${JSON.stringify(destination)}).textContent.trim()`), title, 'exact selected table opens');
        if (query === '125') assert.match(await evaluate(tab, `document.querySelector(${JSON.stringify(destination)}).textContent`), /125/);
        await wait(tab, `Boolean(document.querySelector('[data-search-return]'))`);
        if (browserBack) await evaluate(tab, 'history.back()');
        else await click(tab, '[data-search-return]');
        await wait(tab, `document.querySelector('#searchInput')?.value === ${JSON.stringify(query)} && document.activeElement?.matches(${JSON.stringify(result)})`);
        assert.ok(Math.abs((await evaluate(tab, 'window.scrollY')) - scroll) <= 2, 'return restores exact scroll');
        assert.equal(await evaluate(tab, 'document.documentElement.scrollWidth <= innerWidth'), true, 'search fits viewport');
      }
    }
    const savedScroll = await evaluate(tab, 'window.scrollY');
    await view(tab, 'tables');
    assert.equal(await evaluate(tab, `Boolean(document.querySelector('[data-search-return]'))`), false, 'ordinary navigation has no search return');
    await evaluate(tab, 'history.back()');
    await wait(tab, `location.hash === '#verbs' && Boolean(document.querySelector('#searchInput'))`);
    assert.equal(await evaluate(tab, `document.querySelector('#searchInput').value`), '125', 'Back after switching tabs restores search');
    await wait(tab, `document.activeElement?.matches('[data-search-lesson="125"]') && Math.abs(scrollY - ${savedScroll}) <= 2`);
    await view(tab, 'verbs');
    assert.equal(await evaluate(tab, `document.querySelector('#searchInput').value`), '', 'ordinary verbs navigation remains empty');
    await input(tab, '#searchInput', 'zzzzzzzz');
    assert.match(await evaluate(tab, `document.querySelector('#verbSearchStatus').textContent`), /ничего не найдено/);
  }
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, tab.sessionId);
  await view(tab, 'verbs');
  await input(tab, '#searchInput', 'tengo');
  await click(tab, '#verbSearchResults [data-verb-pick="tener"]');
  await wait(tab, `Boolean(document.querySelector('[data-search-return]'))`);
  await input(tab, '#searchInput', '125');
  assert.equal(await evaluate(tab, `Boolean(document.querySelector('[data-search-return]'))`), false, 'editing a card query clears the obsolete return');
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, tab.sessionId);
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, tab.sessionId);
  await wait(tab, `location.hash === '#lesson-125' && Boolean(document.querySelector('[data-search-return]'))`);
  await click(tab, '[data-search-return]');
  await wait(tab, `document.activeElement?.matches('[data-search-lesson="125"]')`);
  await input(tab, '#searchInput', 'fui');
  await click(tab, '#verbSearchResults [data-verb-pick="ir"]');
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, tab.sessionId);
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, tab.sessionId);
  await wait(tab, `document.querySelector('#searchInput')?.value === 'fui' && document.activeElement?.matches('[data-verb-pick="ir"]')`);
  await view(tab, 'tables');
  assert.equal(await evaluate(tab, `document.querySelector('#tableSearchInput').value`), 'local-no-results');
  assert.equal(await evaluate(tab, `document.querySelector('[data-table-level]').value`), 'b2');
  await view(tab, 'textbook');
  assert.equal(await evaluate(tab, `document.querySelector('[data-textbook-level="a1"]').getAttribute('aria-pressed')`), 'true');
  await view(tab, 'verbs');
  console.log('PASS unified search: exact verb/table/lesson journeys + button/browser return, focus/scroll, 390px, no context leaks');
  await input(tab, '#searchInput', 'tengo');
  await wait(tab, `Boolean(document.querySelector('#verbSearchResults [data-verb-pick="tener"]'))`);
  assert.match(await evaluate(tab, `document.querySelector('#verbSearchResults').textContent`), /tengo/i);
  await click(tab, '#verbSearchResults [data-verb-favorite="tener"]');
  await view(tab, 'cards');
  await wait(tab, `Boolean(document.querySelector('[data-quiz-verb="tener"]'))`);
  await reload(tab);
  await view(tab, 'cards');
  await wait(tab, `Boolean(document.querySelector('[data-quiz-verb="tener"]'))`);
  console.log('PASS form search → favorite → reload');

  // Deterministic questions, but real answer handlers, pause, reload and due-preset UI.
  await evaluate(tab, `beginCardQuiz([4, 0, 1, 4].map(person => generateConjugationQuestions(['tener'], ['indefinido'], [person], 1)[0]))`);
  for (const answer of ['incorrecto', 'tuve', 'incorrecto', 'incorrecto']) {
    await input(tab, '#quizAnswerInput', answer);
    await click(tab, '#checkAnswer');
    await click(tab, '#nextQuestion');
  }
  await click(tab, '#backToCards');
  const personSchedule = await evaluate(tab, 'state.formSchedule');
  assert.deepEqual(Object.keys(personSchedule).sort(), ['tener|indefinido|1', 'tener|indefinido|4']);
  assert.equal(await evaluate(tab, `state.formSchedule['tener|indefinido|4'].due === addDays(dayKey(), 1)`), true);
  // Bring the two independent mistakes due, retaining the actual localStorage/reload path.
  await evaluate(tab, `for (const entry of Object.values(state.formSchedule)) { entry.due = dayKey(); entry.reviewed = addDays(dayKey(), -1); } persist('formSchedule'); renderCards()`);
  await reload(tab); await view(tab, 'cards');
  assert.match(await evaluate(tab, `document.querySelector('[data-preset="due"]').textContent`), /2 вопроса/);
  assert.match(await evaluate(tab, `document.querySelector('.cards-schedule-note').textContent`), /тем же лицом/);
  await click(tab, '[data-preset="due"]');
  assert.deepEqual(await evaluate(tab, 'state.cardQuiz.map(q => q.person).sort()'), [1, 4]);
  await input(tab, '#quizAnswerInput', 'черновик');
  const exactQuestion = await evaluate(tab, 'state.cardQuiz[state.cardQuizIndex]');
  await click(tab, '[data-pause]');
  await reload(tab); await view(tab, 'cards');
  await click(tab, '[data-resume-quiz]');
  assert.deepEqual(await evaluate(tab, 'state.cardQuiz[state.cardQuizIndex]'), exactQuestion);
  assert.equal(await evaluate(tab, `document.querySelector('#quizAnswerInput').value`), 'черновик');
  await input(tab, '#quizAnswerInput', exactQuestion.answer);
  await click(tab, '#checkAnswer');
  await click(tab, '#nextQuestion');
  const otherQuestion = await evaluate(tab, 'state.cardQuiz[state.cardQuizIndex]');
  assert.notEqual(otherQuestion.person, exactQuestion.person);
  await input(tab, '#quizAnswerInput', otherQuestion.answer);
  await click(tab, '#checkAnswer');
  await click(tab, '#nextQuestion');
  await click(tab, '#backToCards');
  assert.equal(await evaluate(tab, 'dueFormReviews().length'), 0);
  // Coexisting legacy entry must also survive the real export/import below.
  await evaluate(tab, `state.formSchedule['tener|indefinido'] = {box:3, due:addDays(dayKey(), 7)}; persist('formSchedule'); renderCards()`);
  const mixedSchedule = await evaluate(tab, 'state.formSchedule');
  console.log('PASS exact-person reviews: repeated errores + correct yo, two due forms, pause/reload/resume and independent completion');

  await lesson(tab);
  await input(tab, '[data-textbook-answer="1.2:0"]', 'incorrecto');
  await click(tab, '[data-textbook-check="1.2"]');
  await wait(tab, `document.querySelector('[data-textbook-question="1.2:0"]').classList.contains('is-wrong')`);
  assert.match((await answerState(tab)).feedback, /señora/);
  await input(tab, '[data-textbook-answer="1.2:0"]', 'señora');
  assert.equal((await answerState(tab)).wrong, false, 'editing clears stale feedback');
  await click(tab, '[data-textbook-check="1.2"]');
  await wait(tab, `document.querySelector('[data-textbook-question="1.2:0"]').classList.contains('is-correct')`);
  await reload(tab); await lesson(tab);
  assert.equal((await answerState(tab)).answer, 'señora');
  assert.equal(await evaluate(tab, `JSON.parse(localStorage.getItem('msg:textbookProgress')).lessons[1].checked['1.2:0'].correct`), true);
  assert.equal(await evaluate(tab, `JSON.parse(localStorage.getItem('msg:textbookProgress')).lessons[1].attempts['1.2:0']`), 2);
  console.log('PASS lesson: wrong answer → feedback → correction → reload');

  await view(tab, 'cards');
  await click(tab, '[data-quiz-verb="tener"]');
  await click(tab, '#skipAnswer');
  await click(tab, '#nextQuestion');
  const quizQuestion = await evaluate(tab, `document.querySelector('#quizQuestion').textContent`);
  const quizProgress = await evaluate(tab, `document.querySelector('[role="progressbar"]').getAttribute('aria-valuenow')`);
  assert.equal(quizProgress, '2');
  await input(tab, '#quizAnswerInput', 'borrador');
  await click(tab, '[data-pause]');
  await wait(tab, `Boolean(document.querySelector('[data-resume-quiz]'))`);
  const quizSaved = await evaluate(tab, `JSON.parse(localStorage.getItem('msg:quizSession'))`);
  await reload(tab); await view(tab, 'cards');
  await click(tab, '[data-resume-quiz]');
  assert.equal(await evaluate(tab, `document.querySelector('#quizQuestion').textContent`), quizQuestion);
  assert.equal(await evaluate(tab, `document.querySelector('[role="progressbar"]').getAttribute('aria-valuenow')`), quizProgress);
  assert.equal(await evaluate(tab, `document.querySelector('#quizAnswerInput').value`), 'borrador');
  await click(tab, '[data-pause]');
  const quizResaved = await evaluate(tab, `JSON.parse(localStorage.getItem('msg:quizSession'))`);
  assert.deepEqual({ ...quizResaved, savedAt: null }, { ...quizSaved, savedAt: null });
  Object.assign(quizSaved, quizResaved);
  console.log('PASS quiz: answered question + draft survive pause/reload/resume');

  await view(tab, 'learning-plan');
  await click(tab, '[data-learning-level="a1"]');
  await click(tab, '.learning-check-card [data-check-start]');
  await wait(tab, `document.querySelectorAll('[data-check-question]').length === 12`);
  const firstIsInput = await evaluate(tab, `Boolean(document.querySelector('[data-check-answer="0"]'))`);
  if (firstIsInput) await input(tab, '[data-check-answer="0"]', 'respuesta');
  else await click(tab, '[data-check-choice="0"]');
  const levelSaved = await levelSnapshot(tab);
  assert.ok(levelSaved[0].value);
  await click(tab, '[data-check-exit]');
  await reload(tab); await view(tab, 'learning-plan');
  await click(tab, '[data-learning-level="a1"]');
  await click(tab, '[data-check-resume]');
  assert.deepEqual(await levelSnapshot(tab), levelSaved, 'same questions, order and answer after resume');
  await click(tab, '[data-check-exit]');
  console.log('PASS level check: save/exit → reload → continue original questions/answer');

  const oldTheme = await evaluate(tab, `document.documentElement.style.colorScheme`);
  await click(tab, '#themeToggle');
  const theme = await evaluate(tab, `document.documentElement.style.colorScheme`);
  assert.notEqual(theme, oldTheme);
  assert.ok(['dark', 'light'].includes(theme));
  await reload(tab);
  assert.equal(await evaluate(tab, `document.documentElement.style.colorScheme`), theme);
  await click(tab, '#themeToggle');
  assert.equal(await evaluate(tab, `document.documentElement.style.colorScheme`), oldTheme);
  await click(tab, '#themeToggle');
  console.log('PASS theme: both directions + persistence');

  const exportedSchedule = await evaluate(tab, 'state.formSchedule');
  for (const key of Object.keys(mixedSchedule)) assert.ok(exportedSchedule[key]);
  const { path, backup } = await download(tab);
  assert.deepEqual(JSON.parse(backup.data['msg:cards']), ['tener']);
  assert.deepEqual(JSON.parse(backup.data['msg:formSchedule']), exportedSchedule);
  assert.equal(JSON.parse(backup.data['msg:textbookProgress']).lessons[1].answers['1.2:0'], 'señora');
  assert.deepEqual(JSON.parse(backup.data['msg:quizSession']), quizSaved);
  assert.ok(JSON.parse(backup.data['msg:learningCheckSessions']).a1);
  await clearStorage(tab); await reload(tab);
  await view(tab, 'cards');
  assert.equal(await evaluate(tab, `Boolean(document.querySelector('[data-quiz-verb="tener"]'))`), false);
  await importFile(tab, path);
  await view(tab, 'cards');
  await wait(tab, `Boolean(document.querySelector('[data-quiz-verb="tener"]'))`);
  await click(tab, '[data-resume-quiz]');
  assert.equal(await evaluate(tab, `document.querySelector('#quizQuestion').textContent`), quizQuestion);
  assert.equal(await evaluate(tab, `document.querySelector('#quizAnswerInput').value`), 'borrador');
  await click(tab, '[data-pause]');
  await lesson(tab);
  assert.equal(await evaluate(tab, `JSON.parse(localStorage.getItem('msg:textbookProgress')).lessons[1].checked['1.2:0'].correct`), true);
  assert.equal((await answerState(tab)).answer, 'señora');
  await view(tab, 'learning-plan');
  await click(tab, '[data-learning-level="a1"]');
  await click(tab, '[data-check-resume]');
  assert.deepEqual(await levelSnapshot(tab), levelSaved);
  await click(tab, '[data-check-exit]');
  assert.equal(await evaluate(tab, `document.documentElement.style.colorScheme`), theme);
  assert.deepEqual(await evaluate(tab, 'state.formSchedule'), exportedSchedule);
  const legacySchedule = { 'tener|indefinido': {box:3, due:'2020-01-01', reviewed:'2019-12-25'} };
  const oldPath = join(profile, 'legacy-backup.json');
  await writeFile(oldPath, JSON.stringify({format:'spanish-grammar-backup', version:1, data:{...backup.data, 'msg:formSchedule':JSON.stringify(legacySchedule)}}));
  await importFile(tab, oldPath);
  assert.deepEqual(await evaluate(tab, 'state.formSchedule'), legacySchedule);
  assert.equal(await evaluate(tab, 'dueReviewQuestions().length'), 1);
  console.log('PASS UI export/download → empty storage → file-input import: mixed and legacy schedules preserved');

  await cdp('Network.enable', {}, tab.sessionId);
  await cdp('Network.setCacheDisabled', { cacheDisabled: true }, tab.sessionId);
  await cdp('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }, tab.sessionId);
  await reload(tab);
  assert.equal(await evaluate(tab, 'navigator.onLine'), false);
  await view(tab, 'verbs');
  await input(tab, '#searchInput', 'fui');
  for (const verb of ['ser', 'ir']) await wait(tab, `Boolean(document.querySelector('#verbSearchResults [data-verb-pick="${verb}"]'))`);
  await lesson(tab);
  await input(tab, '[data-textbook-answer="1.2:1"]', 'jefa');
  await click(tab, '[data-textbook-check="1.2"]');
  await wait(tab, `document.querySelector('[data-textbook-question="1.2:1"]').classList.contains('is-correct')`);
  await reload(tab); await lesson(tab);
  assert.equal(await evaluate(tab, `document.querySelector('[data-textbook-answer="1.2:1"]').value`), 'jefa');
  await cdp('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, tab.sessionId);
  console.log('PASS offline: uncached file reload, form search, lesson/check/save/reload');

  const { checkLayoutAndPerformance } = await import('./layout.mjs');
  await checkLayoutAndPerformance(tab);
  console.log('RESULT: PASS');
} finally {
  try { await stopChrome(); } finally { await rm(profile, { recursive: true, force: true }); }
}
