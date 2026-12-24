// Dependency-free test of the ready check over the real HTTP + SSE API.
// Run with: node tests/ready_api.test.js
//
// With three or more people the next hand starts on a ready check rather than the host's
// button. The first tick starts a clock; whoever has not ticked when it runs out sits out
// one hand. The rules worth pinning are who gets dealt in, that sitting out costs nothing
// but the hand, and that it lasts exactly one hand.
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const PORT = Number(process.env.PORT_TEST || 3989);
const ROOT = path.join(__dirname, '..');
const READY = 1200;   // the real one is 10s
const DELAY = 120;    // so is this: how long after the results the option opens

let failures = 0;
function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); failures++; } else { console.log('ok:', msg); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(pathname, body) {
  const res = await fetch(`http://localhost:${PORT}${pathname}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  return res.json();
}

// One seat: its credentials, its stream, and the latest of everything it has been sent.
function seat(code, { playerId, token }) {
  const s = { id: playerId, state: null, hands: [], results: [] };
  s.call = (pathname, extra) => post(pathname, { code, playerId, token, ...extra });
  s.open = () => {
    s.req = http.get(`http://localhost:${PORT}/api/stream?code=${code}&playerId=${playerId}&token=${token}`, (res) => {
      let buf = '';
      res.on('error', () => {});
      res.on('data', (chunk) => {
        buf += chunk;
        const events = buf.split('\n\n');
        buf = events.pop();
        for (const raw of events) {
          const m = raw.match(/event: (\w+)\ndata: (.*)/);
          if (!m) continue;
          const data = JSON.parse(m[2]);
          if (m[1] === 'room_state') s.state = data;
          if (m[1] === 'your_hand') s.hands.push(data.hand);
          if (m[1] === 'results') s.results.push(data);
        }
      });
    });
    s.req.on('error', () => {});
  };
  s.close = () => s.req.destroy();
  s.lock = () => {
    const h = s.hands[s.hands.length - 1];
    return s.call('/api/lock_hand', { assignment: { one: [h[0]], two: h.slice(1, 3), four: h.slice(3, 7) } });
  };
  s.me = () => s.state.players.find((p) => p.id === s.id);
  s.open();
  return s;
}

async function table(names, bots = 0) {
  const created = await post('/api/create_room', { name: names[0], maxPlayers: 4, bots });
  const seats = [seat(created.code, created)];
  for (const name of names.slice(1)) {
    seats.push(seat(created.code, await post('/api/join_room', { code: created.code, name })));
  }
  await sleep(200);
  await seats[0].call('/api/start_game');
  await sleep(200);
  for (const s of seats) await s.lock();
  await sleep(bots ? 1500 : 200);
  return seats;
}

