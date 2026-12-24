// server.js — zero-dependency Node HTTP server (no express/socket.io needed).
// Real-time push via Server-Sent Events; client actions via POST /api/*.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { URL } = require('url');
const G = require('./lib/game.js');
const P = require('./lib/poker.js');
const Bot = require('./lib/bot.js');

// How long a seat can sit on its hand before the rest of the table is allowed to express
// an opinion about it. Bots are more patient than people, and only pile on once.
// Overridable so the tests don't have to sit through half a minute of real time.
const TOMATO_AFTER_MS = Number(process.env.TOMATO_AFTER_MS) || 20000;
const BOT_TOMATO_AFTER_MS = Number(process.env.BOT_TOMATO_AFTER_MS) || 30000;
const TOMATO_COOLDOWN_MS = Number(process.env.TOMATO_COOLDOWN_MS) || 1200;
const TOMATOES_PER_ROUND = 3;   // per player, per hand

// With three or more people at the table, the next hand waits for a ready check instead of
// the host's button. The first person to tick the box starts this clock; anyone who has not
// ticked when it runs out sits out one hand and is asked again after it.
const READY_MS = Number(process.env.READY_MS) || 10000;
// The ready option is held back this long after the results land, so the showdown gets
// watched before anyone can start the clock on it.
const READY_DELAY_MS = Number(process.env.READY_DELAY_MS) || 10000;

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I ambiguity

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon'
};

/**
 * In-memory room store. Rooms disappear on server restart — fine for a casual
 * game among friends. Structure:
 * rooms[code] = {
 *   code, maxPlayers, phase: 'lobby'|'arranging'|'results',
 *   hostId, players: [{ id, token, name, sseRes, connected, hand, assignment, locked }],
 *   boards, handNumber, cumulative: { [id]: number }, lastResults
 * }
 */
const rooms = new Map();

// The same pre-solved (hand, split) pool the browser's Practice Mode downloads. Bots
// best-respond against opponents drawn from it, so a bot seat plays against (and as)
// near-equilibrium strategy rather than something ad hoc. Loaded lazily and cached; a
// missing file just means bots fall back to random opponents when sampling.
let OPPONENT_POOL = null;
function opponentPool() {
  if (OPPONENT_POOL === null) {
    try {
      OPPONENT_POOL = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'opponent-pool.json'), 'utf8'));
    } catch (e) {
      console.error('bot: could not load opponent-pool.json, bots will sample random opponents');
      OPPONENT_POOL = [];
    }
  }
  return OPPONENT_POOL;
}

// Solving is fast now (~100ms), so this pause is purely cosmetic: just enough that the
// "thinking" indicator registers and bots don't snap their hands in the instant you're
// dealt yours. Kept short on purpose — waiting on bots is dead time.
const BOT_MIN_THINK_MS = Number(process.env.BOT_MIN_THINK_MS) || 120;
const BOT_MAX_THINK_MS = Number(process.env.BOT_MAX_THINK_MS) || 350;

function makePlayer({ name, isBot = false }) {
  return {
    id: crypto.randomUUID(),
    // Bots get a real token they never hand out, and authPlayer refuses bot seats outright
    // — otherwise a client could post as a bot's playerId with a null token and act as it.
    token: crypto.randomUUID(),
    name,
    isBot,
    sseRes: null,
    connected: false,
    offlineSince: 0,
    hand: null,
    assignment: null,
    locked: false,
    thinking: false,
    ready: false,        // ticked "ready" for the next hand (results phase only)
    autoReady: false,    // always wants the next hand; lasts as long as the seat
    sittingOut: false,   // at the table, but not dealt into the current hand
    tomatoes: 0          // thrown this hand
  };
}

