const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const ClaimLensEngine = require('../engine.js');

// Run the actual page script with minimal DOM and storage stand-ins. The engine
// is real; no browser dependency or external network is required by npm test.
function loadApp({ writeFails = false, readFails = false, initialTheme = null, prefersDark = false, initialHash = '' } = {}) {
  const elements = new Map();
  const storage = new Map();
  if (initialTheme !== null) storage.set('claimlens-local-theme', initialTheme);
  const copied = [];
  let mediaListener = null;
  let hashListener = null;
  const location = { hash: initialHash };
  const historyEntries = [initialHash];
  const history = {
    pushState(_state, _title, url) {
      location.hash = url;
      historyEntries.push(url);
    },
    replaceState(_state, _title, url) {
      location.hash = url;
      historyEntries[historyEntries.length - 1] = url;
    }
  };
  function element(selector) {
    if (!elements.has(selector)) {
      const classes = new Set();
      elements.set(selector, {
        id: selector.slice(1), value: '', innerHTML: '', textContent: '', style: {}, listeners: {},
        classList: {
          add: name => classes.add(name), remove: name => classes.delete(name),
          contains: name => classes.has(name),
          toggle(name, force = !classes.has(name)) {
            if (force) classes.add(name); else classes.delete(name);
            return force;
          }
        },
        addEventListener(name, handler) { this.listeners[name] = handler; },
        querySelector: () => null,
        showModal() { this.open = true; },
        close() { this.open = false; },
        focus() { document.activeElement = this; },
        scrollIntoView() {}
      });
    }
    return elements.get(selector);
  }
  const document = {
    querySelector: element, getElementById: id => element('#' + id),
    querySelectorAll: selector => selector === '.view' ? ['#home', '#report', '#history', '#about'].map(element) : [],
    body: element('body')
  };
  element('#home').classList.add('active-view');
  const localStorage = {
    getItem(key) { if (readFails) throw new Error('Storage disabled'); return storage.get(key) ?? null; },
    setItem(key, value) { if (writeFails) throw new Error('QuotaExceededError'); storage.set(key, value); }
  };
  const context = vm.createContext({
    ClaimLensEngine, document, localStorage, location,
    history,
    window: {
      scrollTo() {},
      addEventListener(name, handler) { if (name === 'hashchange') hashListener = handler; },
      matchMedia: () => ({
        matches: prefersDark,
        addEventListener(name, handler) { if (name === 'change') mediaListener = handler; }
      })
    },
    navigator: { clipboard: { async writeText(value) { copied.push(value); } } },
    FormData: class { constructor(form) { return form.fields; } },
    clearTimeout() {}, setTimeout() {}, structuredClone, URL
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8'), context);
  return {
    element, document, storage, copied, location, historyEntries,
    triggerColorSchemeChange: matches => mediaListener?.({ matches }),
    navigateToHash(hash) {
      location.hash = hash;
      hashListener?.();
    }
  };
}

const example = 'The imaginary library opened a new reading room.';

function submitSource(app) {
  app.element('#claimsList').listeners.submit({
    preventDefault() {},
    target: {
      fields: Object.entries({ title: 'Sample source', url: '', relationship: 'supports', excerpt: '' }),
      closest: () => ({ dataset: { claim: '0' } })
    }
  });
}

for (const readFails of [false, true]) {
  test(`report opens, edits and copies when storage ${readFails ? 'is disabled' : 'is full'}`, async () => {
    const app = loadApp({ writeFails: true, readFails });
    app.element('#claimInput').value = example;
    app.element('#analyzeBtn').listeners.click();
    assert.equal(app.element('#report').classList.contains('active-view'), true);
    assert.match(app.element('#claimsList').innerHTML, /reading room/);
    assert.match(app.element('#toast').textContent, /not saved/i);

    submitSource(app);
    assert.match(app.element('#claimsList').innerHTML, /Sample source/);
    assert.match(app.element('#toast').textContent, /not saved/i);
    await app.element('#copyBtn').listeners.click();
    assert.match(app.copied[0], /Sample source/);
    assert.equal(app.storage.size, 0);

    assert.doesNotThrow(() => app.element('#themeBtn').listeners.click());
    assert.equal(app.document.body.classList.contains('dark'), true);
    assert.doesNotThrow(() => app.element('#themeBtn').listeners.click());
    assert.equal(app.document.body.classList.contains('dark'), false);
  });
}

test('healthy storage still saves new reports, edits and theme preference', () => {
  const app = loadApp();
  app.element('#claimInput').value = example;
  app.element('#analyzeBtn').listeners.click();
  const key = 'claimlens-local-history';
  assert.equal(JSON.parse(app.storage.get(key)).length, 1);
  submitSource(app);
  assert.equal(app.element('#toast').textContent, 'Source added');
  const saved = JSON.parse(app.storage.get(key));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].claims[0].evidence[0].title, 'Sample source');
  app.element('#themeBtn').listeners.click();
  assert.equal(app.storage.get('claimlens-local-theme'), 'dark');
});

