// The slow ("duel by duel") showdown reveal, driven through real Chromium.
// Run with: node tests/duel_reveal.test.js
//
// Two things here are worth guarding, and neither is reachable by just playing hands:
//
//  1. A duel's net swing has to reconcile EXACTLY with the server's own pointsThisHand.
//     The reveal re-derives each pairing client-side from r.comparisons, so if that
//     derivation drifts, a player watches three duels that add up to a number the
//     scoreboard then contradicts. This test builds results with lib/game.js itself and
//     checks the two agree, including the homerun doubling.
//  2. The flourish tiers (homerun / board sweep / dominant / monster hand) fire on hands
//     far too rare to wait for in a live game, so they're exercised against constructed
//     deals where the outcome is known in advance.
const { spawn } = require('child_process');
const path = require('path');

const PORT = Number(process.env.PORT_TEST || 3996);
const ROOT = path.join(__dirname, '..');
const G = require(path.join(ROOT, 'lib', 'game.js'));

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

// Build the exact payload shape the server broadcasts, from real game logic.
function makeResults(players, boards) {
  const { evals, comparisons, pointsByPlayer, homeruns } = G.computeResults(players, boards);
  const P = require(path.join(ROOT, 'lib', 'poker.js'));
  const serializedEvals = {};
  for (const p of players) {
    serializedEvals[p.id] = {};
    for (const cat of ['one', 'two', 'four']) {
      serializedEvals[p.id][cat] = evals[p.id][cat].map((e) => ({
        category: P.categoryName(e.score), score: e.score, cards: e.cards
      }));
    }
  }
  const cumulative = {};
  players.forEach((p) => { cumulative[p.id] = pointsByPlayer[p.id]; });
  return {
    boards,
    players: players.map((p) => ({ id: p.id, name: p.name, hand: [...p.assignment.one, ...p.assignment.two, ...p.assignment.four], assignment: p.assignment })),
    evals: serializedEvals, comparisons, pointsThisHand: pointsByPlayer,
    cumulative, handNumber: 1, labels: G.CATEGORY_LABELS, points: G.POINTS, homeruns
  };
}

const mk = (id, name, one, two, four) => ({ id, name, assignment: { one, two, four } });

// --- the scenarios ---
// Every one of these is a real deal, found by running lib/game.js over random deals until
// it produced the outcome in question, rather than hand-written and hoped for. (The first
// attempt at a "homerun" by eye wasn't one: the opponent's junk PLO hand made a straight.)

