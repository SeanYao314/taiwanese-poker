// The table as a player meets it, driven through real Chromium: coming back after a reload,
// placing cards by touch, dark mode, the ready check and the tomato limit.
// Run with: node tests/table_ui.test.js     (SHOTS=dir also saves screenshots)
const { spawn } = require('child_process');
const path = require('path');

const PORT = Number(process.env.PORT_TEST || 3988);
const ROOT = path.join(__dirname, '..');
const URL_ = `http://localhost:${PORT}/`;
const READY = 4000;
const READY_DELAY = 2500;

let failures = 0;
function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); failures++; } else { console.log('ok:', msg); }
}

(async () => {
  let playwright;
  try { playwright = require('playwright'); }
  catch (e) { console.log('SKIP: playwright not installed'); process.exit(0); }
  const { chromium, devices } = playwright;

  const server = spawn('node', [path.join(ROOT, 'server.js')], {
    env: { ...process.env, PORT: String(PORT), READY_MS: String(READY), READY_DELAY_MS: String(READY_DELAY), TOMATO_AFTER_MS: '600', TOMATO_COOLDOWN_MS: '200' },
    stdio: 'ignore' });
  process.on('exit', () => { try { server.kill(); } catch (_) {} });
  const browser = await chromium.launch();
  const errors = [];

  const player = async (opts = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...opts });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    return p;
  };
  const shot = async (p, name) => { if (process.env.SHOTS) await p.screenshot({ path: path.join(process.env.SHOTS, name + '.png'), fullPage: true }); };
  const screens = (p) => p.evaluate(() => [...document.querySelectorAll('.screen')]
    .filter((n) => n.offsetWidth).map((n) => n.id.replace('screen-', '')).join('+'));
  const placed = (p, ids) => p.evaluate((x) => x.map((i) => document.querySelectorAll('#' + i + ' .playing-card').length).join('/'), ids);
  const GAME = ['slotOne', 'slotTwo', 'slotFour'];
  // Playwright's click() is a mouse even on an emulated phone, and the page can tell.
  const press = async (p, sel) => ((await p.evaluate(() => 'ontouchstart' in window)) ? p.tap(sel) : p.click(sel));
  const create = async (p, name, bots) => {
    await p.goto(URL_);
    await p.fill('#createName', name);
    await p.selectOption('#createBots', String(bots));
    await press(p, '#btnCreate');
    await p.waitForSelector('#screen-lobby:not(.hidden)');
    return p.textContent('#lobbyCode');
  };
  const start = async (p) => { await press(p, '#btnStart'); await p.waitForSelector('#tray .playing-card'); };
  const lock = async (p) => {
    for (let i = await p.locator('#tray .playing-card').count(); i > 0; i--) await p.locator('#tray .playing-card').first().click({ modifiers: ['Control'] });
    await p.click('#btnLock');
  };

  try {
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(URL_)).ok) break; } catch (e) { await new Promise((r) => setTimeout(r, 100)); }
    }

    // ---------- reloading ----------
    const p = await player();
    const code = await create(p, 'Sean', 1);
    await p.reload();
    await p.waitForSelector('#screen-lobby:not(.hidden)');
    assert(await screens(p) === 'lobby', 'reloading in the lobby shows the lobby and nothing else');
    await start(p);
    for (let i = 0; i < 4; i++) await p.locator('#tray .playing-card').first().click({ modifiers: ['Control'] });
    await p.reload();
    await p.waitForSelector('#tray .playing-card');
    assert(await screens(p) === 'game', 'reloading mid-hand shows the table, not the table beside the landing page');
    assert(await placed(p, GAME) === '1/2/1', 'with the cards you had already placed still in place');
    assert(await p.textContent('#roomCodeLabel') === code, 'and the room code in the header');
    await lock(p);
    await p.waitForSelector('#screen-results:not(.hidden)');
    await p.reload();
    await p.waitForSelector('#scoreboard td');
    assert(await screens(p) === 'results', 'reloading on the results shows the results alone');
    assert(await p.isHidden('#btnSkipReveal') && await p.isVisible('#btnNextHand'), 'finished, rather than playing the showdown again');

    await p.click('#btnMenu');
    await p.waitForSelector('#seatBanner:not(.hidden)');
    assert(await screens(p) === 'landing' && (await p.textContent('#seatBannerCode')) === code, 'the menu offers the way back to your table');
    await shot(p, 'menu-light');
    await p.click('#btnReturn');
    await p.waitForSelector('#scoreboard td');
    assert(await screens(p) === 'results' && await p.isHidden('#seatBanner'), 'and it goes there');
    await p.goto(URL_ + '?join=QQQQ');
    await p.waitForTimeout(400);
    assert(await screens(p) === 'landing' && await p.inputValue('#joinCode') === 'QQQQ' && await p.isVisible('#seatBanner'),
      'a link to a different table is not overridden by the old seat');

    const gone = await player();
    await gone.goto(URL_);
    await gone.evaluate(() => localStorage.setItem('taiwanese-poker-session', JSON.stringify({ code: 'QQQQ', playerId: 'x', token: 'y', name: 'z' })));
    await gone.reload();
    await gone.waitForSelector('#landingError:not(.hidden)');
    assert(await screens(gone) === 'landing' && await gone.isHidden('#seatBanner'), 'a table that no longer exists says so instead of stranding you');
    assert(await gone.evaluate(() => localStorage.getItem('taiwanese-poker-session')) === null, 'and is forgotten');

    // ---------- touch ----------
    const m = await player({ ...devices['iPhone 13'] });
    await create(m, 'Mo', 1);
    await start(m);
    assert(await m.isVisible('#gameTrayHint .for-touch') && await m.isHidden('#gameTrayHint .for-mouse'), 'on a phone the hint talks about tapping');
    const trayTop = () => m.evaluate(() => document.getElementById('tray').getBoundingClientRect().top);
    const top0 = await trayTop();
    await shot(m, 'phone-empty');
    await m.locator('#tray .playing-card').first().tap();
    assert(await placed(m, GAME) === '1/0/0', 'one tap places a card');
    await m.locator('#screen-game .slot[data-slot="four"]').tap({ position: { x: 60, y: 12 } });
    await m.locator('#tray .playing-card').first().tap();
    await m.locator('#tray .playing-card').first().tap();
    assert(await placed(m, GAME) === '1/0/2', 'tapping a hand first sends the next cards there');
    await m.locator('#slotOne .playing-card').tap();
    await m.locator('#tray .playing-card').last().tap();
    assert(await placed(m, GAME) === '1/0/2', 'taking a card out aims the next tap at the gap it left');
    await shot(m, 'phone-part');
    while (await m.locator('#tray .playing-card').count()) await m.locator('#tray .playing-card').first().tap();
    assert(await placed(m, GAME) === '1/2/4' && await m.isEnabled('#btnLock'), 'then the rest fill what is left, seven taps for seven cards');
    assert(Math.abs(await trayTop() - top0) < 1, 'and your cards stay put on the screen while you do it');
    assert(await m.evaluate(() => document.documentElement.scrollWidth <= screen.width), 'nothing runs off the side of the phone');
    const box = await m.evaluate(() => { const r = document.getElementById('tray').getBoundingClientRect(); return r.bottom + scrollY; });
    assert(box <= 760, `the hands and your cards fit one phone screen (${Math.round(box)}px)`);

    await m.goto(URL_ + '?menu');
    await m.tap('.tab-btn[data-tab="practice"]');
    await m.tap('#btnPracticeStart');
    await m.waitForSelector('#pTray .playing-card');
    await m.locator('#pTray .playing-card').first().tap();
    assert(await placed(m, ['pSlotOne', 'pSlotTwo', 'pSlotFour']) === '1/0/0', 'practice places on one tap too');
    await m.tap('[data-practice-mode="arrange"]');
    await m.waitForSelector('#rTray .playing-card');
    await m.locator('#rapidSlots .slot[data-rslot="two"]').tap({ position: { x: 60, y: 12 } });
    await m.locator('#rTray .playing-card').first().tap();
    assert(await placed(m, ['rSlotOne', 'rSlotTwo', 'rSlotFour']) === '0/1/0', 'and so do the drills, aimed the same way');

    const d = await player();
    await create(d, 'Di', 1);
    await start(d);
    await d.locator('#tray .playing-card').first().click();
    assert(await placed(d, GAME) === '0/0/0' && await d.locator('#tray .selected').count() === 1, 'with a mouse, a plain click still picks a card up');

    // ---------- the ready check and tomatoes ----------
    const a = await player(), b = await player({ colorScheme: 'dark' }), c = await player({ ...devices['iPhone 13'] });
    const room = await create(a, 'Ann', 0);
    for (const [q, name] of [[b, 'Bo'], [c, 'Cy']]) {
      await q.goto(URL_ + '?join=' + room);
      await q.fill('#joinName', name);
      await q.click('#btnJoin');
      await q.waitForSelector('#screen-lobby:not(.hidden)');
    }
    await start(a);
    await lock(b);
    await a.waitForSelector('.seat-tomato');
    assert(await a.locator('.seat-tomato').first().textContent() === '🍅🍅🍅', 'the button shows the three you have');
    await shot(a, 'tomatoes');
    for (let left = 2; left >= 0; left--) {
      await a.locator('.seat-tomato').first().click();
      await a.waitForFunction((n) => { const t = document.querySelector('.seat-tomato'); return n ? t && t.textContent === '🍅'.repeat(n) : !t; }, left);
    }
    assert(true, 'it counts down with each throw and goes when they run out');
    await a.reload();
    await a.waitForSelector('#tray .playing-card');
    await a.waitForTimeout(1500);
    assert(await a.locator('.seat-tomato').count() === 0, 'and a reload does not refill them');

    await lock(a); await lock(c);
    await a.waitForSelector('#duelStage .duel-felt');
    assert(await a.isHidden('#readyBar'), 'the showdown starts with no ready option on screen');
    // the panel's position on the last frame without the bar, and the first with it
    const jump = a.evaluate(() => new Promise((done) => {
      const bar = document.getElementById('readyBar');
      const top = () => document.querySelector('#screen-results .card-panel').getBoundingClientRect().top;
      let last = top();
      (function frame() {
        const now = top();
        if (!bar.classList.contains('hidden')) return done(Math.abs(now - last));
        last = now;
        requestAnimationFrame(frame);
      })();
    }));
    for (const q of [a, b, c]) await q.waitForSelector('#readyBar:not(.hidden)');
    assert(await jump < 1, 'and when it arrives the table does not move');
    assert(await a.isVisible('#btnSkipReveal') && await a.isVisible('#readyBox'), 'you can tick ready while the showdown is still playing');
    await b.click('#btnSkipReveal'); await c.click('#btnSkipReveal'); await a.click('#btnSkipReveal');
    assert(await a.isHidden('#btnNextHand'), 'the host has no deal button at a table of three');
    await a.check('#readyBox');
    await b.check('#readyBox');
    await c.waitForSelector('#readyBar.urgent');
    assert(/Next hand in \d+s/.test(await c.textContent('#readyText')), 'whoever has not ticked sees the countdown');
    assert(await c.locator('#readySeats .locked').count() === 2, 'and who is already in');
    await shot(c, 'ready-phone'); await shot(b, 'ready-dark');
    await c.waitForSelector('#sitOutNote:not(.hidden)', { timeout: READY + 3000 });
    assert(await screens(c) === 'game' && await c.isHidden('#gameArranger'), 'miss it and you get the table with an explanation, not an empty arranger');
    assert(await placed(a, GAME) === '0/0/0' && await a.locator('#tray .playing-card').count() === 7, 'the others are dealt in');
    assert(await a.textContent('#lockStatus') === '0/2 locked', 'and the table is waiting on two, not three');
    await shot(c, 'sitout-phone');
    await c.reload();
    await c.waitForSelector('#sitOutNote:not(.hidden)');
    assert(await screens(c) === 'game', 'reloading while sitting out keeps you at the table');
    await lock(a); await lock(b);
    await c.waitForSelector('#scoreboard td');
    assert(/sat out/.test(await c.textContent('#scoreboard')) && await c.locator('#scoreboard tr').count() === 4, 'they see the result, with themselves on the scoreboard as sat out');
    await c.check('#readyBox');
    await a.check('#readyBox');
    await b.check('#readyBox');
    await c.waitForSelector('#tray .playing-card');
    assert(await c.isHidden('#sitOutNote') && await c.isVisible('#gameArranger'), 'and tick straight back in for the next hand');
    assert(await a.isHidden('#btnSkipReveal'), 'a hand starting mid-showdown ends the showdown');

    // ---------- auto-ready ----------
    for (const q of [a, b, c]) await lock(q);
    await b.waitForSelector('#readyBar:not(.hidden)');
    await b.check('#autoReadyBox');
    await b.waitForFunction(() => /when your showdown ends/.test(document.getElementById('readyText').textContent));
    assert(await b.isVisible('#btnSkipReveal') && !(await b.isChecked('#readyBox')), 'auto-ready lets your showdown finish first');
    await shot(b, 'auto-ready');
    await b.click('#btnSkipReveal');
    await b.waitForFunction(() => document.getElementById('readyBox').checked);
    assert(true, 'then ticks the box for you');
    await a.check('#autoReadyBox'); await c.tap('#btnSkipReveal'); await c.tap('#autoReadyBox');
    await a.click('#btnSkipReveal');
    for (const q of [a, b, c]) await q.waitForSelector('#tray .playing-card');
    for (const q of [a, b, c]) await lock(q);
    for (const q of [a, b, c]) await q.waitForSelector('#btnSkipReveal:not(.hidden)');
    for (const q of [a, b, c]) await q.click('#btnSkipReveal');
    const t0 = Date.now();
    await c.waitForSelector('#tray .playing-card');
    assert(Date.now() - t0 < READY_DELAY + 1500, 'with everyone on auto, the next hand deals itself as soon as the option opens');
    await a.reload();
    for (const q of [a, b, c]) { await q.waitForSelector('#tray .playing-card'); await lock(q); }
    await a.waitForSelector('#readyBar:not(.hidden)');
    assert(await a.isChecked('#autoReadyBox'), 'and the setting survives a reload');

    // ---------- dark mode ----------
    const theme = (q) => q.evaluate(() => document.documentElement.dataset.theme);
    assert(await theme(b) === 'dark' && await theme(a) === 'light', 'the theme follows the device by default');
    await d.click('#btnThemeToggle');
    await d.reload();
    await d.waitForSelector('#tray .playing-card');
    assert(await theme(d) === 'dark', 'the button switches it, and the choice survives a reload');

    // Every piece of visible text against what is actually painted behind it.
    const audit = (q) => q.evaluate(() => {
      const cv = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      const rgba = (css) => { cv.clearRect(0, 0, 1, 1); cv.fillStyle = css; cv.fillRect(0, 0, 1, 1); const x = cv.getImageData(0, 0, 1, 1).data; return [x[0], x[1], x[2], x[3] / 255]; };
      const lum = (x) => { const f = (v) => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }; return .2126 * f(x[0]) + .7152 * f(x[1]) + .0722 * f(x[2]); };
      const over = (t, u) => [0, 1, 2].map((i) => t[i] * t[3] + u[i] * (1 - t[3]));
      const bad = {};
      document.querySelectorAll('main *').forEach((n) => {
        if (!n.offsetWidth || ![...n.childNodes].some((k) => k.nodeType === 3 && k.textContent.trim())) return;
        if (n.closest('.duel-felt, .rules-box, [disabled], .spent')) return;
        const layers = [];
        for (let k = n; k; k = k.parentElement) { const x = rgba(getComputedStyle(k).backgroundColor); if (x[3]) layers.push(x); if (x[3] > .99) break; }
        const bg = layers.reverse().reduce((u, t) => over(t, u), [10, 54, 38]);
        const fg = over(rgba(getComputedStyle(n).color), bg);
        const l = [lum(fg), lum(bg)].sort((x, y) => y - x), ratio = (l[0] + .05) / (l[1] + .05);
        if (ratio < 4) bad[(n.id ? '#' + n.id : n.tagName + '.' + n.className) + ' ' + n.textContent.trim().slice(0, 20)] = ratio.toFixed(2);
      });
      return bad;
    });
    const clean = async (q, name) => {
      const bad = await audit(q);
      assert(!Object.keys(bad).length, `dark ${name}: all text is readable` + (Object.keys(bad).length ? ' ' + JSON.stringify(bad) : ''));
      await shot(q, 'dark-' + name);
    };
    await clean(d, 'game');
    // ---------- card styles ----------
    const cardLook = (q, sel = '#tray .playing-card') => q.evaluate((x) => [...document.querySelectorAll(x)].map((n) => {
      const cs = getComputedStyle(n), box = n.getBoundingClientRect(), r = n.querySelector('.rank').getBoundingClientRect(), u = n.querySelector('.suit').getBoundingClientRect();
      return { bg: cs.backgroundColor, ink: cs.color, suit: n.dataset.card[1], w: box.width, h: box.height,
        rank: parseFloat(getComputedStyle(n.querySelector('.rank')).fontSize),
        fits: r.top >= box.top && u.bottom <= box.bottom + 1 && r.left >= box.left && r.right <= box.right };
    }), sel);
    const classic = await cardLook(d);
    await d.click('#btnCardStyle');
    assert(await d.locator('.card-style-option').count() === 3, 'there are three card styles to pick from');
    const previews = await Promise.all(['classic', 'solid', 'large'].map((n) => cardLook(d, `.card-style-option[data-cards="${n}"] .playing-card`)));
    assert(new Set(previews[1].map((c) => c.bg)).size === 4 && new Set(previews[0].map((c) => c.bg)).size === 1 && previews[2][0].rank > previews[0][0].rank * 1.4,
      'each shown in its own style before you choose');
    await shot(d, 'styles-menu');
    await d.click('.card-style-option[data-cards="solid"]');
    const solid = await cardLook(d);
    assert(solid.every((c) => c.ink === 'rgb(255, 255, 255)') && new Set(solid.map((c) => c.bg)).size === new Set(solid.map((c) => c.suit)).size,
      'solid fills the whole card with its suit colour, printed in white');
    await clean(d, 'solid');
    const stillClassic = await cardLook(d, '.card-style-option[data-cards="classic"] .playing-card');
    assert(new Set(stillClassic.map((c) => c.bg)).size === 1 && stillClassic[1].ink !== 'rgb(255, 255, 255)', 'and the other previews keep their own look');
    await d.click('.card-style-option[data-cards="large"]');
    const large = await cardLook(d);
    assert(large[0].rank > classic[0].rank * 1.4 && large[0].w === classic[0].w && large[0].h === classic[0].h,
      'large prints a much bigger rank on the same size of card');
    assert(large.every((c) => c.fits), 'without spilling off it');
    await clean(d, 'large');
    await d.keyboard.press('Escape');
    assert(await d.isHidden('#cardStyleMenu'), 'Escape closes the picker');
    await d.reload();
    await d.waitForSelector('#tray .playing-card');
    assert((await cardLook(d))[0].rank === large[0].rank, 'the choice survives a reload');
    // the smallest cards in the game are the showdown's, on a phone
    for (const style of ['classic', 'solid', 'large']) {
      const small = await m.evaluate((x) => {
        document.documentElement.dataset.cards = x;
        const box = document.createElement('div');
        box.id = 'probe';
        box.innerHTML = '<div class="flip is-up"><div class="flip-inner"><div class="flip-face flip-front"><div class="playing-card suit-h" data-card="Qh"><span class="rank">Q</span><span class="suit">♥</span></div></div></div></div>'
          + '<div class="duel-board-cards"><div class="playing-card small suit-h" data-card="Qh"><span class="rank">Q</span><span class="suit">♥</span></div></div>';
        document.body.appendChild(box);
        return true;
      }, style) && await cardLook(m, '#probe .playing-card');
      assert(small.length === 2 && small.every((c) => c.fits), `${style} still fits the smallest cards in the game`);
      await m.evaluate(() => document.getElementById('probe').remove());
    }
    const narrow = await player({ ...devices['iPhone SE'] });   // 320px, the narrowest phone worth worrying about
    await narrow.goto(URL_);
    assert(await narrow.evaluate(() => document.documentElement.scrollWidth <= screen.width), 'the front page fits the narrowest phone');
    await create(narrow, 'Na', 1);
    await narrow.tap('#btnCardStyle');
    const edges = await narrow.evaluate(() => {
      const r = document.getElementById('cardStyleMenu').getBoundingClientRect();
      return { left: r.left, right: screen.width - r.right, wide: document.documentElement.scrollWidth - screen.width, w: screen.width };
    });
    assert(edges.left >= 0 && edges.right >= 0 && edges.wide <= 0, `the header and the picker fit a ${edges.w}px phone`);
    await start(narrow);
    await narrow.tap('#btnCardStyle');
    await shot(narrow, 'styles-narrow');
    assert(await narrow.evaluate(() => document.documentElement.scrollWidth <= screen.width), 'at the table too, with the room code showing');
    await d.click('#btnCardStyle');
    await d.click('.card-style-option[data-cards="classic"]');
    await d.click('#handNumber');
    assert(await d.isHidden('#cardStyleMenu'), 'clicking away closes the picker too');

    const face = await d.evaluate(() => getComputedStyle(document.querySelector('#tray .playing-card')).backgroundColor);
    assert(/\(2[34]\d, 2[34]\d, 2[34]\d\)/.test(face), 'playing cards keep a pale face, so all four suit colours still read');
    await lock(d);
    await d.waitForSelector('#btnSkipReveal:not(.hidden)');
    await d.waitForTimeout(3500);
    await shot(d, 'dark-showdown');
    await d.click('#btnSkipReveal');
    await d.waitForTimeout(700);
    await clean(d, 'results');
    await d.click('#btnMenu');
    await d.waitForSelector('#seatBanner:not(.hidden)');
    await clean(d, 'landing');
    await d.click('.tab-btn[data-tab="practice"]');
    await d.click('#btnPracticeStart');
    await d.waitForSelector('#pTray .playing-card');
    for (let i = 0; i < 7; i++) await d.locator('#pTray .playing-card').first().click({ modifiers: ['Control'] });
    await d.click('#btnPracticeSave');
    await d.click('#btnPracticeIdeal');
    await d.waitForSelector('#practiceIdealPanel:not(.hidden)', { timeout: 30000 });
    await d.waitForTimeout(500);
    await clean(d, 'practice');
    await d.click('[data-practice-mode="arrange"]');
    await d.waitForSelector('#rTray .playing-card');
    await d.check('#rapidAssist');
    for (let i = 0; i < 7; i++) await d.locator('#rTray .playing-card').first().click({ modifiers: ['Control'] });
    await d.waitForTimeout(300);
    await clean(d, 'drill');
    await d.click('#btnRapidSubmit');
    await d.waitForSelector('#rapidFeedback:not(.hidden)');
    await d.waitForTimeout(500);
    await clean(d, 'drill-graded');

    assert(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  } catch (e) {
    console.error('FAILED:', e.stack);
    failures++;
  } finally {
    await browser.close();
    try { server.kill(); } catch (_) {}
  }
  console.log(failures ? `\n${failures} TEST(S) FAILED` : '\nALL TESTS PASSED');
  process.exit(failures ? 1 : 0);
})();
