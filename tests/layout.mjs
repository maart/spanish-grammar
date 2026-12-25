import assert from 'node:assert/strict';
import { cdp, evaluate, wait, reload } from './chrome.mjs';

const appURL = new URL('../spanish-grammar.html', import.meta.url).href;
const ready = `document.readyState === 'complete' && typeof openTextbookLesson === 'function'`;
const paint = `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`;

// Runs inside Chrome: inspect painted elements, not the theme's CSS variable declarations.
function auditPage() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const rgba = color => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r / 255, g / 255, b / 255, a / 255];
  };
  const over = (front, back) => {
    const a = front[3] + back[3] * (1 - front[3]);
    return [...front.slice(0, 3).map((v, i) => a ? (v * front[3] + back[i] * back[3] * (1 - front[3])) / a : 0), a];
  };
  const luminance = color => color.slice(0, 3).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (a, b) => {
    const values = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (values[0] + 0.05) / (values[1] + 0.05);
  };
  const visible = el => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2 && !el.closest('[hidden], .sr-only, [aria-hidden="true"]')
      && getComputedStyle(el).visibility === 'visible' && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const name = el => `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.classList.length ? '.' + [...el.classList].join('.') : ''}`;
  const background = el => {
    const ancestors = [];
    for (let node = el; node; node = node.parentElement) ancestors.unshift(node);
    let color = [1, 1, 1, 1];
    for (const node of ancestors) {
      const style = getComputedStyle(node);
      // Do not silently pass text on images or translucent groups with an invented background.
      if (style.backgroundImage !== 'none' || Number(style.opacity) !== 1) throw Error(`unsupported background: ${name(node)}`);
      color = over(rgba(style.backgroundColor), color);
    }
    return color;
  };
  const failures = [], unsupported = [], ratios = [];
  const checkText = (el, style, text) => {
    try {
      const bg = background(el);
      const ratio = contrast(over(rgba(style.color), bg), bg);
      const large = parseFloat(style.fontSize) >= 24 || (parseFloat(style.fontSize) >= 18.6667 && Number(style.fontWeight) >= 700);
      const required = large ? 3 : 4.5;
      ratios.push(ratio);
      if (ratio + 0.001 < required) failures.push({ element: name(el), text: text.slice(0, 80), ratio, required });
    } catch (error) { unsupported.push(error.message); }
  };
  for (const el of document.body.querySelectorAll('*')) {
    if (!visible(el) || el.matches('script, style, svg, svg *') || el.disabled) continue;
    const text = [...el.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.textContent).join('').trim();
    if (text) checkText(el, getComputedStyle(el), text);
    if (el.matches('input, textarea')) {
      if (el.value) checkText(el, getComputedStyle(el), el.value);
      else if (el.placeholder) checkText(el, getComputedStyle(el, '::placeholder'), el.placeholder);
    }
  }
  const focus = document.activeElement;
  let focused = null;
  if (focus && focus !== document.body && visible(focus)) {
    const s = getComputedStyle(focus), r = focus.getBoundingClientRect();
    const x = Math.max(0, Math.min(innerWidth - 1, r.left + r.width / 2));
    const y = Math.max(0, Math.min(innerHeight - 1, r.top + r.height / 2));
    const top = document.elementFromPoint(x, y);
    let ringContrast = 0;
    try { ringContrast = contrast(rgba(s.outlineColor), background(focus.parentElement)); } catch (error) { unsupported.push(error.message); }
    focused = { element: name(focus), visible: focus.matches(':focus-visible'), outline: s.outlineStyle,
      width: parseFloat(s.outlineWidth), ringContrast,
      inViewport: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight,
      unobscured: !!top && (top === focus || focus.contains(top)) };
  }
  // Inspect descendants too: body overflow-x:hidden can conceal an otherwise broken mobile layout.
  const overflow = [...document.querySelectorAll('button, input, select, h1, h2, h3, p, table, .textbook-prompt')]
    .filter(visible).filter(el => {
      const r = el.getBoundingClientRect();
      if (r.left >= -1 && r.right <= innerWidth + 1) return false;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (['auto', 'scroll'].includes(getComputedStyle(p).overflowX) && p.clientWidth < p.scrollWidth) return false;
      }
      return true;
    }).map(name);
  return { textSamples: ratios.length, minimumContrast: ratios.length ? Math.min(...ratios) : null,
    failures, unsupported: [...new Set(unsupported)], focused, overflow,
    viewport: innerWidth, documentWidth: document.documentElement.scrollWidth };
}

