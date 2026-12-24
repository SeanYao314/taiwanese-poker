// Dependency-free end-to-end test of the tomato rules over the real HTTP + SSE API.
// Run with: node tests/tomato_api.test.js
//
// Throwing is purely cosmetic — it never touches a hand, the clock or the score — so what
// matters is the gating: you cannot throw at someone who isn't actually slow, at someone
// who has already locked, at yourself, or ten times a second. Those are the things that
// would turn a joke into a way to grief a table. Three per player per hand is the ceiling.
//
// The thresholds are read from the environment so this runs in a couple of seconds rather
// than waiting out the real 20 and 30.
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const PORT = Number(process.env.PORT_TEST || 3995);
const ROOT = path.join(__dirname, '..');
const AFTER = 900;        // "slow" threshold for this run
const BOT_AFTER = 1500;   // bots' own, longer
const COOLDOWN = 400;

let failures = 0;
function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); failures++; } else { console.log('ok:', msg); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function post(pathname, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {});
    const req = http.request({ hostname: 'localhost', port: PORT, path: pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => { try { resolve(JSON.parse(s)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function connect(code, id, token) {
  const seen = [];
  const req = http.get(`http://localhost:${PORT}/api/stream?code=${code}&playerId=${id}&token=${token}`, (res) => {
    let buf = '';
    res.on('data', (chunk) => {
      buf += chunk.toString();
      const events = buf.split('\n\n');
      buf = events.pop();
      for (const raw of events) {
        const name = (raw.split('\n').find((l) => l.startsWith('event:')) || '').slice(7).trim();
        const data = (raw.split('\n').find((l) => l.startsWith('data:')) || '').slice(5).trim();
        if (name) seen.push({ name, payload: data ? JSON.parse(data) : null });
      }
    });
  });
  return { close: () => req.destroy(), seen, of: (n) => seen.filter((e) => e.name === n) };
}

async function waitForServer(url, timeoutMs = 20000) {
  const started = Date.now();
  for (;;) {
    try { const r = await fetch(url); if (r.ok) return; } catch (e) { /* not up */ }
    if (Date.now() - started > timeoutMs) throw new Error('server did not start');
    await sleep(120);
  }
}

(async () => {
  const server = spawn('node', [path.join(ROOT, 'server.js')], {
    env: { ...process.env, PORT: String(PORT),
      TOMATO_AFTER_MS: String(AFTER), BOT_TOMATO_AFTER_MS: String(BOT_AFTER),
      TOMATO_COOLDOWN_MS: String(COOLDOWN) },
    stdio: 'ignore'
  });
  process.on('exit', () => { try { server.kill(); } catch (_) {} });

  let a = null, b = null;
  try {
    await waitForServer(`http://localhost:${PORT}/`);

    // --- two humans at a table ---
    const created = await post('/api/create_room', { name: 'Alice', maxPlayers: 4, bots: 0 });
    assert(created.ok, 'room created');
    const joined = await post('/api/join_room', { code: created.code, name: 'Bob' });
    assert(joined.ok, 'second player joined');
    a = connect(created.code, created.playerId, created.token);
    b = connect(created.code, joined.playerId, joined.token);
    await sleep(250);
    await post('/api/start_game', { code: created.code, playerId: created.playerId, token: created.token });
    await sleep(350);

    // --- nobody is slow yet ---
    const early = await post('/api/throw_tomato', {
      code: created.code, playerId: created.playerId, token: created.token, targetId: joined.playerId });
    assert(!early.ok, 'a tomato is refused while the target is still within their time');

    // --- and the clients know it, from the server's own clock ---
    const state = a.of('room_state').slice(-1)[0].payload;
    assert(typeof state.arrangingMs === 'number' && typeof state.tomatoAfterMs === 'number',
      'room state carries the arranging clock and the threshold, so every client agrees when a seat is fair game');
    assert(state.tomatoAfterMs === AFTER, 'the threshold the clients see is the one the server enforces');

    await sleep(AFTER + 150);

    assert(!(await post('/api/throw_tomato', {
      code: created.code, playerId: created.playerId, token: created.token, targetId: created.playerId })).ok,
      'you cannot throw one at yourself');

    const hit = await post('/api/throw_tomato', {
      code: created.code, playerId: created.playerId, token: created.token, targetId: joined.playerId });
    assert(hit.ok, 'once a seat is genuinely slow, the throw lands');

    await sleep(200);
    const got = b.of('tomato');
    assert(got.length === 1, "the target's client is told about it");
    assert(got[0].payload.to === joined.playerId && got[0].payload.from === created.playerId,
      'the event names who threw it and who it is aimed at');
    assert(typeof got[0].payload.seed === 'number',
      'and carries a seed, so the splat is the same shape on every screen that draws it');
    assert(a.of('tomato').length === 1,
      'the whole table sees it, not just the target — the point is that everyone is watching');

    // --- not ten a second ---
    const spam = await post('/api/throw_tomato', {
      code: created.code, playerId: created.playerId, token: created.token, targetId: joined.playerId });
    assert(!spam.ok, 'a second throw inside the cooldown is refused');
    await sleep(COOLDOWN + 120);
    assert((await post('/api/throw_tomato', {
      code: created.code, playerId: created.playerId, token: created.token, targetId: joined.playerId })).ok,
      'and allowed again once the cooldown is up');

    // --- and not more than three a round ---
    const throwOne = () => post('/api/throw_tomato', {
      code: created.code, playerId: created.playerId, token: created.token, targetId: joined.playerId });
    await sleep(COOLDOWN + 120);
    const third = await throwOne();
    assert(third.ok && third.left === 0, 'the third lands, and the thrower is told that was the last');
    await sleep(COOLDOWN + 120);
    const fourth = await throwOne();
    assert(!fourth.ok && /next hand/i.test(fourth.error), 'a fourth is refused until the next hand');
    assert(b.of('tomato').length === 3, 'so the target gets three from one player, and no more');
    const other = await post('/api/throw_tomato', {
      code: created.code, playerId: joined.playerId, token: joined.token, targetId: created.playerId });
    assert(other.ok && other.left === 2, 'the limit is per player: someone else still has theirs');

    // --- a locked seat is not holding anyone up ---
    const hand = b.of('your_hand')[0].payload.hand;
    await post('/api/lock_hand', { code: created.code, playerId: joined.playerId, token: joined.token,
      assignment: { one: [hand[0]], two: [hand[1], hand[2]], four: [hand[3], hand[4], hand[5], hand[6]] } });
    await sleep(200);
    await sleep(COOLDOWN + 120);
    assert(!(await post('/api/throw_tomato', {
      code: created.code, playerId: created.playerId, token: created.token, targetId: joined.playerId })).ok,
      'once they lock in, they stop being a target');

    // --- the count refills with the next deal ---
    const mine = a.of('your_hand')[0].payload.hand;
    await post('/api/lock_hand', { code: created.code, playerId: created.playerId, token: created.token,
      assignment: { one: [mine[0]], two: [mine[1], mine[2]], four: [mine[3], mine[4], mine[5], mine[6]] } });
    await post('/api/next_hand', { code: created.code, playerId: created.playerId, token: created.token });
    await sleep(AFTER + 200);
    const refilled = await throwOne();
    assert(refilled.ok && refilled.left === 2, 'a new hand brings three new tomatoes');

    a.close(); b.close();

    // --- bots, left waiting, make their own feelings known ---
    const solo = await post('/api/create_room', { name: 'Sean', maxPlayers: 3, bots: 2 });
    assert(solo.ok, 'room with two bots created');
    const s = connect(solo.code, solo.playerId, solo.token);
    await sleep(250);
    await post('/api/start_game', { code: solo.code, playerId: solo.playerId, token: solo.token });

    await sleep(AFTER + 250);
    assert(s.of('tomato').length === 0, 'bots are more patient than people — nothing at the human threshold');

    await sleep(BOT_AFTER + 1800);
    const fromBots = s.of('tomato');
    assert(fromBots.length >= 2, `both bots eventually throw one (${fromBots.length})`);
    assert(fromBots.every((e) => e.payload.to === solo.playerId),
      'and they are all aimed at the human who is holding the hand up');
    assert(fromBots.every((e) => e.payload.fromBot === true), 'each is marked as coming from a bot');
    const throwers = new Set(fromBots.map((e) => e.payload.from));
    assert(throwers.size >= 2, 'it is a pile-on, not one bot throwing repeatedly');
    s.close();
  } catch (e) {
    console.error('FAILED:', e.message);
    failures++;
  } finally {
    try { if (a) a.close(); if (b) b.close(); } catch (_) {}
    try { server.kill(); } catch (_) {}
  }

  console.log(failures ? `\n${failures} TEST(S) FAILED` : '\nALL TESTS PASSED');
  process.exit(failures ? 1 : 0);
})();