(async () => {
  const server = spawn('node', [path.join(ROOT, 'server.js')], {
    env: { ...process.env, PORT: String(PORT), READY_MS: String(READY), READY_DELAY_MS: String(DELAY) }, stdio: 'ignore' });
  process.on('exit', () => { try { server.kill(); } catch (_) {} });
  const open = [];

  try {
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`http://localhost:${PORT}/`)).ok) break; } catch (e) { await sleep(100); }
    }

    // --- two people: nothing changes ---
    const two = await table(['Ann', 'Bo']);
    open.push(...two);
    assert(two[0].state.phase === 'results' && two[0].state.readyCheck === false, 'two people do not get a ready check');
    assert(!(await two[1].call('/api/ready', { ready: true })).ok, 'and cannot start one');
    assert((await two[0].call('/api/next_hand')).ok, 'the host still deals');

    // --- one person and three bots is one person ---
    const solo = await table(['Sean'], 3);
    open.push(...solo);
    assert(solo[0].state.phase === 'results' && solo[0].state.readyCheck === false, 'bots do not count as people to wait for');

    // --- three people, everyone ticks ---
    const [a, b, c] = await table(['Ann', 'Bo', 'Cy']);
    open.push(a, b, c);
    assert(a.state.readyCheck === true && a.state.readyLeftMs === null, 'three people do, and the clock is not running yet');
    assert(!(await a.call('/api/next_hand')).ok, 'the host cannot deal past it');
    await a.call('/api/ready', { ready: true });
    await sleep(60);
    assert(b.state.readyLeftMs > 0 && b.state.readyLeftMs <= READY, 'the first tick starts the clock for everyone');
    assert(b.state.players.filter((p) => p.ready).length === 1, 'and everyone can see who is in');
    await a.call('/api/ready', { ready: false });
    await sleep(60);
    assert(a.state.readyLeftMs === null, 'taking back the only tick stops it');
    for (const s of [a, b, c]) await s.call('/api/ready', { ready: true });
    await sleep(100);
    assert(a.state.phase === 'arranging' && a.state.handNumber === 2, 'once all three are ready the hand starts without waiting out the clock');
    assert([a, b, c].every((s) => s.hands.length === 2), 'and all three are dealt in');
    for (const s of [a, b, c]) await s.lock();
    await sleep(150);
    assert(a.state.players.every((p) => !p.ready), 'ticks do not carry over to the next round');

    // --- one of them doesn't ---
    const before = { ...c.results[c.results.length - 1].cumulative };
    await a.call('/api/ready', { ready: true });
    await b.call('/api/ready', { ready: true });
    await sleep(READY / 2);
    assert(a.state.phase === 'results', 'with someone missing, the table waits');
    await sleep(READY / 2 + 250);
    assert(a.state.phase === 'arranging' && a.state.handNumber === 3, 'then starts without them');
    assert(c.me().sittingOut === true && c.hands.length === 2, 'they are sitting out and were dealt nothing');
    assert(!(await c.call('/api/lock_hand', { assignment: {} })).ok, 'so they have nothing to lock');
    await a.lock(); await b.lock();
    await sleep(150);
    assert(a.state.phase === 'results', 'the hand finishes without waiting on them');
    const r = c.results[c.results.length - 1];
    assert(r.handNumber === 3 && r.players.length === 2 && r.comparisons.length === 6, 'they still see the result, scored between the two who played');
    assert(r.satOut.length === 1 && r.satOut[0].id === c.id && r.cumulative[c.id] === before[c.id], 'and their total has not moved');

    // --- and it lasts one round ---
    for (const s of [c, a, b]) await s.call('/api/ready', { ready: true });
    await sleep(100);
    assert(c.me().sittingOut === false && c.hands.length === 3, 'ticking next time deals them straight back in');
    for (const s of [a, b, c]) await s.lock();
    await sleep(150);

    // --- one person alone cannot start a hand ---
    await a.call('/api/ready', { ready: true });
    await sleep(READY + 200);
    assert(a.state.phase === 'results' && a.state.readyLeftMs === null && a.me().ready, 'one tick and no company: the table waits and keeps the tick');
    await b.call('/api/ready', { ready: true });
    await sleep(60);
    assert(a.state.phase === 'results' && a.state.readyLeftMs > 0, 'a second tick gives the third a fresh clock');

    // --- reloading during the countdown ---
    c.close();
    await sleep(100);
    assert(a.state.phase === 'results', 'dropping off for a moment does not forfeit the countdown');
    c.open();
    await sleep(150);
    await c.call('/api/ready', { ready: true });
    await sleep(100);
    assert(c.me().sittingOut === false && a.state.phase === 'arranging', 'come back in time and you are dealt in');
    for (const s of [a, b, c]) await s.lock();
    await sleep(150);

    // --- leaving for good ---
    c.close();
    await sleep(READY + 150);
    await a.call('/api/ready', { ready: true });
    await b.call('/api/ready', { ready: true });
    await sleep(100);
    assert(a.state.phase === 'arranging', 'someone long gone is not waited for at all');

    // --- a tick, then gone ---
    await a.lock(); await b.lock();
    c.open();
    await sleep(200);
    await c.call('/api/ready', { ready: true });
    c.close();
    await a.call('/api/ready', { ready: true });
    await sleep(READY + 250);
    assert(a.state.phase === 'results', 'a tick from an empty chair does not get a hand dealt to it');

    // --- the option is held back while the showdown plays ---
    c.open();
    await sleep(150);
    for (const s of [a, b, c]) await s.call('/api/ready', { ready: true });
    await sleep(100);
    for (const s of [a, b, c]) await s.lock();
    assert(!(await a.call('/api/ready', { ready: true })).ok, 'nobody can tick in the first moments of the results');
    await sleep(20);
    assert(a.state.readyOpensInMs > 0 && a.state.readyOpensInMs <= DELAY, 'and every client is told how long until they can');
    await sleep(DELAY + 30);
    assert((await a.call('/api/ready', { ready: true })).ok, 'then it opens');

    // --- auto-ready ---
    await c.call('/api/auto_ready', { on: true });
    await sleep(60);
    assert(c.me().autoReady && !c.me().ready && a.state.phase === 'results', 'auto-ready is a standing wish, not an instant tick');
    await b.call('/api/ready', { ready: true });
    await sleep(READY + 200);
    assert(a.state.phase === 'arranging' && !c.me().sittingOut, 'if the clock runs out first, an auto-ready player is dealt in all the same');
    for (const s of [a, b, c]) await s.lock();
    await sleep(DELAY + 80);
    assert(c.me().autoReady, 'it carries over from hand to hand');
    await c.call('/api/ready', { ready: true });
    await c.call('/api/ready', { ready: false });
    await sleep(60);
    assert(!c.me().autoReady, 'unticking ready by hand switches it off, so "not this one" is respected');
    await c.call('/api/auto_ready', { on: true });
    c.close();
    await a.call('/api/ready', { ready: true });
    await b.call('/api/ready', { ready: true });
    await sleep(READY + 250);
    assert(a.state.phase === 'arranging' && a.state.players.find((p) => p.id === c.id).sittingOut, 'and it does not deal in someone who has left');

    // --- seat checks ---
    assert((await a.call('/api/check_seat')).ok, 'a client can ask whether its seat still exists');
    assert(!(await post('/api/check_seat', { code: 'ZZZZ', playerId: 'x', token: 'y' })).ok, 'and is told when the table is gone');
  } catch (e) {
    console.error('FAILED:', e.stack);
    failures++;
  } finally {
    open.forEach((s) => { try { s.close(); } catch (_) {} });
    try { server.kill(); } catch (_) {}
  }
  console.log(failures ? `\n${failures} TEST(S) FAILED` : '\nALL TESTS PASSED');
  process.exit(failures ? 1 : 0);
})();