for (const writeFails of [false, true]) {
  test(`claim actions restore focus when saving ${writeFails ? 'fails' : 'succeeds'}`, () => {
    const app = loadApp({ writeFails });
    app.element('#claimInput').value = example;
    app.element('#analyzeBtn').listeners.click();
    submitSource(app);

    function click(action, selector, message) {
      const button = { dataset: { action, source: '0' }, closest: () => ({ dataset: { claim: '0' } }) };
      app.document.activeElement = button;
      app.element('#toast').textContent = '';
      app.element('#claimsList').listeners.click({ target: { closest: () => button } });
      assert.equal(app.document.activeElement, app.element(selector));
      if (writeFails) assert.match(app.element('#toast').textContent, /not saved/i);
      else assert.equal(app.element('#toast').textContent, message);
    }

    click('remove-source', '[data-claim="0"] summary', 'Source removed');
    click('toggle-opinion', '[data-claim="0"] [data-action="toggle-opinion"]', '');
    click('remove-claim', '#claimsList .empty', 'Claim removed');
    assert.equal(app.document.activeElement.tabIndex, -1);
  });
}

test('follows prefers-color-scheme when no theme is saved, including when storage fails', () => {
  for (const readFails of [false, true]) {
    const darkApp = loadApp({ readFails, prefersDark: true });
    assert.equal(darkApp.document.body.classList.contains('dark'), true);

    const lightApp = loadApp({ readFails, prefersDark: false });
    assert.equal(lightApp.document.body.classList.contains('dark'), false);

    lightApp.triggerColorSchemeChange(true);
    assert.equal(lightApp.document.body.classList.contains('dark'), true);

    lightApp.element('#themeBtn').listeners.click();
    assert.equal(lightApp.document.body.classList.contains('dark'), false);
    lightApp.triggerColorSchemeChange(true);
    assert.equal(lightApp.document.body.classList.contains('dark'), false);
  }
});

test('saved theme choice always overrides prefers-color-scheme', () => {
  const lightSaved = loadApp({ initialTheme: 'light', prefersDark: true });
  assert.equal(lightSaved.document.body.classList.contains('dark'), false);

  const darkSaved = loadApp({ initialTheme: 'dark', prefersDark: false });
  assert.equal(darkSaved.document.body.classList.contains('dark'), true);
});