async function pressTab(tab, reverse = false) {
  const params = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: reverse ? 8 : 0 };
  await cdp('Input.dispatchKeyEvent', { ...params, type: 'keyDown' }, tab.sessionId);
  await cdp('Input.dispatchKeyEvent', { ...params, type: 'keyUp' }, tab.sessionId);
  await evaluate(tab, paint);
}

async function openLesson(tab, lessonId) {
  await evaluate(tab, `openTextbookLesson(${lessonId});
    Array.from(document.querySelectorAll('[data-textbook-toggle][aria-expanded="false"]'), el => el.dataset.textbookToggle)
      .forEach(id => document.querySelector('[data-textbook-toggle="' + id + '"]').click());`);
  await evaluate(tab, paint);
}

async function startup(tab) {
  await reload(tab);
  await evaluate(tab, paint);
  return evaluate(tab, `(() => {
    const n = performance.getEntriesByType('navigation')[0];
    return { domContentLoadedMs: n.domContentLoadedEventEnd, loadMs: n.loadEventEnd,
      readyAndTwoFramesMs: performance.now(), transferBytes: n.transferSize };
  })()`);
}

async function measuredInsert(tab, selector, text) {
  await evaluate(tab, `(() => { const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw Error('Missing input'); el.focus(); el.select(); window.__layoutInputStart = performance.now(); })()`);
  await cdp('Input.insertText', { text }, tab.sessionId);
  await evaluate(tab, paint);
  return evaluate(tab, `performance.now() - window.__layoutInputStart`);
}

