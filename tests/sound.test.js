// The game's sound, measured rather than listened to.
// Run with: node tests/sound.test.js
//
// Every cue is synthesised at play time, so there is no audio file to eyeball and no way
// to hear one from here. Instead each cue is rendered through the real bus in an
// OfflineAudioContext and measured: peak, loudness, length, and brightness (via zero
// crossings). That turns "does this sound good?" into things that can actually be checked:
//
//   * nothing clips, alone or in a pile-up — the limiter has to be doing its job
//   * the levels form a ladder that matches how much each cue MEANS, so the sounds you
//     hear thirty times a hand sit under the ones you hear once
//   * the short cues are short and the big ones are not
//   * a card tick is bright and a thud is not — the two must not have swapped
const { spawn } = require('child_process');
const path = require('path');

const PORT = Number(process.env.PORT_TEST || 3993);
const ROOT = path.join(__dirname, '..');

let failures = 0;
function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); failures++; } else { console.log('ok:', msg); }
}

async function waitForServer(url, timeoutMs = 20000) {
  const started = Date.now();
  for (;;) {
    try { const r = await fetch(url); if (r.ok) return; } catch (e) { /* not up */ }
    if (Date.now() - started > timeoutMs) throw new Error('server did not start');
    await new Promise((r) => setTimeout(r, 150));
  }
}

(async () => {
  let playwright;
  try { playwright = require('playwright'); }
  catch (e) { console.log('SKIP: playwright not installed'); process.exit(0); }

  const server = spawn('node', [path.join(ROOT, 'server.js')], {
    env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore'
  });
  process.on('exit', () => { try { server.kill(); } catch (_) {} });

  const browser = await playwright.chromium.launch();
  try {
    await waitForServer(`http://localhost:${PORT}/`);
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://localhost:${PORT}/`);

    const measured = await page.evaluate(async () => {
      // Render one firing of a cue through the module's own bus and measure the result.
      async function render(fire, seconds) {
        const oc = new OfflineAudioContext(2, 44100 * (seconds || 3), 44100);
        const save = window.AudioContext;
        const S = window.Sound;
        S._attach(null, null);              // drop the live context
        window.AudioContext = function () { return oc; };
        S.setEnabled(true);
        fire(S);
        window.AudioContext = save;
        const buf = await oc.startRendering();
        const d = buf.getChannelData(0);
        let peak = 0, sum = 0, clipped = 0, first = -1, last = 0;
        for (let i = 0; i < d.length; i++) {
          const a = Math.abs(d[i]);
          if (a > peak) peak = a;
          if (a >= 0.999) clipped++;
          sum += d[i] * d[i];
          if (a > 0.004) { last = i; if (first < 0) first = i; }
        }
        let zc = 0;
        for (let i = Math.max(1, first); i < last; i++) if ((d[i - 1] < 0) !== (d[i] < 0)) zc++;
        const len = Math.max(1, last - Math.max(0, first));
        return { peak, rms: Math.sqrt(sum / d.length), clipped,
          durMs: len / 44.1, brightHz: (zc / 2) / (len / 44100) };
      }

      const out = {};
      const cues = {
        place: (S) => S.place(), flip: (S) => S.flip(), deal: (S) => S.deal(0.5),
        settle: (S) => S.settle(3), duelLoss: (S) => S.duel(-2, 12),
        duelWin: (S) => S.duel(12, 12), splat: (S) => S.splat(), lock: (S) => S.lock(),
        correct: (S) => S.correct(), winSmall: (S) => S.win(0.1), winBig: (S) => S.win(1),
        lose: (S) => S.lose(0.5), homerun: (S) => S.homerun()
      };
      for (const [k, fire] of Object.entries(cues)) out[k] = await render(fire);

      // the worst case the game can actually produce at once
      out.pileup = await render((S) => {
        for (let i = 0; i < 10; i++) S.deal(i / 9);
        S.settle(3); S.settle(-2); S.settle(0);
        S.duel(12, 12); S.homerun(); S.splat();
      }, 4);

      // muted really is silent, not just quiet
      out.muted = await render((S) => { S.setEnabled(false); S.homerun(); S.splat(); });
      return out;
    });

    // --- nothing clips, ever ---
    for (const [k, m] of Object.entries(measured)) {
      if (k === 'muted') continue;
      assert(m.clipped === 0 && m.peak < 1,
        `${k} stays inside full scale (peak ${m.peak.toFixed(3)})`);
    }
    assert(measured.pileup.peak < 0.95,
      `a full pile-up — a runout, three groups settling, a duel, a homerun and a splat at once — `
      + `still has headroom (peak ${measured.pileup.peak.toFixed(3)})`);

    // --- silence means silence ---
    assert(measured.muted.peak === 0, 'muting produces actual silence, not a quieter sound');

    // --- the ladder: how loud a cue is should track how much it means ---
    const ladder = ['place', 'flip', 'deal', 'settle', 'duelLoss', 'splat', 'winBig', 'homerun'];
    const peaks = ladder.map((k) => measured[k].peak);
    const rising = peaks.every((v, i) => i === 0 || v >= peaks[i - 1] * 0.92);
    assert(rising,
      'the cues you hear most often are the quietest, rising to the ones you hear once: '
        + ladder.map((k, i) => k + ' ' + peaks[i].toFixed(3)).join(' < '));
    assert(measured.homerun.peak > measured.winBig.peak,
      'a homerun is bigger than an ordinary win');
    assert(measured.winBig.peak > measured.winSmall.peak * 1.2,
      'winning by a lot sounds bigger than scraping it (+1 and +22 used to be identical)');
    assert(measured.duelWin.peak > measured.duelLoss.peak,
      'taking a duel sounds better than dropping one');
    assert(measured.lose.peak < measured.winBig.peak,
      'and losing the hand registers without shouting');

    // --- short things are short ---
    assert(measured.place.durMs < 60, `placing a card is a tick (${Math.round(measured.place.durMs)}ms)`);
    assert(measured.deal.durMs < 90, `so is a card landing (${Math.round(measured.deal.durMs)}ms)`);
    assert(measured.homerun.durMs > 500, `a homerun gets room to ring (${Math.round(measured.homerun.durMs)}ms)`);

    // --- and the right things are bright ---
    assert(measured.deal.brightHz > 1500,
      `a card landing is a bright tick (${Math.round(measured.deal.brightHz)}Hz)`);
    assert(measured.settle.brightHz < 600,
      `a hand settling is a low thud (${Math.round(measured.settle.brightHz)}Hz)`);
    assert(measured.deal.brightHz > measured.settle.brightHz * 2,
      'the tick and the thud have not swapped places');

    assert(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors[0] : ''));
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