test('opening a report adds one history entry and hashchange opens the right page', () => {
  const app = loadApp();
  app.element('#claimInput').value = example;
  app.element('#analyzeBtn').listeners.click();
  assert.equal(app.historyEntries.length, 2);
  assert.match(app.historyEntries[1], /^#report=/);
  const reportHash = app.location.hash;

  app.navigateToHash('#about');
  assert.equal(app.element('#about').classList.contains('active-view'), true);
  assert.equal(app.historyEntries.length, 2);

  app.navigateToHash('#history');
  assert.equal(app.element('#history').classList.contains('active-view'), true);

  app.navigateToHash(reportHash);
  assert.equal(app.element('#report').classList.contains('active-view'), true);

  app.navigateToHash('');
  assert.equal(app.element('#home').classList.contains('active-view'), true);
});

test('missing report hash falls back to home and shows a clear message', () => {
  const app = loadApp({ initialHash: '#report=does-not-exist' });
  assert.equal(app.element('#home').classList.contains('active-view'), true);
  assert.equal(app.location.hash, '#home');
  assert.match(app.element('#toast').textContent, /no longer available/i);
});

test('text in another writing system gets a message and no report', () => {
  for (const text of ['新研究證明咖啡有效。', 'Новое исследование доказало пользу кофе. Врачи это подтвердили.']) {
    const app = loadApp();
    app.element('#claimInput').value = text;
    app.element('#analyzeBtn').listeners.click();
    assert.match(app.element('#toast').textContent, /only works with English/);
    assert.equal(app.element('#report').classList.contains('active-view'), false);
    assert.equal(app.storage.size, 0);
    assert.equal(app.document.activeElement, app.element('#claimInput'));
  }
});

test('another language in Latin letters opens with a note that is still there when the report is reopened', () => {
  const app = loadApp();
  app.element('#claimInput').value = 'Los precios subieron. El banco actuó ayer.';
  app.element('#analyzeBtn').listeners.click();
  assert.equal(app.element('#report').classList.contains('active-view'), true);
  assert.match(app.element('#reportNotes').innerHTML, /only work for English/);

  const [saved] = JSON.parse(app.storage.get('claimlens-local-history'));
  const later = loadApp();
  later.storage.set('claimlens-local-history', JSON.stringify([saved]));
  later.navigateToHash(`#report=${saved.id}`);
  assert.match(later.element('#reportNotes').innerHTML, /only work for English/);
});

test('a report saved before the language check still opens', () => {
  const app = loadApp();
  app.element('#claimInput').value = example;
  app.element('#analyzeBtn').listeners.click();
  const [{ notEnglish, ...older }] = JSON.parse(app.storage.get('claimlens-local-history'));
  const later = loadApp();
  later.storage.set('claimlens-local-history', JSON.stringify([older]));
  later.navigateToHash(`#report=${older.id}`);
  assert.match(later.element('#claimsList').innerHTML, /reading room/);
  assert.doesNotMatch(later.element('#reportNotes').innerHTML, /English/);
});

test('English text gets no language note', () => {
  const app = loadApp();
  for (const text of [example, 'José García said the café in São Paulo is closed.']) {
    app.element('#claimInput').value = text;
    app.element('#analyzeBtn').listeners.click();
    assert.doesNotMatch(app.element('#reportNotes').innerHTML, /English/);
  }
});

function headingOf(text, change = report => report) {
  const app = loadApp();
  app.element('#claimInput').value = text;
  app.element('#analyzeBtn').listeners.click();
  const [report] = JSON.parse(app.storage.get('claimlens-local-history'));
  const later = loadApp();
  later.storage.set('claimlens-local-history', JSON.stringify([change(report)]));
  later.navigateToHash(`#report=${report.id}`);
  const html = later.element('#claimsList').innerHTML;
  return { html, heading: html.match(/<h3>(.*?)<\/h3>/s)[1] };
}

test('the words behind each sign are marked with the number of the sign', () => {
  const { html, heading } = headingOf('New research proves that coffee improves memory by 40%.');
  assert.equal(heading, '<mark>New research<sup aria-hidden="true">4</sup> proves<sup aria-hidden="true">2</sup></mark> that coffee ' +
    '<mark>improves<sup aria-hidden="true">3</sup></mark> memory by <mark>40%<sup aria-hidden="true">1</sup></mark>');
  assert.match(html, /<strong>2\. Unnamed source<\/strong><span>[^<]* <span class="found">Found: “research proves”<\/span>/);
});

test('a sign that matches twice marks both places with the same number', () => {
  const { html, heading } = headingOf('It rose 40% and then 2 million left');
  assert.equal(heading, 'It rose <mark>40%<sup aria-hidden="true">1</sup></mark> and then <mark>2 million<sup aria-hidden="true">1</sup></mark> left');
  assert.match(html, /Found: “40%”, “2 million”</);
});

test('two signs on the same words share one mark', () => {
  const { heading } = headingOf('He said everyone knows it');
  assert.equal(heading, 'He said <mark>everyone<sup aria-hidden="true">1</sup> knows<sup aria-hidden="true">2</sup></mark> it');
});

test('pasted HTML stays text around and inside the marks', () => {
  const { html, heading } = headingOf('More <img src=x onerror=alert(1)> cures than <b>40%</b> of "drugs" & pills');
  assert.doesNotMatch(html, /<img|<b>40/);
  assert.equal(heading.replace(/<sup.*?<\/sup>|<\/?mark>/g, ''), 'More &lt;img src=x onerror=alert(1)&gt; cures than &lt;b&gt;40%&lt;/b&gt; of &quot;drugs&quot; &amp; pills');
  assert.match(heading, /<mark>/);
});

test('an opinion has no marks, and a sign saved without a match still shows', () => {
  assert.doesNotMatch(headingOf('I think it is the best film').html, /<mark>|class="found"/);
  const { html, heading } = headingOf('It has 40 rooms', report => ({ ...report, claims: [{ ...report.claims[0], flags: ['cause'] }] }));
  assert.equal(heading, 'It has 40 rooms');
  assert.match(html, /1\. Cause and effect/);
  assert.doesNotMatch(html, /class="found"/);
});

function openEditor(app, index = 0) {
  const button = { focus() {}, dataset: { action: 'edit-claim' }, closest: () => ({ dataset: { claim: String(index) } }) };
  app.element('#claimsList').listeners.click({ target: { closest: () => button } });
}

function saveEdit(app) {
  app.element('#editForm').listeners.submit({ preventDefault() {} });
}

test('editing a claim refreshes the checks, search and saved report while keeping its sources', async () => {
  const app = loadApp();
  app.element('#claimInput').value = example;
  app.element('#analyzeBtn').listeners.click();
  submitSource(app);
  openEditor(app);
  assert.equal(app.element('#firstClaim').value, example.slice(0, -1));
  app.element('#firstClaim').value = '  The library sold 40 tickets  ';
  saveEdit(app);

  const [report] = JSON.parse(app.storage.get('claimlens-local-history'));
  assert.equal(report.claims.length, 1);
  const [claim] = report.claims;
  assert.equal(claim.text, 'The library sold 40 tickets');
  assert.deepEqual(claim.flags, ['number']);
  assert.equal(claim.query, 'library sold tickets');
  assert.equal(claim.evidence[0].title, 'Sample source');
  assert.match(app.element('#claimsList').innerHTML, /Specific number/);
  assert.equal(app.document.activeElement, app.element('[data-claim="0"] h3'));
  await app.element('#copyBtn').listeners.click();
  assert.match(app.copied[0], /The library sold 40 tickets/);
});

test('splitting inserts a claim in place without duplicating evidence or losing the next claim', () => {
  const app = loadApp();
  app.element('#claimInput').value = 'The library sold 40 tickets and is always open. The library closed last March.';
  app.element('#analyzeBtn').listeners.click();
  submitSource(app);
  openEditor(app);
  const first = app.element('#firstClaim');
  first.selectionStart = first.value.indexOf('and');
  app.element('#splitClaim').listeners.click();
  assert.equal(first.value, 'The library sold 40 tickets');
  assert.equal(app.element('#secondClaim').value, 'and is always open');
  app.element('#secondClaim').value = 'The library is always open';
  saveEdit(app);

  const [{ claims }] = JSON.parse(app.storage.get('claimlens-local-history'));
  assert.deepEqual(claims.map(c => c.text), ['The library sold 40 tickets', 'The library is always open', 'The library closed last March']);
  assert.deepEqual(claims.map(c => c.evidence.length), [1, 0, 0]);
  assert.deepEqual(claims[0].flags, ['number']);
  assert.deepEqual(claims[1].flags, ['absolute']);
  assert.equal(claims[1].query, 'library open');
  assert.equal(app.element('#sourcedCount').textContent, '1 / 3');
  openEditor(app, 1);
  assert.equal(app.element('#firstClaim').value, claims[1].text);
  assert.equal(app.element('#secondClaim').disabled, true);
});

test('line breaks in both edited parts stay inside the copied headings', async () => {
  const app = loadApp();
  app.element('#claimInput').value = example;
  app.element('#analyzeBtn').listeners.click();
  openEditor(app);
  const first = app.element('#firstClaim');
  first.value = '  The library\nsold 40 tickets  and is\r\nalways open ';
  first.selectionStart = first.value.indexOf('and');
  app.element('#splitClaim').listeners.click();
  saveEdit(app);
  await app.element('#copyBtn').listeners.click();
  assert.match(app.copied[0], /^## 1\. The library sold 40 tickets$/m);
  assert.match(app.copied[0], /^## 2\. and is always open$/m);
});

test('an edit is still copyable when storage is blocked', async () => {
  const app = loadApp({ writeFails: true });
  app.element('#claimInput').value = example;
  app.element('#analyzeBtn').listeners.click();
  openEditor(app);
  app.element('#firstClaim').value = 'Local <edition>';
  saveEdit(app);
  assert.match(app.element('#toast').textContent, /not saved/i);
  assert.match(app.element('#claimsList').innerHTML, /Local &lt;edition&gt;/);
  await app.element('#copyBtn').listeners.click();
  assert.match(app.copied[0], /Local <edition>/);
});