export async function checkLayoutAndPerformance(tab) {
  assert.ok(tab?.sessionId, 'Pass an attached smoke-test tab');
  // A separate browser context also isolates file:// localStorage from every other smoke tab.
  const { browserContextId } = await cdp('Target.createBrowserContext');
  const report = { offline: true, startup: {}, keyboard: [], contrast: [], mobile: [], performance: {} };
  const failures = [];
  const check = (condition, message) => { if (!condition) failures.push(message); };
  let isolated;
  try {
    const { targetId } = await cdp('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
    isolated = { targetId, sessionId };
    await cdp('Page.enable', {}, sessionId);
    await cdp('Network.enable', {}, sessionId);
    await cdp('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }, sessionId);
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    await cdp('Page.navigate', { url: appURL }, sessionId);
    await wait(isolated, ready);
    await evaluate(isolated, `localStorage.clear(); sessionStorage.clear(); location.hash = '';`);
    report.startup.empty = await startup(isolated);
    assert.equal(await evaluate(isolated, `location.protocol`), 'file:');
    assert.equal(await evaluate(isolated, `Object.values(state.textbookProgress.lessons).reduce((n, l) => n + Object.keys(l.answers).length, 0)`), 0);

    const fixture = await evaluate(isolated, `(() => {
      const progress = { version: 2, lessons: {} };
      let questions = 0;
      for (const lesson of TEXTBOOK_LESSONS) {
        const saved = progress.lessons[lesson.id] = { answers: {}, checked: {}, attempts: {} };
        for (const exercise of lesson.exercises) exercise.items.forEach((item, index) => {
          const key = textbookQuestionKey(exercise.id, index);
          saved.answers[key] = [item.answer].flat()[0];
          saved.checked[key] = { correct: true };
          saved.attempts[key] = 1;
          questions++;
        });
      }
      localStorage.setItem('msg:textbookProgress', JSON.stringify(progress));
      const inputLesson = [...TEXTBOOK_LESSONS].filter(l => l.exercises.some(e => e.kind !== 'choice'))
        .sort((a, b) => b.exercises.reduce((n, e) => n + e.items.length, 0) - a.exercises.reduce((n, e) => n + e.items.length, 0))[0];
      return { lessons: TEXTBOOK_LESSONS.length, questions, bytes: new Blob([JSON.stringify(progress)]).size, inputLesson: inputLesson.id };
    })()`);
    assert.ok(fixture.questions > 0);
    report.performance.fixture = fixture;
    report.startup.filled = await startup(isolated);
    assert.equal(await evaluate(isolated, `TEXTBOOK_LESSONS.reduce((n, l) => n + textbookProgressFor(l).correct, 0)`), fixture.questions, 'Every fixture answer survives normalization/reload');

    await openLesson(isolated, fixture.inputLesson);
    const inputInfo = await evaluate(isolated, `(() => { const el = document.querySelector('[data-textbook-answer]');
      return { key: el.dataset.textbookAnswer, original: el.value }; })()`);
    report.performance.inputToTwoFramesMs = [];
    for (const value of ['p', 'pr', 'pru', 'prue', 'prueb', 'prueba', inputInfo.original]) {
      report.performance.inputToTwoFramesMs.push(await measuredInsert(isolated, '[data-textbook-answer]', value));
      await evaluate(isolated, 'textbookWriteQueue');
    }
    assert.equal(await evaluate(isolated, `JSON.parse(localStorage.getItem('msg:textbookProgress')).lessons[${fixture.inputLesson}].answers[${JSON.stringify(inputInfo.key)}]`), inputInfo.original, 'Real keyboard input persists with the full fixture');

    await evaluate(isolated, `setView('verbs')`);
    await evaluate(isolated, paint);
    report.performance.searchToTwoFramesMs = [];
    for (const [query, expected] of [['tener', 'tener'], ['tengo', 'tener'], ['делать', 'hacer'], ['ir', 'ir'], ['zzzzlayoutnomatch', null]]) {
      const ms = await measuredInsert(isolated, '#searchInput', query);
      const result = await evaluate(isolated, `({ query: state.query, text: document.querySelector('#verbSearchResults').textContent.trim(),
        verbs: [...document.querySelectorAll('#verbSearchResults [data-verb-pick]')].map(el => el.dataset.verbPick),
        status: document.querySelector('#verbSearchStatus').textContent.trim() })`);
      assert.equal(result.query, query);
      assert.ok(result.text.length || result.status.length, `Search renders feedback for ${query}`);
      if (expected) assert.ok(result.verbs.includes(expected), `Search ${query} includes ${expected}`);
      else assert.equal(result.verbs.length, 0, 'Unknown query clears old search results');
      report.performance.searchToTwoFramesMs.push({ query, ms });
    }
    await measuredInsert(isolated, '#searchInput', 'tener');

    for (const dark of [false, true]) {
      await evaluate(isolated, `if (document.body.classList.contains('dark') !== ${dark}) document.querySelector('#themeToggle').click()`);
      for (const screen of ['verbs', 'lesson']) {
        if (screen === 'verbs') await evaluate(isolated, `setView('verbs')`);
        else await openLesson(isolated, fixture.inputLesson);
        await evaluate(isolated, paint);
        const audit = await evaluate(isolated, `(${auditPage})()`);
        report.contrast.push({ theme: dark ? 'dark' : 'light', screen, samples: audit.textSamples,
          minimum: audit.minimumContrast, failures: audit.failures, unsupported: audit.unsupported });
        check(audit.textSamples > 20, `No representative text samples: ${dark}/${screen}`);
        check(!audit.failures.length && !audit.unsupported.length, `Contrast: ${dark ? 'dark' : 'light'}/${screen}: ${JSON.stringify(audit.failures.slice(0, 8))} ${audit.unsupported.join(', ')}`);

        await cdp('Page.bringToFront', {}, sessionId);
        await evaluate(isolated, `document.body.setAttribute('tabindex', '-1'); document.body.focus();
          document.body.removeAttribute('tabindex'); window.scrollTo(0, 0); window.__layoutVisited = new Set();`);
        for (let step = 0; step < 16; step++) {
          await pressTab(isolated);
          const moved = await evaluate(isolated, `(() => { const el = document.activeElement;
            const fresh = !window.__layoutVisited.has(el); window.__layoutVisited.add(el); return fresh; })()`);
          check(moved, `Tab trapped/repeated within 16 steps: ${dark}/${screen}/${step}`);
          const focused = await evaluate(isolated, `(${auditPage})().focused`);
          report.keyboard.push({ theme: dark ? 'dark' : 'light', screen, step, ...focused });
          check(focused?.visible && focused.width >= 2 && focused.outline !== 'none' && focused.ringContrast >= 3 && focused.inViewport && focused.unobscured,
            `Tab focus ${dark}/${screen}/${step}: ${JSON.stringify(focused)}`);
        }
        await evaluate(isolated, 'window.__layoutForwardFocus = document.activeElement');
        await pressTab(isolated, true);
        const backward = await evaluate(isolated, `(${auditPage})().focused`);
        check(backward?.visible && backward.width >= 2 && backward.outline !== 'none' && backward.ringContrast >= 3 && backward.inViewport && backward.unobscured,
          `Shift+Tab retains visible focus: ${dark}/${screen}`);
        await pressTab(isolated);
        check(await evaluate(isolated, 'document.activeElement === window.__layoutForwardFocus'), `Shift+Tab/Tab returns to the same control: ${dark}/${screen}`);

        // Reach a real answer/search field with Tab, not only toolbar buttons.
        const target = screen === 'lesson' ? '[data-textbook-answer]' : '#searchInput';
        await evaluate(isolated, `(() => {
          const target = document.querySelector(${JSON.stringify(target)});
          const stops = [...document.querySelectorAll('button, input, select, summary, a[href], [tabindex]')]
            .filter(el => el.tabIndex >= 0 && !el.disabled && el.checkVisibility({ visibilityProperty: true }));
          const previous = stops[stops.indexOf(target) - 1];
          if (!previous) throw Error('Missing preceding keyboard stop'); previous.focus();
        })()`);
        await pressTab(isolated);
        const fieldFocus = await evaluate(isolated, `(${auditPage})().focused`);
        check(await evaluate(isolated, `document.activeElement.matches(${JSON.stringify(target)})`), `Tab reaches ${target}`);
        check(fieldFocus?.visible && fieldFocus.width >= 2 && fieldFocus.outline !== 'none' && fieldFocus.ringContrast >= 3 && fieldFocus.inViewport && fieldFocus.unobscured,
          `Input focus ${dark}/${screen}: ${JSON.stringify(fieldFocus)}`);
        report.keyboard.push({ theme: dark ? 'dark' : 'light', screen, step: 'input', ...fieldFocus });
      }
    }

    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, sessionId);
    for (const screen of ['verbs', 'lesson', 'learning-plan', 'tables']) {
      if (screen === 'lesson') await openLesson(isolated, fixture.inputLesson);
      else await evaluate(isolated, `setView(${JSON.stringify(screen)})`);
      await evaluate(isolated, `window.scrollTo(0, 0); ${paint}`);
      const audit = await evaluate(isolated, `(${auditPage})()`);
      report.mobile.push({ screen, viewport: audit.viewport, documentWidth: audit.documentWidth, overflow: audit.overflow });
      check(audit.viewport === 390 && audit.documentWidth <= 391 && !audit.overflow.length, `390px overflow ${screen}: ${JSON.stringify(report.mobile.at(-1))}`);
    }
    // Timing data are observations, never machine-dependent pass/fail latency budgets.
    const timings = [report.startup.empty.domContentLoadedMs, report.startup.empty.loadMs, report.startup.empty.readyAndTwoFramesMs,
      report.startup.filled.domContentLoadedMs, report.startup.filled.loadMs, report.startup.filled.readyAndTwoFramesMs,
      ...report.performance.inputToTwoFramesMs, ...report.performance.searchToTwoFramesMs.map(item => item.ms)];
    check(timings.every(value => Number.isFinite(value) && value >= 0), 'Timing samples must be finite and nonnegative');
    report.failures = failures;
    console.log('LAYOUT/PERFORMANCE ' + JSON.stringify(report));
    assert.deepEqual(failures, [], 'Layout/accessibility checks failed; see LAYOUT/PERFORMANCE report');
    return report;
  } finally {
    // Destroy the context even after a failure; no test progress survives or touches the caller.
    await cdp('Target.disposeBrowserContext', { browserContextId });
  }
}