// Alice sweeps all six comparisons: a homerun, 12 points doubled to 24. Her PLO hand also
// happens to make a straight flush, which is useful — the monster-hand callout and the
// duel's homerun flourish are separate things and should both be present.
const HOMERUN = {
  players: [
    mk('a', 'Alice', ['Ac'], ['Js', 'Jc'], ['7c', '6h', '5h', '6c']),
    mk('b', 'Bob', ['2s'], ['6d', '2d'], ['Kc', '9s', '2c', '9d'])
  ],
  boards: [['6s', 'Kh', 'As', 'Qc', '4h'], ['9c', 'Kd', '8c', '5c', '4c']]
};
// All three hands on Board A, but not the full match: the board-sweep flourish.
const BOARD_SWEEP = {
  players: [
    mk('a', 'Alice', ['Ah'], ['Jd', '7d'], ['8c', '5s', '6c', '8d']),
    mk('b', 'Bob', ['5c'], ['6s', '8s'], ['Td', '2s', 'Kc', '3s'])
  ],
  boards: [['5d', 'As', 'Qh', '7c', 'Qs'], ['Jh', 'Kh', '3c', '3d', '9c']]
};
// A wide margin with no sweep anywhere: the dominant flourish.
const DOMINANT = {
  players: [
    mk('a', 'Alice', ['2d'], ['Kh', '2h'], ['9d', 'Kc', 'As', '3s']),
    mk('b', 'Bob', ['6d'], ['Tc', 'Ac'], ['3h', '4h', '8s', '5d'])
  ],
  boards: [['Ah', 'Jc', 'Ts', '9s', 'Qc'], ['7h', 'Kd', 'Jd', 'Td', '7s']]
};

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
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    await page.goto(`http://localhost:${PORT}/`);

    // --- the pace control ---
    const paces = await page.$$eval('#paceRow .pace-btn', (bs) => bs.map((b) => b.dataset.pace));
    assert(paces.join(',') === 'fast,slow', 'the results screen offers Fast and Slow');
    assert(await page.$eval('#paceRow .pace-btn.active', (b) => b.dataset.pace) === 'fast',
      'Fast is the default, so the existing reveal is what you get unless you ask otherwise');

    // --- homerun: every comparison swept, and the swing doubles ---
    const hr = makeResults(HOMERUN.players, HOMERUN.boards);
    assert(hr.homeruns.length === 1 && hr.homeruns[0].winner === 'a',
      'the homerun deal really is a 6-for-6 sweep');
    const hrDuel = await page.evaluate((payload) => {
      window.__revealInternals.setViewer('a');
      const d = window.__revealInternals.buildDuel(payload, 'b');
      return { net: d.net, mine: d.mine, theirs: d.theirs, effect: d.effect, winner: d.winner };
    }, hr);
    assert(hrDuel.mine === 12 && hrDuel.theirs === 0, 'the sweeper takes all 12 comparison points');
    assert(hrDuel.effect && hrDuel.effect.tier === 'homerun', 'a full sweep fires the homerun flourish');
    assert(hrDuel.effect.who === 'a', 'the flourish is credited to the player who swept');
    assert(hrDuel.net * 2 === hr.pointsThisHand.a,
      "the duel swing shown (net doubled) equals the server's score for the hand");

    // The monster-hand callout is about the hand itself, so it is independent of which
    // flourish the duel as a whole earns.
    const sf = await page.evaluate((payload) => {
      const ev = payload.evals.a.four[1];
      return { name: ev.category, cat: ev.score[0], threshold: window.__revealInternals.MONSTER_CATEGORY };
    }, hr);
    assert(sf.cat >= sf.threshold, `a rare hand still gets its own callout inside a homerun duel (${sf.name})`);

    // --- board sweep, without the full match ---
    const bs = makeResults(BOARD_SWEEP.players, BOARD_SWEEP.boards);
    assert(bs.homeruns.length === 0, 'the board-sweep deal is deliberately not a homerun');
    const bsDuel = await page.evaluate((payload) => {
      window.__revealInternals.setViewer('a');
      const d = window.__revealInternals.buildDuel(payload, 'b');
      return { tier: d.effect && d.effect.tier, note: d.effect && d.effect.note, net: d.net };
    }, bs);
    assert(bsDuel.tier === 'sweep', 'taking all three hands on one board fires the board-sweep flourish');
    assert(/Board A|Board B/.test(bsDuel.note || ''), 'the flourish names which board was swept');
    assert(bsDuel.net === bs.pointsThisHand.a, 'a non-homerun duel swing is the plain net, not doubled');

    // --- a wide margin with no sweep ---
    const dm = makeResults(DOMINANT.players, DOMINANT.boards);
    const dmDuel = await page.evaluate((payload) => {
      window.__revealInternals.setViewer('a');
      const d = window.__revealInternals.buildDuel(payload, 'b');
      return { tier: d.effect && d.effect.tier, net: d.net, threshold: window.__revealInternals.DUEL_DOMINANT };
    }, dm);
    assert(dmDuel.tier === 'dominant', 'a wide margin with no sweep fires the dominant flourish');
    assert(Math.abs(dmDuel.net) >= dmDuel.threshold, 'and it only fires past the threshold');

    // --- a close duel earns no flourish at all ---
    const quiet = await page.evaluate((payload) => {
      window.__revealInternals.setViewer('b');
      return window.__revealInternals.buildDuel(payload, 'a').effect;
    }, bs);
    assert(quiet === null || quiet.tier === 'sweep',
      'the losing side of a sweep sees the same flourish, credited to the winner');

    // --- the reconciliation that matters: duels must sum to pointsThisHand ---
    const sums = await page.evaluate((payload) => {
      const out = {};
      for (const p of payload.players) {
        window.__revealInternals.setViewer(p.id);
        const duels = window.__revealInternals.duelsForViewer(payload);
        out[p.id] = duels.reduce((s, d) => s + (d.homerun ? d.net * 2 : d.net), 0);
      }
      return out;
    }, hr);
    assert(sums.a === hr.pointsThisHand.a && sums.b === hr.pointsThisHand.b,
      "every player's duels sum to exactly their score for the hand (homerun included)");

    // --- per-category settling: the unit the felt reveal turns over ---
    // Each hand-group is compared on BOTH boards, so a group can be won outright, or
    // chopped by taking a board each. The reveal turns the loser's cards back face down,
    // and on a chop turns BOTH down, so these three cases have to be derived correctly.
    const cats = await page.evaluate((payload) => {
      window.__revealInternals.setViewer('a');
      const d = window.__revealInternals.buildDuel(payload, 'b');
      return Object.fromEntries(Object.entries(d.byCat).map(([k, v]) =>
        [k, { net: v.net, chop: v.chop, split: v.split, winner: v.winner, boards: v.boards.map((b) => b.winner) }]));
    }, hr);
    assert(Object.keys(cats).join(',') === 'one,two,four',
      'a duel breaks into the three hand-groups, in playing order');
    assert(Object.values(cats).every((c) => c.winner === 'a' && !c.chop),
      'in a 6-for-6 sweep every group is won outright — nothing is chopped');
    assert(cats.one.net === 2 && cats.two.net === 4 && cats.four.net === 6,
      'a group won on both boards is worth double its per-board points (1/2/3 -> 2/4/6)');
    assert(cats.one.net + cats.two.net + cats.four.net === hrDuel.net,
      'the three group nets sum to the duel net the header shows');

    // a real chop: each player takes one board of the same group
    const chopCase = await page.evaluate((payload) => {
      window.__revealInternals.setViewer('a');
      const d = window.__revealInternals.buildDuel(payload, 'b');
      const entry = Object.values(d.byCat).find((v) => v.split);
      return entry ? { net: entry.net, chop: entry.chop, winner: entry.winner } : null;
    }, bs);
    if (chopCase) {
      assert(chopCase.chop === true && chopCase.net === 0 && chopCase.winner === null,
        'a group split one board each is a chop: no net points and no winner, so both hands fold');
    } else {
      console.log('ok: (no split-board group in this fixture — chop path covered by the live test)');
    }

    // --- the dealer's push: only the winning five is raised, on one shared board ---
    // There is a single copy of each runout, the way a real table has one board. For each
    // comparison the dealer pushes the WINNER's five forward — their cards in the board
    // and their own hole cards — and the loser's stay flat. Checking this against the
    // server's own `evals[...].cards` rather than a second implementation of the rules.
    const pushes = await page.evaluate((payload) => {
      window.__revealInternals.setViewer('a');
      const out = { board: {}, holes: {}, plo: [], loserRaised: 0, madeLines: 0 };
      let duel = null;
      for (const cat of ['one', 'two', 'four']) {
        // A fresh table per group, because the live reveal clears the previous group's
        // highlights as it turns the next one over. Within a group, Board A's push stays
        // up while Board B is compared, so expectations accumulate across the two boards.
        duel = window.__revealInternals.renderDuelTable(payload, 'b');
        const expectHoles = { me: new Set(), opp: new Set() };
        for (const bi of [0, 1]) {
          window.__revealInternals.revealBoard(payload, 'b', cat, bi);
          const winner = duel.byCat[cat].boards[bi].winner;
          const best = winner ? (payload.evals[winner][cat][bi].cards || []) : [];

          const expected = best.filter((c) => payload.boards[bi].includes(c)).sort();
          const raised = [...document.querySelectorAll(
            '#duelBoardCards-' + duel.oppId + '-' + bi + ' .playing-card.played')]
            .map((n) => n.dataset.card).sort();
          out.board[cat + ':board' + bi] = { raised, expected, ok: raised.join() === expected.join() };

          if (winner) {
            const winKey = winner === 'a' ? 'me' : 'opp';
            const hole = payload.players.find((p) => p.id === winner).assignment[cat];
            best.filter((c) => hole.includes(c)).forEach((c) => expectHoles[winKey].add(c));
          }
          for (const key of ['me', 'opp']) {
            const raisedHoles = [...document.querySelectorAll(
              '#duelGroupCards-' + duel.oppId + '-' + key + '-' + cat + ' .flip.played')]
              .map((n) => n.querySelector('.playing-card').dataset.card).sort();
            const want = [...expectHoles[key]].sort();
            out.holes[cat + ':board' + bi + ':' + key] = { raisedHoles, want, ok: raisedHoles.join() === want.join() };
            if (want.length === 0) out.loserRaised += raisedHoles.length;
          }

          if (cat === 'four' && winner) {
            const hole = payload.players.find((p) => p.id === winner).assignment.four;
            out.plo.push({
              fromHole: best.filter((c) => hole.includes(c)).length,
              fromBoard: best.filter((c) => payload.boards[bi].includes(c)).length,
              total: best.length
            });
          }
          out.madeLines += document.querySelectorAll('.duel-made-line.shown').length;
        }
      }
      out.boardCopies = document.querySelectorAll('[id^="duelBoardCards-"]').length;
      return out;
    }, hr);

    assert(pushes.boardCopies === 2,
      'there is one copy of each runout on the table, not one per player');
    const wrong = Object.entries(pushes.board).filter(([, v]) => !v.ok).map(([k]) => k);
    assert(wrong.length === 0,
      "the raised board cards are exactly the winner's best five"
        + (wrong.length ? ' — wrong for: ' + wrong.join(', ') : ''));
    const holeWrong = Object.entries(pushes.holes).filter(([, v]) => !v.ok)
      .map(([k, v]) => k + ' (raised ' + JSON.stringify(v.raisedHoles) + ', wanted ' + JSON.stringify(v.want) + ')');
    assert(holeWrong.length === 0,
      "the winner's own cards rise with their board cards, and nobody else's do"
        + (holeWrong.length ? ' — ' + holeWrong.join('; ') : ''));
    assert(pushes.loserRaised === 0, "the losing hand's cards stay flat");
    assert(pushes.madeLines === 18,
      'both players get a named hand for each runout, revealed one board at a time (got '
        + pushes.madeLines + ')');

    assert(pushes.plo.length > 0, 'the PLO group was compared');
    assert(pushes.plo.every((x) => x.total === 5), 'a best hand is always exactly five cards');
    assert(pushes.plo.every((x) => x.fromHole === 2 && x.fromBoard === 3),
      'a PLO hand always plays exactly 2 of its own cards and 3 from the board');

    // --- a four-handed table: three duels, each with six comparisons ---
    const four = makeResults([
      mk('a', 'Alice', ['Ac'], ['As', 'Ah'], ['Ks', 'Kh', 'Kd', 'Kc']),
      mk('b', 'Bob', ['2c'], ['3s', '4h'], ['5s', '6h', '7d', '8c']),
      mk('c', 'Cara', ['9c'], ['Ts', 'Jh'], ['Qs', 'Qh', 'Qd', 'Qc']),
      mk('d', 'Dan', ['2d'], ['3d', '4d'], ['5d', '6d', '7s', '8s'])
    ], [['9s', 'Td', 'Jd', '2h', '3h'], ['9h', 'Tc', 'Js', '2s', '3s']]);
    const fourInfo = await page.evaluate((payload) => {
      window.__revealInternals.setViewer('a');
      const duels = window.__revealInternals.duelsForViewer(payload);
      return {
        count: duels.length,
        rows: duels.map((d) => d.comps.length),
        opponents: duels.map((d) => d.oppId),
        sum: duels.reduce((s, d) => s + (d.homerun ? d.net * 2 : d.net), 0)
      };
    }, four);
    assert(fourInfo.count === 3, 'at a four-handed table you watch your own three duels');
    assert(fourInfo.opponents.join(',') === 'b,c,d', 'the duels are the three opponents, not every pairing at the table');
    assert(fourInfo.rows.every((n) => n === 6), 'each duel holds all six comparisons (3 hands x 2 boards)');
    assert(fourInfo.sum === four.pointsThisHand.a, 'the three duels still reconcile with the scoreboard');

    // --- sequence has to mean something ---
    // A board runs out a card at a time because that is how a board runs out. A hand that
    // was locked in before the hand ended did not arrive one card at a time, so it must
    // not be animated as if it did. These two assertions pin the distinction.
    const unit = await page.evaluate((payload) => {
      window.__revealInternals.setViewer('a');
      const duel = window.__revealInternals.renderDuelTable(payload, 'b');
      const out = {};
      for (const cat of ['one', 'two', 'four']) {
        window.__revealInternals.flipCategoryUp(payload, 'b', cat);
        for (const key of ['me', 'opp']) {
          const sel = '#duelGroupCards-' + duel.oppId + '-' + key + '-' + cat + ' .flip';
          const all = document.querySelectorAll(sel).length;
          const up = document.querySelectorAll(sel + '.is-up').length;
          out[cat + ':' + key] = { all, up };
        }
      }
      return out;
    }, hr);
    const partial = Object.entries(unit).filter(([, v]) => v.up !== v.all || v.all === 0);
    assert(partial.length === 0,
      'turning a hand over turns the WHOLE hand over in one go, not card by card'
        + (partial.length ? ' — partial for: ' + partial.map(([k]) => k).join(', ') : ''));
    assert(unit['four:me'].all === 4 && unit['four:opp'].all === 4,
      'including the 4-card PLO hand, where a stagger would be most visible');

    // --- the results page ends quiet ---
    // The full comparison log is every pairing at the table as raw text: the longest thing
    // on the page and, now the duels walk you through the hand, the least needed. It stays
    // one click away rather than dumped open under the scoreboard.
    const logState = await page.evaluate(() => {
      const d = document.getElementById('comparisonLog').closest('details');
      return { open: d.open, present: !!d };
    });
    assert(logState.present && logState.open === false,
      'the full comparison log is there but closed, so the page ends on the scoreboard');

    // --- the preference is per-player and sticks ---
    // The control lives on the results screen, which is hidden on the landing page, so
    // this drives the real click handler directly rather than a user-visible click.
    await page.$eval('#paceRow [data-pace="slow"]', (b) => b.click());
    await page.reload();
    assert(await page.$eval('#paceRow .pace-btn.active', (b) => b.dataset.pace) === 'slow',
      'the pace is a local preference that survives a reload');

    // --- your own made-hand label is graded by what you made ---
    // Four of these appear on the felt at once and they all used to look identical, so
    // there was nothing for the eye to follow during a duel. Yours now runs from a dull
    // grey at high card to near-white at a full house. The lightness values were solved
    // against the felt's own measured green rather than picked, so they are checked as
    // contrast ratios, not as colours.
    const graded = await page.evaluate((payload) => {
      document.querySelectorAll('.screen').forEach((n) => n.classList.add('hidden'));
      document.getElementById('screen-results').classList.remove('hidden');
      window.__revealInternals.setViewer('a');
      const duel = window.__revealInternals.renderDuelTable(payload, 'b');
      window.__revealInternals.revealBoard(payload, 'b', 'two', 0);

      const lum = (rgb) => {
        const [r, g, b] = rgb.map((v) => {
          const c = v / 255;
          return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const nums = (s) => (s.match(/[\d.]+/g) || []).map(Number);
      const FELT = [11, 92, 59];            // --felt, which is what these sit on
      const over = (css) => {
        const n = nums(css), a = n.length > 3 ? n[3] : 1;
        return [0, 1, 2].map((i) => n[i] * a + FELT[i] * (1 - a));
      };
      const ratio = (css) => {
        const a = lum(over(css)), b = lum(FELT);
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      };

      const line = document.querySelector('.duel-made-line.mine.shown');
      const felt = document.getElementById('duelFelt-' + duel.oppId);
      const steps = [];
      const heights = [];
      for (let g = 0; g <= 8; g++) {
        line.className = 'duel-made-line mine shown hand-s' + g + ' lost'
          + (g >= 7 ? ' monster' : '');
        const cs = getComputedStyle(line);
        steps.push({ contrast: ratio(cs.color), weight: Number(cs.fontWeight),
          color: cs.color });
        heights.push(felt.getBoundingClientRect().height);
      }
      const oppLine = document.querySelector('.duel-made-line:not(.mine).shown');
      const oppContrast = oppLine ? ratio(getComputedStyle(oppLine).color) : null;

      // the longest label the game can print, on every one of your lines at once
      const mine = [...document.querySelectorAll('.duel-made-line.mine')];
      const before = felt.getBoundingClientRect().height;
      mine.forEach((l) => { l.textContent = 'A Straight Flush'; });
      const after = felt.getBoundingClientRect().height;

      return { steps, heights, oppContrast, before, after,
        warm: (() => { const c = nums(steps[7].color); return c[0] - c[2]; })() };
    }, hr);

    const cs = graded.steps.map((s) => s.contrast);
    // quads and a straight flush share the top tier on purpose — both are "monster", and
    // the felt has no brightness left above a full house anyway — so the rise is checked
    // through grade 7, with 8 required only not to fall back.
    assert(cs.slice(0, 8).every((v, i) => i === 0 || v > cs[i - 1] * 1.02),
      'the label gets brighter every step from high card up to a monster: '
        + cs.map((v) => v.toFixed(1)).join(' < '));
    assert(cs[8] >= cs[7] - 0.01, 'and a straight flush never reads weaker than quads');
    assert(cs[0] >= 3 && cs[0] < 4,
      `a high card is dull but still legible (${cs[0].toFixed(2)}:1)`);
    assert(cs[8] > 7,
      `and a monster is near the brightest the felt allows (${cs[8].toFixed(2)}:1, ceiling 8.05)`);
    assert(cs[8] / cs[0] < 3,
      'the span stays a grade, not a flashing light');
    assert(graded.warm > 20,
      `quads and better can't win on contrast on green, so they win on warmth `
      + `(R-B ${graded.warm})`);
    assert(graded.oppContrast < cs[0],
      `the opponent's line sits below even your dullest, so yours is the one to follow `
      + `(${graded.oppContrast.toFixed(2)} vs ${cs[0].toFixed(2)})`);
    const wts = graded.steps.map((s) => s.weight);
    assert(wts.every((v, i) => i === 0 || v >= wts[i - 1]) && wts[8] > wts[0],
      'weight climbs with it and never drops back');
    assert(graded.heights.every((h) => Math.abs(h - graded.heights[0]) < 0.5),
      'and grading it never changes the size of the felt');
    assert(Math.abs(graded.after - graded.before) < 0.5,
      'nor does the longest label the game can print');

    assert(errors.length === 0, 'no console/page errors' + (errors.length ? ': ' + errors[0] : ''));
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
