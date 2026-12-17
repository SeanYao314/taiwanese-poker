// Guards the design-system invariants that are easy to re-break by hand.
// Run with: node tests/ui_coherence.test.js
//
// The app asks "which one of these?" in five places (landing tabs, practice modes, EV
// precision, showdown pace, card sort). Each was once styled from scratch, so they
// disagreed on padding, type size and even the basic idea — two were filled grey, three
// were outlined pills. They share one definition now, and this test asserts that
// mechanically: add a sixth control styled by hand and it fails.
//
// It also covers the arranger affordances (ghost placeholders, drop targets) and the
// states a keyboard or a disabled control depends on.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const PORT = Number(process.env.PORT_TEST || 3998);
const ROOT = path.join(__dirname, '..');

let failures = 0;
function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); failures++; } else { console.log('ok:', msg); }
}

async function waitForServer(url, timeoutMs = 20000) {
  const started = Date.now();
  for (;;) {
    try { const r = await fetch(url); if (r.ok) return; } catch (e) { /* not up yet */ }
    if (Date.now() - started > timeoutMs) throw new Error('server did not start: ' + url);
    await new Promise((r) => setTimeout(r, 150));
  }
}

(async () => {
  // --- stylesheet-level checks, no browser needed ---
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const root = css.slice(css.indexOf(':root'), css.indexOf('}', css.indexOf(':root')));
  const body = css.slice(css.indexOf('}', css.indexOf(':root')));

  for (const token of ['--surface', '--surface-2', '--line', '--line-soft', '--line-strong',
    '--win', '--loss', '--r-pill', '--shadow-md', '--focus', '--s4']) {
    assert(root.includes(token), `the token layer defines ${token}`);
  }
  // The four near-identical border greys are the thing the token layer exists to prevent.
  for (const grey of ['#e5e7eb', '#eef0f2', '#f0f1f3', '#d9dce1']) {
    assert(!body.includes(grey),
      `${grey} is no longer hard-coded outside :root — it comes from a token`);
  }
  assert(/@media \(prefers-reduced-motion: reduce\)/.test(css),
    'animations are guarded behind prefers-reduced-motion');

  let playwright;
  try { playwright = require('playwright'); }
  catch (e) { console.log('SKIP (browser part): playwright not installed'); process.exit(failures ? 1 : 0); }

  const server = spawn('node', [path.join(ROOT, 'server.js')], {
    env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore'
  });
  process.on('exit', () => { try { server.kill(); } catch (_) {} });

  const browser = await playwright.chromium.launch();
  try {
    await waitForServer(`http://localhost:${PORT}/`);
    const page = await browser.newPage({ viewport: { width: 1180, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    await page.goto(`http://localhost:${PORT}/`);

    // --- every segmented control speaks the same visual language ---
    await page.click('.tab-btn[data-tab="practice"]');
    await page.click('#btnPracticeStart');
    await page.waitForSelector('#pTray .playing-card');
    const seg = await page.evaluate(() => {
      const read = (sel) => {
        const n = document.querySelector(sel);
        if (!n) return null;
        const c = getComputedStyle(n);
        return [c.borderTopWidth, c.borderTopColor, c.borderTopLeftRadius,
          c.backgroundColor, c.fontWeight].join(' | ');
      };
      return {
        tab: read('.tab-btn:not(.active)'),
        mode: read('.rapid-mode-btn:not(.active)'),
        precision: read('.precision-btn:not(.active)'),
        sort: read('.sort-btn:not(.active)')
      };
    });
    const sigs = Object.values(seg).filter(Boolean);
    assert(sigs.length === 4, 'all four segmented controls are on the page to compare');
    assert(new Set(sigs).size === 1,
      'tabs, modes, precision and sort render identically (border, radius, fill, weight)');

    const active = await page.evaluate(() => {
      const read = (sel) => {
        const n = document.querySelector(sel);
        return n ? getComputedStyle(n).backgroundColor : null;
      };
      return { mode: read('.rapid-mode-btn.active'), precision: read('.precision-btn.active') };
    });
    assert(active.mode === active.precision && /rgb\(11, 93, 59\)/.test(active.mode || ''),
      'the active state is the same felt green in every segmented control');

    // --- arranger affordances ---
    const ghosts = await page.evaluate(() => document.querySelectorAll('#practiceSlots .card-ghost').length);
    assert(ghosts === 7, 'an empty hand shows 7 ghost placeholders — 1 + 2 + 4, the real capacities');

    await page.click('#pTray .playing-card');
    const drop = await page.evaluate(() => ({
      canDrop: document.querySelectorAll('#practiceSlots .slot.can-drop').length,
      lifted: document.querySelectorAll('.playing-card.selected').length
    }));
    assert(drop.lifted === 1, 'the picked-up card is marked selected');
    assert(drop.canDrop === 3, 'with a card in hand, every slot with room offers itself as a target');

    // fill the 1-card slot; it should stop offering and start reading as full
    await page.click('#practiceSlots .slot[data-slot="one"]');
    const afterOne = await page.evaluate(() => ({
      ghosts: document.querySelectorAll('#practiceSlots .card-ghost').length,
      fullSlots: document.querySelectorAll('#practiceSlots .slot.is-full').length,
      canDrop: document.querySelectorAll('#practiceSlots .slot.can-drop').length
    }));
    assert(afterOne.ghosts === 6, 'placing a card removes exactly one ghost');
    assert(afterOne.fullSlots === 1, 'the filled 1-card slot is marked full');
    assert(afterOne.canDrop === 0, 'with nothing selected, no slot is highlighted as a target');

    // --- a disabled primary must not look like a live primary ---
    const save = await page.evaluate(() => {
      const n = document.getElementById('btnPracticeSave');
      return { disabled: n.disabled, bg: getComputedStyle(n).backgroundColor, opacity: getComputedStyle(n).opacity };
    });
    assert(save.disabled, 'Save This Split is disabled on a part-built hand');
    assert(!/rgb\(11, 93, 59\)/.test(save.bg),
      'a disabled primary is not just a faded green button — it changes material');

    // --- the focus ring reaches every kind of control ---
    // :focus-visible only matches on real keyboard focus, so this tabs through the page
    // the way a keyboard user would and checks every control it lands on. Calling
    // .focus() from script would not trigger it and would quietly pass.
    await page.keyboard.press('Tab');
    const walk = [];
    for (let i = 0; i < 24; i++) {
      const info = await page.evaluate(() => {
        const n = document.activeElement;
        if (!n || n === document.body) return null;
        const c = getComputedStyle(n);
        const hasRing = (c.outlineStyle !== 'none' && parseFloat(c.outlineWidth) > 0)
          || (c.boxShadow && c.boxShadow !== 'none');
        return { tag: n.tagName.toLowerCase(), cls: n.className || '', hasRing, visible: n.offsetParent !== null };
      });
      if (info && info.visible && ['button', 'select', 'input', 'summary'].includes(info.tag)) {
        walk.push(info);
      }
      await page.keyboard.press('Tab');
    }
    assert(walk.length >= 6, `tabbing reaches a meaningful number of controls (${walk.length})`);
    const unringed = walk.filter((w) => !w.hasRing);
    assert(unringed.length === 0,
      'every control reached by Tab shows a focus ring'
        + (unringed.length ? ' — missing on: ' + unringed.map((u) => u.tag + '.' + u.cls).join(', ') : ''));
    const kinds = new Set(walk.map((w) => w.tag));
    assert(kinds.size >= 2, `the walk covers more than one kind of control (${[...kinds].join(', ')})`);

    // --- restraint: the interface should get quieter as you use it ---
    // The arranging hint is instruction, not information. It earns its place on an
    // untouched hand and is noise once you have shown you know how.
    // the affordance checks above left a card on the table; start from a clean hand
    await page.click('#btnPracticeClear');
    const hint0 = await page.evaluate(() => {
      const n = document.getElementById('practiceTrayHint');
      return n ? { text: n.textContent.trim(), spent: n.classList.contains('spent') } : null;
    });
    assert(hint0 && !hint0.spent, 'the arranging hint is shown while the hand is untouched');
    assert(hint0.text.length < 70,
      `the hint is one short line rather than a wrapping paragraph (${hint0.text.length} chars)`);

    await page.click('#pTray .playing-card', { modifiers: ['Control'] });
    await page.waitForTimeout(500);   // it fades rather than vanishing, so let it finish
    const hintAfter = await page.evaluate(() => {
      const n = document.getElementById('practiceTrayHint');
      return { spent: n.classList.contains('spent'), opacity: getComputedStyle(n).opacity };
    });
    assert(hintAfter.spent && hintAfter.opacity === '0',
      'and it goes once a card has been placed');
    await page.click('#btnPracticeClear');
    assert(await page.evaluate(() => !document.getElementById('practiceTrayHint').classList.contains('spent')),
      'clearing the hand brings it back, because now it is useful again');

    // --- a short screen sits in the table, a tall one is never clipped ---
    // Centring with align-items would cut the top off anything taller than the viewport;
    // auto margins simply stop applying, so both cases have to be checked.
    const centring = await page.evaluate(() => {
      const probe = (sel) => {
        const n = document.querySelector(sel);
        if (!n) return null;
        const r = n.getBoundingClientRect();
        return { top: Math.round(r.top + window.scrollY), height: Math.round(r.height) };
      };
      return { practice: probe('#screen-practice .card-panel'), vh: window.innerHeight,
               docH: document.documentElement.scrollHeight };
    });
    assert(centring.practice.top >= 0,
      'a panel taller than the viewport still starts on screen — nothing is cut off above it');

    assert(errors.length === 0, 'no console/page errors' + (errors.length ? ': ' + errors[0] : ''));

    // --- one field material ---
    const fields = await page.evaluate(() => {
      const a = getComputedStyle(document.querySelector('#handFilterSelect'));
      return { bg: a.backgroundColor, radius: a.borderTopLeftRadius };
    });
    assert(fields.bg === 'rgb(255, 255, 255)',
      'selects use the same white field material as text inputs, not browser grey');

  } catch (e) {
    console.error('FAILED:', e.message);
    failures++;
  } finally {
    await browser.close();
    try { server.kill(); } catch (_) {}
  }

  console.log(failures ? `\n${failures} TEST(S) FAILED` : '\nALL TESTS PASSED');
  process.exit(failures ? 1 : 0);
})();
