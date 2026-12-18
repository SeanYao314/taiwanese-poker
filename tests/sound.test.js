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
//   * a dealt card has no low end and no hiss, so it reads as a card rather than a drum
//   * a chopped board does not sound like a board lost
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
      // A small FFT, so a cue can be asked where its energy actually sits. Zero-crossing
      // brightness cannot tell a crisp card from a hiss, or a chop from a loss.
      function fft(re, im) {
        const n = re.length;
        for (let i = 1, j = 0; i < n; i++) {
          let bit = n >> 1;
          for (; j & bit; bit >>= 1) j ^= bit;
          j ^= bit;
          if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
        }
        for (let len = 2; len <= n; len <<= 1) {
          const ang = -2 * Math.PI / len;
          for (let i = 0; i < n; i += len) {
            for (let k = 0; k < len / 2; k++) {
              const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
              const ur = re[i + k], ui = im[i + k];
              const vr = re[i + k + len / 2] * wr - im[i + k + len / 2] * wi;
              const vi = re[i + k + len / 2] * wi + im[i + k + len / 2] * wr;
              re[i + k] = ur + vr; im[i + k] = ui + vi;
              re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
            }
          }
        }
      }

      function spectrum(d, from, count, sr) {
        const N = 8192;
        const re = new Float64Array(N), im = new Float64Array(N);
        const n = Math.min(count, N);
        for (let i = 0; i < n; i++) {
          const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / Math.max(1, n - 1));
          re[i] = (d[from + i] || 0) * w;
        }
        fft(re, im);
        const half = N / 2, mag = new Float64Array(half);
        for (let i = 0; i < half; i++) mag[i] = Math.hypot(re[i], im[i]);
        const hz = (i) => i * sr / N;
        let tot = 0, peakI = 1;
        const band = { sub: 0, low: 0, mid: 0, high: 0, air: 0 };
        for (let i = 1; i < half; i++) {
          const f = hz(i), e = mag[i] * mag[i];
          tot += e;
          if (mag[i] > mag[peakI]) peakI = i;
          if (f < 200) band.sub += e;
          else if (f < 800) band.low += e;
          else if (f < 2500) band.mid += e;
          else if (f < 8000) band.high += e;
          else band.air += e;
        }
        const pct = (v) => tot ? v / tot * 100 : 0;
        return { peakHz: hz(peakI), sub: pct(band.sub), low: pct(band.low),
          mid: pct(band.mid), high: pct(band.high), air: pct(band.air) };
      }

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
          durMs: len / 44.1, brightHz: (zc / 2) / (len / 44100),
          ...spectrum(d, Math.max(0, first), len, 44100) };
      }

      const REPEATS = 5;
      async function measure(fire, seconds) {
        const runs = [];
        for (let i = 0; i < REPEATS; i++) runs.push(await render(fire, seconds));
        const med = {};
        for (const k of Object.keys(runs[0])) {
          const v = runs.map((r) => r[k]).sort((a, b) => a - b);
          med[k] = v[Math.floor(REPEATS / 2)];
        }
        med.minPeak = Math.min(...runs.map((r) => r.peak));
        med.maxPeak = Math.max(...runs.map((r) => r.peak));
        return med;
      }

      const out = {};
      const cues = {
        place: (S) => S.place(), flip: (S) => S.flip(), deal: (S) => S.deal(0.5),
        settle: (S) => S.settle(3), settleLoss: (S) => S.settle(-3),
        settleChop: (S) => S.settle(0), settleSplit: (S) => S.settle(0, { split: true }),
        duelDraw: (S) => S.duel(0, 12), duelLoss: (S) => S.duel(-2, 12),
        duelWin: (S) => S.duel(12, 12), splat: (S) => S.splat(), lock: (S) => S.lock(),
        correct: (S) => S.correct(), winSmall: (S) => S.win(0.1), winBig: (S) => S.win(1),
        lose: (S) => S.lose(0.5), homerun: (S) => S.homerun()
      };
      for (const [k, fire] of Object.entries(cues)) out[k] = await measure(fire);

      // the worst case the game can actually produce at once
      out.runout = await measure((S) => {
        for (let i = 0; i < 10; i++) S.deal(i / 9);
      }, 2);
      out.pileup = await measure((S) => {
        for (let i = 0; i < 10; i++) S.deal(i / 9);
        S.settle(3); S.settle(-2); S.settle(0);
        S.duel(12, 12); S.homerun(); S.splat();
      }, 4);

      // muted really is silent, not just quiet
      out.muted = await measure((S) => { S.setEnabled(false); S.homerun(); S.splat(); });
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

    // --- a card sounds like a card, not like a drum ---
    // The old deal was a 145Hz tone with a tick on top: a fifth of its energy below 200Hz,
    // and ten of them in a runout piled into a bass pulse. A playing card has no thud in it.
    for (const k of ['deal', 'place']) {
      assert(measured[k].sub < 3,
        `${k} has no low thud in it (${measured[k].sub.toFixed(1)}% below 200Hz)`);
      assert(measured[k].peakHz > 900,
        `the loudest part of ${k} is the card, not a tone underneath it `
        + `(${Math.round(measured[k].peakHz)}Hz)`);
      assert(measured[k].air < 2,
        `${k} stays out of hiss territory (${measured[k].air.toFixed(1)}% above 8kHz)`);
      assert(measured[k].mid + measured[k].high > 70,
        `${k} is carried by the band a card actually lives in `
        + `(${Math.round(measured[k].mid + measured[k].high)}% between 800Hz and 8kHz)`);
    }
    assert(measured.runout.sub < 5,
      `ten cards in a row do not accumulate into a bass pulse `
      + `(${measured.runout.sub.toFixed(1)}% below 200Hz)`);
    assert(measured.deal.peakHz > measured.flip.peakHz * 1.15,
      'a card landing is sharper than a card turning over');

    // every card is slightly different, but none may be so loud it breaks the ladder
    // or so quiet it goes missing from the runout
    assert(measured.deal.maxPeak < measured.settle.peak,
      `even the loudest dealt card stays under a group settling `
      + `(${measured.deal.maxPeak.toFixed(3)} vs ${measured.settle.peak.toFixed(3)})`);
    assert(measured.place.minPeak > 0.012,
      `and the quietest placed card is still audible (${measured.place.minPeak.toFixed(3)})`);

    // --- a chop is not a loss ---
    // Both used to be a single low note of the same timbre, 27Hz apart, with 99.9% of their
    // energy under 200Hz. A chopped board sounded exactly like a board lost.
    assert(measured.settleChop.peakHz > measured.settleLoss.peakHz * 1.4,
      `a chop sits well clear of the loser's register `
      + `(${Math.round(measured.settleChop.peakHz)}Hz vs ${Math.round(measured.settleLoss.peakHz)}Hz)`);
    assert(measured.settleChop.sub < 5 && measured.settleLoss.sub > 90,
      'and it is not the same sound an octave up: the loss is all bottom end, the chop none');
    assert(Math.abs(measured.settleChop.peak - measured.settle.peak) < measured.settle.peak * 0.25,
      'a chop is still the same size as any other group settling, just a different shape');
    assert(measured.settleSplit.peak < measured.settle.peak * 1.35,
      `a board each does not land louder than a board won `
      + `(${measured.settleSplit.peak.toFixed(3)} vs ${measured.settle.peak.toFixed(3)})`);
    assert(measured.settleSplit.durMs < measured.duelLoss.durMs,
      'nor does the commonest nil result become the longest sound in the showdown');
    assert(measured.duelDraw.peakHz > measured.duelLoss.peakHz * 1.08
      && measured.duelDraw.peak < measured.duelLoss.peak,
      'a drawn duel reads as its own thing, and quieter than one actually lost');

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