function defaultBotName(room) {
  const taken = new Set(room.players.map((p) => p.name.toLowerCase()));
  for (let i = 1; i <= 8; i++) {
    const name = i === 1 ? 'GTO Bot' : `GTO Bot ${i}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
  return 'GTO Bot';
}

function cleanDisplayName(raw, fallback) {
  return String(raw || '').trim().slice(0, 20) || fallback;
}

function makeRoomCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function publicPlayer(p) {
  return { id: p.id, name: p.name, connected: p.connected, locked: p.locked,
    isBot: !!p.isBot, thinking: !!p.thinking,
    ready: !!p.ready, autoReady: !!p.autoReady, sittingOut: !!p.sittingOut,
    tomatoesLeft: Math.max(0, TOMATOES_PER_ROUND - p.tomatoes) };
}

// Everyone who was dealt into the current hand.
const inHand = (room) => room.players.filter((p) => !p.sittingOut);

const readyOpensAt = (room) => (room.resultsAt || 0) + READY_DELAY_MS;

// "More than two people" means people: one human and three bots have nobody to wait for.
const usesReadyCheck = (room) => room.players.filter((p) => !p.isBot).length > 2;

// Milliseconds the table has been waiting on the current hand. Sent with room state so
// every client agrees on when a seat has been slow, rather than each one running its own
// clock from whenever it happened to render.
function arrangingMs(room) {
  return room.phase === 'arranging' && room.arrangingSince
    ? Date.now() - room.arrangingSince
    : 0;
}

function publicRoomState(room) {
  return {
    code: room.code,
    maxPlayers: room.maxPlayers,
    phase: room.phase,
    hostId: room.hostId,
    handNumber: room.handNumber,
    players: room.players.map(publicPlayer),
    cumulative: room.cumulative,
    arrangingMs: arrangingMs(room),
    tomatoAfterMs: TOMATO_AFTER_MS,
    readyCheck: usesReadyCheck(room),
    readyMs: READY_MS,
    readyOpensInMs: Math.max(0, readyOpensAt(room) - Date.now()),
    // Remaining rather than a timestamp, so a client with a wrong clock still counts down right.
    readyLeftMs: room.readyDeadline ? Math.max(0, room.readyDeadline - Date.now()) : null
  };
}

function sendEvent(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch (_) { /* connection may already be closed */ }
}

function broadcast(room, event, data) {
  for (const p of room.players) if (p.sseRes) sendEvent(p.sseRes, event, data);
}

function sendTo(player, event, data) {
  if (player.sseRes) sendEvent(player.sseRes, event, data);
}

function broadcastState(room) {
  broadcast(room, 'room_state', publicRoomState(room));
}

// A tomato is a message, not a game action: it is broadcast so the thrower's table sees
// it land, and the target's client is the one that paints it on their screen.
function throwTomato(room, from, target) {
  broadcast(room, 'tomato', {
    from: from.id,
    fromName: from.name,
    fromBot: !!from.isBot,
    to: target.id,
    seed: Math.floor(Math.random() * 1e9)
  });
}

// Bots keep their own counsel for longer, and throw exactly once per hand per bot — the
// joke is the pile-on, not a barrage.
function scheduleBotTomatoes(room) {
  if (room.botTomatoTimer) clearTimeout(room.botTomatoTimer);
  const bots = room.players.filter((p) => p.isBot);
  if (!bots.length) return;
  room.botTomatoTimer = setTimeout(() => {
    room.botTomatoTimer = null;
    if (room.phase !== 'arranging') return;
    const slow = inHand(room).filter((p) => !p.isBot && !p.locked && p.connected);
    if (!slow.length) return;
    bots.forEach((bot, i) => {
      const t = setTimeout(() => {
        if (room.phase !== 'arranging') return;
        slow.filter((p) => !p.locked).forEach((victim) => throwTomato(room, bot, victim));
      }, i * 700);
      if (t.unref) t.unref();
    });
  }, Math.max(0, BOT_TOMATO_AFTER_MS - arrangingMs(room)));
  if (room.botTomatoTimer.unref) room.botTomatoTimer.unref();
}

function findPlayer(room, id) {
  return room.players.find((p) => p.id === id);
}

function resetForNextHand(room) {
  room.boards = null;
  room.lastResults = null;
  for (const p of room.players) {
    p.hand = null;
    p.assignment = null;
    p.locked = false;
    p.thinking = false;
    p.ready = false;
    p.tomatoes = 0;
  }
}

// ---------------- the ready check ----------------

function clearReadyTimer(room) {
  if (room.readyTimer) clearTimeout(room.readyTimer);
  room.readyTimer = null;
  room.readyDeadline = null;
}

// Who would be dealt in if the hand started now. A tick from someone who has since dropped
// off does not count: dealing them in would leave the table waiting on an empty chair.
function readySeats(room) {
  return room.players.filter((p) => p.isBot || (p.ready && p.connected));
}

// Offline long enough to have left. Someone mid-reload is offline too, but only for a moment,
// and should still get their ten seconds.
const isGone = (p) => !p.connected && Date.now() - p.offlineSince > READY_MS;

function dealToReadySeats(room) {
  const seats = new Set(readySeats(room));
  clearReadyTimer(room);
  for (const p of room.players) p.sittingOut = !seats.has(p);
  dealNewHand(room);
}

// Runs after every tick or untick.
function updateReadyCheck(room) {
  const people = room.players.filter((p) => !p.isBot);
  if (!people.some((p) => p.ready)) {
    clearReadyTimer(room);
  } else if (people.every((p) => p.ready || isGone(p)) && readySeats(room).length >= 2) {
    dealToReadySeats(room);   // nobody left to wait for
    return;
  } else if (!room.readyTimer) {
    room.readyDeadline = Date.now() + READY_MS;
    room.readyTimer = setTimeout(() => {
      clearReadyTimer(room);
      if (rooms.get(room.code) !== room || room.phase !== 'results') return;
      // Auto-ready normally ticks once that player's own showdown has finished. If someone
      // else's clock beats it, the setting still means what it says.
      for (const p of people) if (p.autoReady && p.connected) p.ready = true;
      const seats = readySeats(room);
      if (seats.length >= 2 && seats.some((p) => !p.isBot)) dealToReadySeats(room);
      else broadcastState(room);   // one person cannot play alone; the next tick restarts it
    }, READY_MS);
    if (room.readyTimer.unref) room.readyTimer.unref();
  }
  broadcastState(room);
}

function dealNewHand(room) {
  resetForNextHand(room);
  room.handNumber += 1;
  const ids = inHand(room).map((p) => p.id);
  const { hands, boards } = G.dealHand(ids);
  room.boards = boards;
  room.phase = 'arranging';
  room.arrangingSince = Date.now();
  room.lastThrow = {};        // thrower id -> last throw timestamp, for the cooldown
  if (room.botTomatoTimer) { clearTimeout(room.botTomatoTimer); room.botTomatoTimer = null; }
  for (const p of room.players) {
    p.hand = hands[p.id] || null;   // null for anyone sitting this one out
    p.assignment = null;
    p.locked = false;
    // Flagged before the first broadcast so the table sees "thinking" from the moment the
    // hand is dealt, rather than a beat later.
    p.thinking = !!p.isBot;
  }
  // Room state goes out BEFORE the private hands. The client renders the arranging screen
  // when its hand arrives, reading the hand number from whatever room state it holds — so
  // sending hands first made every hand render with the previous hand's number ("Hand #0"
  // on the first deal).
  broadcastState(room);
  for (const p of inHand(room)) {
    sendTo(p, 'your_hand', { hand: p.hand, assignment: null });
  }
  scheduleBotTomatoes(room);
  runBots(room);
}

// Every path that locks a hand funnels through here. The phase check matters: a bot
// finishing and a human clicking Lock can both observe "everyone is locked", and without
// it the hand would be scored twice.
function maybeFinishHand(room) {
  if (room.phase !== 'arranging') return;
  if (!inHand(room).every((p) => p.locked)) return;
  finishHand(room);
}

// Each bot solves its own hand off the main path (chunked inside lib/bot.js so the server
// keeps serving everyone else mid-solve), then locks itself in. The handNumber/phase guard
// stops a late solve from a previous hand clobbering the current one.
function runBots(room) {
  const handNumber = room.handNumber;
  for (const bot of room.players.filter((p) => p.isBot)) {
    const hand = bot.hand;
    if (!hand) continue;
    const think = BOT_MIN_THINK_MS + Math.random() * (BOT_MAX_THINK_MS - BOT_MIN_THINK_MS);
    const started = Date.now();
    Bot.chooseSplit(hand, opponentPool())
      .catch(() => Bot.fallbackSplit(hand))
      .then((assignment) => {
        const wait = Math.max(0, think - (Date.now() - started));
        setTimeout(() => {
          if (rooms.get(room.code) !== room) return;
          if (room.phase !== 'arranging' || room.handNumber !== handNumber || bot.locked) return;
          if (G.validateAssignment(bot.hand, assignment)) assignment = Bot.fallbackSplit(bot.hand);
          bot.assignment = assignment;
          bot.locked = true;
          bot.thinking = false;
          broadcastState(room);
          maybeFinishHand(room);
        }, wait);
      });
  }
}

function finishHand(room) {
  const seats = inHand(room);
  const players = seats.map((p) => ({ id: p.id, name: p.name, assignment: p.assignment }));
  const { evals, comparisons, pointsByPlayer, homeruns } = G.computeResults(players, room.boards);

  for (const p of seats) {
    room.cumulative[p.id] = (room.cumulative[p.id] || 0) + pointsByPlayer[p.id];
  }

  const serializedEvals = {};
  for (const p of seats) {
    serializedEvals[p.id] = {};
    for (const cat of ['one', 'two', 'four']) {
      serializedEvals[p.id][cat] = evals[p.id][cat].map((e) => ({
        category: P.categoryName(e.score),
        score: e.score,
        cards: e.cards
      }));
    }
  }

  room.phase = 'results';
  room.resultsAt = Date.now();
  for (const p of room.players) p.thinking = false;
  room.lastResults = {
    boards: room.boards,
    players: seats.map((p) => ({ id: p.id, name: p.name, hand: p.hand, assignment: p.assignment })),
    // Still on the scoreboard, just without a line for this hand.
    satOut: room.players.filter((p) => p.sittingOut).map((p) => ({ id: p.id, name: p.name })),
    evals: serializedEvals,
    comparisons,
    pointsThisHand: pointsByPlayer,
    cumulative: room.cumulative,
    handNumber: room.handNumber,
    labels: G.CATEGORY_LABELS,
    points: G.POINTS,
    homeruns
  };

  broadcast(room, 'results', room.lastResults);
  broadcastState(room);
}

function handleDisconnect(room, player) {
  if (!player) return;
  player.connected = false;
  player.offlineSince = Date.now();
  player.sseRes = null;
  broadcastState(room);
  setTimeout(() => {
    const stillThere = rooms.get(room.code);
    if (stillThere && stillThere.players.every((p) => !p.connected)) {
      rooms.delete(room.code);
    }
  }, 10 * 60 * 1000);
}

// ---------------- HTTP plumbing ----------------

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1e6) { reject(new Error('Payload too large')); req.destroy(); return; }
      body += chunk;
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function json(res, status, obj) {
  const buf = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length });
  res.end(buf);
}

function authPlayer(body) {
  const room = rooms.get(String(body.code || '').toUpperCase());
  if (!room) return { error: 'Room not found.' };
  const player = room.players.find((p) => p.id === body.playerId && p.token === body.token);
  if (!player || player.isBot) return { error: 'Not authorized for this room.' };
  return { room, player };
}

const API_HANDLERS = {
  '/api/create_room': (body) => {
    const cleanName = cleanDisplayName(body.name, 'Host');
    const max = Math.min(4, Math.max(2, Number(body.maxPlayers) || 4));
    const host = makePlayer({ name: cleanName });
    const room = {
      code: makeRoomCode(),
      maxPlayers: max,
      phase: 'lobby',
      hostId: host.id,
      players: [host],
      boards: null,
      handNumber: 0,
      cumulative: { [host.id]: 0 },
      lastResults: null
    };
    // Bots requested at creation fill seats immediately, so a solo host can start a game
    // without waiting for anyone. They're capped to leave at least the host's seat free.
    const wanted = Math.max(0, Math.min(max - 1, Number(body.bots) || 0));
    for (let i = 0; i < wanted; i++) {
      const bot = makePlayer({ name: defaultBotName(room), isBot: true });
      room.players.push(bot);
      room.cumulative[bot.id] = 0;
    }
    rooms.set(room.code, room);
    return { ok: true, code: room.code, playerId: host.id, token: host.token };
  },

  '/api/join_room': (body) => {
    const room = rooms.get(String(body.code || '').toUpperCase());
    if (!room) return { ok: false, error: 'Room not found.' };
    if (room.phase !== 'lobby') return { ok: false, error: 'That game has already started.' };
    if (room.players.length >= room.maxPlayers) return { ok: false, error: 'Room is full.' };
    const player = makePlayer({ name: cleanDisplayName(body.name, 'Player') });
    room.players.push(player);
    room.cumulative[player.id] = 0;
    broadcastState(room);
    return { ok: true, code: room.code, playerId: player.id, token: player.token };
  },

  // Lets a client whose stream was refused tell "this table is gone" from a bad connection.
  '/api/check_seat': (body) => {
    const { error } = authPlayer(body);
    return error ? { ok: false, error } : { ok: true };
  },

  '/api/start_game': (body) => {
    const { room, error, player } = authPlayer(body);
    if (error) return { ok: false, error };
    if (player.id !== room.hostId) return { ok: false, error: 'Only the host can start the game.' };
    if (room.players.length < 2) return { ok: false, error: 'Need at least 2 players.' };
    dealNewHand(room);
    return { ok: true };
  },

  '/api/lock_hand': (body) => {
    const { room, error, player } = authPlayer(body);
    if (error) return { ok: false, error };
    if (room.phase !== 'arranging') return { ok: false, error: 'Not in arranging phase.' };
    if (player.sittingOut) return { ok: false, error: 'You are sitting this hand out.' };
    if (player.locked) return { ok: false, error: 'Already locked.' };
    const err = G.validateAssignment(player.hand, body.assignment);
    if (err) return { ok: false, error: err };
    player.assignment = body.assignment;
    player.locked = true;
    broadcastState(room);
    maybeFinishHand(room);
    return { ok: true };
  },

  // A seat that has been sitting on its hand for TOMATO_AFTER_MS is fair game. Throwing
  // is purely cosmetic — it never touches the hand, the clock or the score — so the only
  // things worth guarding are that the target really is slow and that one player cannot
  // flood another's screen: one at a time, and three in total per hand.
  '/api/throw_tomato': (body) => {
    const { room, error, player } = authPlayer(body);
    if (error) return { ok: false, error };
    if (room.phase !== 'arranging') return { ok: false, error: 'Nothing to throw at right now.' };
    const target = findPlayer(room, body.targetId);
    if (!target) return { ok: false, error: 'No such player.' };
    if (target.id === player.id) return { ok: false, error: 'Throwing one at yourself is just sad.' };
    if (target.sittingOut) return { ok: false, error: 'They are sitting this one out.' };
    if (target.locked) return { ok: false, error: 'They already locked in.' };
    if (arrangingMs(room) < TOMATO_AFTER_MS) return { ok: false, error: 'Give them a moment.' };

    if (player.tomatoes >= TOMATOES_PER_ROUND) return { ok: false, error: 'Out of tomatoes until next hand.' };
    const last = room.lastThrow[player.id] || 0;
    if (Date.now() - last < TOMATO_COOLDOWN_MS) return { ok: false, error: 'Easy — one at a time.' };
    room.lastThrow[player.id] = Date.now();
    player.tomatoes += 1;

    throwTomato(room, player, target);
    return { ok: true, left: TOMATOES_PER_ROUND - player.tomatoes };
  },

  // ---- bot seats (host only) ----
  // Bots can be added or removed in the lobby, and renamed at any time — renaming is
  // cosmetic, so there's no reason to lock it to a phase.
  '/api/add_bot': (body) => {
    const { room, error, player } = authPlayer(body);
    if (error) return { ok: false, error };
    if (player.id !== room.hostId) return { ok: false, error: 'Only the host can add bots.' };
    if (room.phase !== 'lobby') return { ok: false, error: 'Bots can only be added in the lobby.' };
    if (room.players.length >= room.maxPlayers) return { ok: false, error: 'Table is full.' };
    const bot = makePlayer({ name: cleanDisplayName(body.name, defaultBotName(room)), isBot: true });
    room.players.push(bot);
    room.cumulative[bot.id] = 0;
    broadcastState(room);
    return { ok: true, botId: bot.id };
  },

  '/api/remove_bot': (body) => {
    const { room, error, player } = authPlayer(body);
    if (error) return { ok: false, error };
    if (player.id !== room.hostId) return { ok: false, error: 'Only the host can remove bots.' };
    if (room.phase !== 'lobby') return { ok: false, error: 'Bots can only be removed in the lobby.' };
    const idx = room.players.findIndex((p) => p.id === body.botId && p.isBot);
    if (idx === -1) return { ok: false, error: 'No such bot.' };
    const [bot] = room.players.splice(idx, 1);
    delete room.cumulative[bot.id];
    broadcastState(room);
    return { ok: true };
  },

  '/api/rename_bot': (body) => {
    const { room, error, player } = authPlayer(body);
    if (error) return { ok: false, error };
    if (player.id !== room.hostId) return { ok: false, error: 'Only the host can rename bots.' };
    const bot = room.players.find((p) => p.id === body.botId && p.isBot);
    if (!bot) return { ok: false, error: 'No such bot.' };
    bot.name = cleanDisplayName(body.name, bot.name);
    broadcastState(room);
    return { ok: true, name: bot.name };
  },

  '/api/next_hand': (body) => {
    const { room, error, player } = authPlayer(body);
    if (error) return { ok: false, error };
    if (player.id !== room.hostId) return { ok: false, error: 'Only the host can deal the next hand.' };
    if (room.phase !== 'results') return { ok: false, error: 'Not ready for next hand.' };
    if (usesReadyCheck(room)) return { ok: false, error: 'This table deals when players tick ready.' };
    dealNewHand(room);
    return { ok: true };
  },

  '/api/ready': (body) => {
    const { room, error, player } = authPlayer(body);
    if (error) return { ok: false, error };
    if (room.phase !== 'results') return { ok: false, error: 'The hand is still being played.' };
    if (!usesReadyCheck(room)) return { ok: false, error: 'This table does not use a ready check.' };
    if (Date.now() < readyOpensAt(room)) return { ok: false, error: 'Watch the showdown first.' };
    player.ready = !!body.ready;
    // Saying "not this one" has to win over a setting that says "always".
    if (!player.ready) player.autoReady = false;
    updateReadyCheck(room);
    return { ok: true };
  },

  '/api/auto_ready': (body) => {
    const { room, error, player } = authPlayer(body);
    if (error) return { ok: false, error };
    player.autoReady = !!body.on;
    broadcastState(room);
    return { ok: true };
  }
};

function handleStream(req, res, parsedUrl) {
  const code = String(parsedUrl.searchParams.get('code') || '').toUpperCase();
  const playerId = parsedUrl.searchParams.get('playerId');
  const token = parsedUrl.searchParams.get('token');
  const room = rooms.get(code);
  if (!room) { res.writeHead(404); res.end('Room not found'); return; }
  const player = findPlayer(room, playerId);
  if (!player || player.token !== token) { res.writeHead(403); res.end('Not authorized'); return; }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('\n');

  player.sseRes = res;
  player.connected = true;
  broadcastState(room);

  // initial snapshot for this connection
  sendEvent(res, 'room_state', publicRoomState(room));
  if (room.phase === 'arranging' && player.hand) {
    sendEvent(res, 'your_hand', { hand: player.hand, assignment: player.assignment });
  }
  if (room.phase === 'results' && room.lastResults) {
    // Flagged as a snapshot so a reload lands on the result instead of replaying the reveal.
    sendEvent(res, 'results', { ...room.lastResults, snapshot: true });
  }

  const ping = setInterval(() => {
    try { res.write(':ping\n\n'); } catch (_) { clearInterval(ping); }
  }, 25000);

  req.on('close', () => {
    clearInterval(ping);
    if (player.sseRes === res) handleDisconnect(room, player);
  });
}

// Text assets are worth compressing: opponent-pool.json is ~900KB of repetitive card
// strings and squeezes to a fraction of that. Compressed bytes are cached per file and
// invalidated by size, since these are static files that only change on deploy.
const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.json']);
const gzipCache = new Map();

function sendMaybeGzipped(req, res, filePath, data) {
  const ext = path.extname(filePath);
  const type = MIME[ext] || 'application/octet-stream';
  const accepts = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (accepts && COMPRESSIBLE.has(ext) && data.length > 1024) {
    let hit = gzipCache.get(filePath);
    if (!hit || hit.raw !== data.length) {
      hit = { raw: data.length, buf: zlib.gzipSync(data) };
      gzipCache.set(filePath, hit);
    }
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Encoding': 'gzip',
      'Content-Length': hit.buf.length,
      Vary: 'Accept-Encoding'
    });
    res.end(hit.buf);
    return;
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length });
  res.end(data);
}

function serveStatic(pathname, res, req) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      if (err.code === 'ENOENT') { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(500); res.end('Server error'); return;
    }
    sendMaybeGzipped(req, res, filePath, data);
  });
}

const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
  const pathname = parsedUrl.pathname;

  if (pathname === '/api/stream' && req.method === 'GET') {
    handleStream(req, res, parsedUrl);
    return;
  }

  // Serve the hand evaluator straight from lib/ so Practice Mode's client-side EV
  // math (150 board runouts per redo, no server round-trip) runs the exact same
  // code as the server — no separate browser port to keep in sync.
  if (pathname === '/lib/poker.js' && req.method === 'GET') {
    const pokerPath = path.join(__dirname, 'lib', 'poker.js');
    fs.readFile(pokerPath, (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      sendMaybeGzipped(req, res, pokerPath, data);
    });
    return;
  }

  if (pathname.startsWith('/api/') && req.method === 'POST') {
    const handler = API_HANDLERS[pathname];
    if (!handler) { json(res, 404, { ok: false, error: 'Unknown endpoint.' }); return; }
    readJsonBody(req)
      .then((body) => {
        let result;
        try {
          result = handler(body);
        } catch (e) {
          console.error(e);
          result = { ok: false, error: 'Server error.' };
        }
        json(res, 200, result);
      })
      .catch(() => json(res, 400, { ok: false, error: 'Malformed request.' }));
    return;
  }

  if (req.method === 'GET') {
    serveStatic(pathname, res, req);
    return;
  }

  res.writeHead(405);
  res.end('Method not allowed');
});

server.listen(PORT, () => {
  console.log(`Taiwanese Poker listening on http://localhost:${PORT}`);
});
