(() => {
  let es = null; // EventSource

  async function api(pathname, body) {
    const res = await fetch(pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
    return res.json();
  }

  function connectStream() {
    if (es) { es.close(); }
    es = new EventSource(`/api/stream?code=${encodeURIComponent(state.code)}&playerId=${encodeURIComponent(state.playerId)}&token=${encodeURIComponent(state.token)}`);
    es.addEventListener('room_state', (e) => handleRoomState(JSON.parse(e.data)));
    es.addEventListener('your_hand', (e) => handleYourHand(JSON.parse(e.data)));
    es.addEventListener('tomato', (e) => handleTomato(JSON.parse(e.data)));
    es.addEventListener('results', (e) => handleResults(JSON.parse(e.data)));
    // A dropped connection retries by itself (readyState CONNECTING). CLOSED means it has
    // stopped trying, but not why: a missing table, a proxy hiccup and simply leaving the
    // page all look the same. Only the server saying so gives up your seat.
    const mine = es;
    es.onerror = async () => {
      if (mine.readyState !== EventSource.CLOSED) return;
      let seat = null;
      try {
        seat = await api('/api/check_seat', { code: state.code, playerId: state.playerId, token: state.token });
      } catch (e) { /* unreachable, which is not an answer */ }
      if (es !== mine) return;
      if (seat && !seat.ok) {
        forgetTable();
        showScreen('landing');
        landingError('That table has closed.');
      } else {
        setTimeout(() => { if (es === mine) connectStream(); }, 2000);
      }
    };
  }

  // Exactly one screen at a time. Each handler used to hide the screens it expected to be
  // leaving, and none of them expected the landing page, so a reload mid-game showed
  // Create Room and the table side by side.
  const SCREENS = ['landing', 'lobby', 'game', 'results', 'practice'];
  function showScreen(name) {
    SCREENS.forEach((s) => el('screen-' + s).classList.toggle('hidden', s !== name));
    const atTable = name === 'lobby' || name === 'game' || name === 'results';
    el('btnMenu').classList.toggle('hidden', !atTable);
    // In the lobby the code is already the page's heading, so the chip waits for play.
    el('roomBadge').classList.toggle('hidden', !atTable || name === 'lobby');
    if (atTable) {
      el('roomCodeLabel').textContent = state.code;
      hide('seatBanner');
    }
  }

  const SUIT_SYMBOL = { s: '♠', h: '♥', d: '♦', c: '♣' };
  const SUIT_CLASS = { s: 'suit-s', h: 'suit-h', d: 'suit-d', c: 'suit-c' }; // 4-color deck: s=black h=red d=blue c=green
  const CAPACITY = { one: 1, two: 2, four: 4 }; // final-hand shape
  const SLOT_TITLES = { one: '1-Card Hand', two: '2-Card Hand', four: '4-Card PLO Hand' };
  const STORAGE_KEY = 'taiwanese-poker-session';

  // ---------- card sorting ----------
  // A shared display preference (not per-hand state) for how "your cards" areas lay
  // themselves out: 'dealt' (whatever order the server sent, i.e. unsorted), 'rank'
  // (high to low, ties broken by suit), or 'suit' (grouped s/h/d/c, high to low within
  // each suit). Applies to the live game's tray and Practice Mode's tray — anywhere
  // you're looking at a raw pile of your own cards deciding what to do with them.
  // Doesn't touch cards already placed into hand slots —
  // those stay in the order you put them, since reordering a hand you've already built
  // would just be confusing. Persisted across visits like the sound preference.
  const CARD_SORT_KEY = 'taiwanese-poker-card-sort';
  const RANK_ORDER = '23456789TJQKA';
  const SUIT_ORDER = ['s', 'h', 'd', 'c'];
  let cardSortMode = 'dealt';
  try {
    const savedSort = localStorage.getItem(CARD_SORT_KEY);
    if (savedSort === 'rank' || savedSort === 'suit' || savedSort === 'dealt') cardSortMode = savedSort;
  } catch (e) { /* localStorage unavailable — default stays 'dealt' */ }

  function sortCards(cards, mode) {
    if (mode !== 'rank' && mode !== 'suit') return cards; // 'dealt' — leave as-is
    const arr = cards.slice();
    const rankOf = (c) => RANK_ORDER.indexOf(c[0]);
    const suitOf = (c) => SUIT_ORDER.indexOf(c[1]);
    if (mode === 'rank') {
      arr.sort((a, b) => rankOf(b) - rankOf(a) || suitOf(a) - suitOf(b));
    } else {
      arr.sort((a, b) => suitOf(a) - suitOf(b) || rankOf(b) - rankOf(a));
    }
    return arr;
  }

  // Wires up a "Sort: Dealt / Rank / Suit" button group inside `containerId`. Clicking a
  // button updates the shared cardSortMode, persists it, keeps every such control on the
  // page in sync (even ones on screens not currently visible), and re-renders whichever
  // screen this particular control belongs to via `onChange`.
  function wireSortControl(containerId, onChange) {
    const container = el(containerId);
    if (!container) return;
    function syncActiveStates() {
      document.querySelectorAll('.sort-btn').forEach((b) => b.classList.toggle('active', b.dataset.sort === cardSortMode));
    }
    container.querySelectorAll('.sort-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.sort === cardSortMode) return;
        cardSortMode = btn.dataset.sort;
        try { localStorage.setItem(CARD_SORT_KEY, cardSortMode); } catch (e) { /* ignore */ }
        syncActiveStates();
        onChange();
      });
    });
    syncActiveStates();
  }

  const el = (id) => document.getElementById(id);
  const show = (id) => el(id).classList.remove('hidden');
  const hide = (id) => el(id).classList.add('hidden');

  const state = {
    code: null,
    playerId: null,
    token: null,
    name: null,
    room: null,
    myHand: null,
    assignment: { one: [], two: [], four: [] },
    selectedCard: null,
    targetSlot: null,   // touch only: the hand the next tapped card goes to
    locked: false
  };
  let revealInProgress = false;

  // ---------- win sounds ----------
  // Synthesized with the Web Audio API (a couple of short oscillator tones per cue)
  // instead of shipping audio files — zero extra assets to host, and it means "add a
  // sound" doesn't turn into "find/license/host an mp3." The win/homerun fanfares fire in
  // live PvP games only (at the results reveal) — Practice Mode runs hands too quickly in
  // succession for those to feel good rather than annoying. Rapid Fire has its own much
  // shorter correct-answer blip (playCorrectSound), which is sized for hearing it many
  // times a minute.
  const SOUND_PREF_KEY = 'taiwanese-poker-sound-enabled';
  let soundEnabled = true;
  try {
    const saved = localStorage.getItem(SOUND_PREF_KEY);
    if (saved !== null) soundEnabled = saved === 'true';
  } catch (e) { /* localStorage unavailable (e.g. private mode) — default stays on */ }

  let audioCtx = null;
  // All synthesis lives in public/sound.js, behind one bus with a limiter and a small
  // room, so cues that land together duck instead of clipping. This file only decides
  // WHEN something should be heard.
  const Snd = () => (soundEnabled && window.Sound) ? window.Sound : null;

  function setSoundEnabled(on) {
    soundEnabled = on;
    if (window.Sound) window.Sound.setEnabled(on);
    try { localStorage.setItem(SOUND_PREF_KEY, String(on)); } catch (e) { /* ignore */ }
    const btn = el('btnSoundToggle');
    if (btn) {
      btn.textContent = on ? '🔊' : '🔇';
      btn.classList.toggle('muted', !on);
      btn.title = on ? 'Sound on — click to mute' : 'Sound off — click to unmute';
    }
  }

  const soundToggleBtn = el('btnSoundToggle');
  if (soundToggleBtn) {
    setSoundEnabled(soundEnabled);
    soundToggleBtn.addEventListener('click', () => setSoundEnabled(!soundEnabled));
  }

  // ---------- theme ----------
  // index.html sets data-theme before first paint; this only handles changing it.
  const THEME_KEY = 'taiwanese-poker-theme';
  const darkQuery = matchMedia('(prefers-color-scheme: dark)');
  const isDark = () => document.documentElement.dataset.theme === 'dark';
  function setTheme(dark) {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    const btn = el('btnThemeToggle');
    btn.textContent = dark ? '☀️' : '🌙';
    btn.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
    btn.setAttribute('aria-pressed', String(dark));
  }
  setTheme(isDark());
  el('btnThemeToggle').addEventListener('click', () => {
    setTheme(!isDark());
    try { localStorage.setItem(THEME_KEY, isDark() ? 'dark' : 'light'); } catch (e) { /* ignore */ }
  });
  // Until a side has been picked, keep following the device.
  darkQuery.addEventListener('change', (ev) => {
    try { if (localStorage.getItem(THEME_KEY)) return; } catch (e) { /* ignore */ }
    setTheme(ev.matches);
  });

  // ---------- card rendering ----------
  const RANK_WORD = { A: 'Ace', K: 'King', Q: 'Queen', J: 'Jack', T: 'Ten' };
  const SUIT_WORD = { s: 'spades', h: 'hearts', d: 'diamonds', c: 'clubs' };

  function cardEl(card, { size = 'normal', usedInBest = false } = {}) {
    const rank = card[0];
    const suit = card[1];
    const div = document.createElement('div');
    div.className = 'playing-card' + (size === 'small' ? ' small' : '') + ' ' + SUIT_CLASS[suit] + (usedInBest ? ' used-in-best' : '');
    div.dataset.card = card;
    // Without this a card reads out as its two glyphs — "A" then a suit symbol a screen
    // reader may skip entirely, which makes a hand unreadable.
    div.setAttribute('role', 'img');
    div.setAttribute('aria-label', (RANK_WORD[rank] || rank) + ' of ' + SUIT_WORD[suit]);
    div.innerHTML = `<span class="rank" aria-hidden="true">${rank}</span><span class="suit" aria-hidden="true">${SUIT_SYMBOL[suit]}</span>`;
    return div;
  }

  // ---------- card style ----------
  // Purely how a card is printed. Every card on every screen comes from cardEl(), so the
  // style is one attribute on <html> and the rest is CSS; nothing needs re-rendering.
  // Like the theme, index.html applies the saved choice before first paint.
  const CARD_STYLE_KEY = 'taiwanese-poker-card-style';
  const CARD_STYLES = [['classic', 'Classic'], ['solid', 'Solid'], ['large', 'Large']];

  function setCardStyle(style) {
    document.documentElement.dataset.cards = style;
    el('cardStyleMenu').querySelectorAll('.card-style-option').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.cards === style));
    });
  }
  function openCardStyleMenu(open) {
    el('cardStyleMenu').classList.toggle('hidden', !open);
    el('btnCardStyle').setAttribute('aria-expanded', String(open));
  }
  CARD_STYLES.forEach(([style, label]) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'card-style-option';
    btn.dataset.cards = style;   // the preview wears its own style, whatever the page wears
    const name = document.createElement('span');
    name.textContent = label;
    const preview = document.createElement('span');
    preview.className = 'card-style-preview';
    preview.setAttribute('aria-hidden', 'true');
    ['As', 'Kh', 'Qd', 'Jc'].forEach((c) => preview.appendChild(cardEl(c, { size: 'small' })));
    btn.append(name, preview);
    // Left open after a choice, so the three can be compared on the real table behind it.
    btn.addEventListener('click', () => {
      setCardStyle(style);
      try { localStorage.setItem(CARD_STYLE_KEY, style); } catch (e) { /* ignore */ }
    });
    el('cardStyleMenu').appendChild(btn);
  });
  setCardStyle(document.documentElement.dataset.cards);
  el('btnCardStyle').addEventListener('click', () => {
    openCardStyleMenu(el('cardStyleMenu').classList.contains('hidden'));
  });
  document.addEventListener('pointerdown', (ev) => {
    if (!ev.target.closest('.card-style')) openCardStyleMenu(false);
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || el('cardStyleMenu').classList.contains('hidden')) return;
    openCardStyleMenu(false);
    el('btnCardStyle').focus();
  });

  // Three screens arrange a hand — the live game, Practice's Explore, and the drills — and
  // each one draws the same three slots. These two helpers keep them behaving identically.

  // An empty slot used to be a large dashed box with nothing in it, so "how many cards go
  // here?" lived only in the heading. Ghost outlines make the capacity visible: one, two
  // and four card-shaped gaps you can count without reading.
  // The "click a card, then a hand" line is instruction, not information: it earns its
  // place while the hand is untouched and is noise the moment you have shown you know how.
  // It fades rather than vanishing, so nothing on the row jumps when it goes.
  function setTrayHint(id, stillNeeded) {
    const hint = el(id);
    if (hint) hint.classList.toggle('spent', !stillNeeded);
  }

  function fillSlotGhosts(container, placed, capacity) {
    for (let i = placed; i < capacity; i++) {
      const ghost = document.createElement('div');
      ghost.className = 'card-ghost';
      container.appendChild(ghost);
    }
  }

  // With a card selected, mark the slots that can actually take it. Without this the only
  // feedback was :hover, which says "this is a slot", not "this one has room".
  function markDropTargets(rootId, assignment, hasSelection, capacity) {
    const root = el(rootId);
    if (!root) return;
    root.querySelectorAll('.slot').forEach((slotDiv) => {
      // The live game and Practice mark their slots data-slot; the drills use data-rslot.
      const slot = slotDiv.dataset.slot || slotDiv.dataset.rslot;
      if (!slot || !assignment[slot]) return;
      const cap = (capacity || CAPACITY)[slot];
      const full = assignment[slot].length >= cap;
      slotDiv.classList.toggle('is-full', full);
      slotDiv.classList.toggle('can-drop', !!hasSelection && !full);
    });
  }

  // On a touch screen one tap places a card, the way ⌘/Ctrl-click does with a mouse. Cards
  // fill the hands in order; tapping a hand first sends the next cards there instead.
  // Judged per tap, so a laptop with a touch screen gets whichever suits the input used.
  let touchInput = !!window.matchMedia && matchMedia('(pointer: coarse)').matches;
  function syncTouchHints() { document.body.classList.toggle('touch-input', touchInput); }
  syncTouchHints();
  document.addEventListener('pointerdown', (ev) => {
    const touch = ev.pointerType !== 'mouse';
    if (touch === touchInput) return;
    touchInput = touch;
    syncTouchHints();
  }, true);
  const placesAtOnce = (ev) => ev.metaKey || ev.ctrlKey || touchInput;

  function nextOpenSlot(assignment, preferred, capacity = CAPACITY) {
    const open = (slot) => assignment[slot].length < capacity[slot];
    if (preferred && open(preferred)) return preferred;
    return ['one', 'two', 'four'].find(open) || null;
  }

  // Marks the hand the next tap will fill. Only shown for touch (see .touch-input in CSS).
  function markNextSlot(rootId, assignment, preferred, active) {
    const next = active ? nextOpenSlot(assignment, preferred) : null;
    el(rootId).querySelectorAll('.slot').forEach((n) => {
      n.classList.toggle('next-tap', (n.dataset.slot || n.dataset.rslot) === next);
    });
  }

  function cardRow(cards, opts = {}) {
    const wrap = document.createElement('div');
    // Styled by the .card-row rule rather than inline: an inline display beats every
    // selector, which makes a row of cards impossible to hide or re-flow from CSS.
    wrap.className = 'card-row';
    cards.forEach((c) => wrap.appendChild(cardEl(c, opts)));
    return wrap;
  }

  // ---------- persistence ----------
  function saveSession() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      code: state.code, playerId: state.playerId, token: state.token, name: state.name
    }));
  }
  function loadSession() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    } catch { return null; }
  }
  function clearSession() {
    localStorage.removeItem(STORAGE_KEY);
  }
  function forgetTable() {
    clearSession();
    clearRevealTimers();
    stopTomatoTick();
    if (es) { es.close(); es = null; }
    state.code = state.playerId = state.token = state.room = null;
    hide('seatBanner');
  }
  // Sitting down at a table. The URL is cleaned so that a reload goes back to this table
  // and not to whatever ?join= link first brought you here.
  function takeSeat(res, name) {
    state.code = res.code; state.playerId = res.playerId; state.token = res.token; state.name = name;
    saveSession();
    history.replaceState(null, '', location.pathname);
    hide('landingError');
    connectStream();
    enterLobby();
  }

  // The hand you are part-way through arranging, kept for this tab only, so a reload does
  // not hand your seven cards back unsorted.
  const DRAFT_KEY = 'taiwanese-poker-draft';
  function saveDraft() {
    try {
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ hand: state.myHand, assignment: state.assignment }));
    } catch (e) { /* storage unavailable: a reload just starts the arrangement over */ }
  }
  function draftFor(hand) {
    try {
      const d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || 'null');
      return d && d.hand.join() === hand.join() ? d.assignment : null;
    } catch (e) { return null; }
  }

  // ---------- landing ----------
  // Scoped to [data-tab] on purpose: other screens reuse the .tab-btn look for their own
  // in-screen tabs (Rapid Fire's Quiz/Mistakes), and those carry a different data attribute
  // and manage their own active state.
  document.querySelectorAll('.tab-btn[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn[data-tab]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll('.tab-content').forEach((c) => c.classList.add('hidden'));
      el('tab-' + btn.dataset.tab).classList.remove('hidden');
    });
  });

  function landingError(msg) {
    el('landingError').textContent = msg;
    show('landingError');
  }

  el('btnCreate').addEventListener('click', async () => {
    const name = el('createName').value.trim() || 'Host';
    const maxPlayers = Number(el('createMax').value);
    const bots = Number(el('createBots').value) || 0;
    const res = await api('/api/create_room', { name, maxPlayers, bots });
    if (!res.ok) return landingError(res.error);
    takeSeat(res, name);
  });

  el('btnJoin').addEventListener('click', async () => {
    const name = el('joinName').value.trim() || 'Player';
    const code = el('joinCode').value.trim().toUpperCase();
    if (!code) return landingError('Enter a room code.');
    const res = await api('/api/join_room', { code, name });
    if (!res.ok) return landingError(res.error);
    takeSeat(res, name);
  });

  // ---------- lobby ----------
  function enterLobby() {
    el('lobbyCode').textContent = state.code;
    el('shareLink').value = `${location.origin}/?join=${state.code}`;
    showScreen('lobby');
  }

  el('btnCopyLink').addEventListener('click', () => {
    el('shareLink').select();
    navigator.clipboard?.writeText(el('shareLink').value).catch(() => {});
  });

  el('btnAddBot').addEventListener('click', () => botAction('/api/add_bot', {}));

  el('btnStart').addEventListener('click', async () => {
    const res = await api('/api/start_game', { code: state.code, playerId: state.playerId, token: state.token });
    if (res && !res.ok) alert(res.error);
  });

  function lobbyBotError(msg) {
    const node = el('lobbyBotError');
    node.textContent = msg;
    node.classList.toggle('hidden', !msg);
  }

  async function botAction(pathname, extra) {
    const res = await api(pathname, Object.assign({ code: state.code, playerId: state.playerId, token: state.token }, extra));
    lobbyBotError(res && res.ok ? '' : (res && res.error) || 'Something went wrong.');
    return res;
  }

  function renderLobby(room) {
    el('lobbyCount').textContent = room.players.length;
    el('lobbyMax').textContent = room.maxPlayers;
    const isHost = room.hostId === state.playerId;

    // A room_state broadcast can land while the host is mid-rename, so remember which bot
    // name field was focused (and the caret) and restore it after the rebuild — otherwise
    // every keystroke would be yanked back to the server's copy of the name.
    const active = document.activeElement;
    const editingId = active && active.classList && active.classList.contains('bot-name-input')
      ? active.dataset.botId : null;
    const editingValue = editingId ? active.value : null;
    const caret = editingId ? active.selectionStart : null;

    const list = el('lobbyPlayers');
    list.innerHTML = '';
    room.players.forEach((p) => {
      const li = document.createElement('li');
      li.className = p.isBot ? 'is-bot' : '';

      if (p.isBot && isHost) {
        const input = document.createElement('input');
        input.className = 'bot-name-input';
        input.dataset.botId = p.id;
        input.value = p.name;
        input.maxLength = 20;
        input.setAttribute('aria-label', 'Bot name');
        const commit = () => {
          const name = input.value.trim();
          if (!name || name === p.name) { input.value = p.name; return; }
          botAction('/api/rename_bot', { botId: p.id, name });
        };
        input.addEventListener('blur', commit);
        input.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); }
          if (ev.key === 'Escape') { input.value = p.name; input.blur(); }
        });
        li.appendChild(input);
      } else {
        const label = document.createElement('span');
        label.textContent = p.name + (p.id === state.playerId ? ' (you)' : '')
          + (!p.isBot && !p.connected ? ' — offline' : '');
        if (!p.isBot && !p.connected) label.classList.add('offline');
        li.appendChild(label);
      }

      const tags = document.createElement('span');
      tags.className = 'lobby-tags';
      if (p.isBot) {
        // Just the marker. The name beside it already reads "GTO Bot" by default, and
        // when a bot has been renamed this is the only thing that needs to say what it is.
        const bt = document.createElement('span');
        bt.className = 'tag bot-tag';
        bt.textContent = '🤖';
        bt.title = 'GTO bot';
        bt.setAttribute('aria-label', 'GTO bot');
        tags.appendChild(bt);
      }
      if (p.id === room.hostId) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = 'HOST';
        tags.appendChild(tag);
      }
      if (p.isBot && isHost && room.phase === 'lobby') {
        const rm = document.createElement('button');
        rm.className = 'bot-remove';
        rm.title = 'Remove this bot';
        rm.textContent = '✕';
        rm.addEventListener('click', () => botAction('/api/remove_bot', { botId: p.id }));
        tags.appendChild(rm);
      }
      li.appendChild(tags);
      list.appendChild(li);
    });

    if (editingId) {
      const again = list.querySelector(`.bot-name-input[data-bot-id="${editingId}"]`);
      if (again) {
        again.value = editingValue;
        again.focus();
        try { again.setSelectionRange(caret, caret); } catch (e) { /* not supported, fine */ }
      }
    }

    const canAddBot = isHost && room.phase === 'lobby' && room.players.length < room.maxPlayers;
    el('lobbyBotRow').classList.toggle('hidden', !isHost || room.phase !== 'lobby');
    el('btnAddBot').disabled = !canAddBot;
    el('btnAddBot').textContent = canAddBot ? '+ Add GTO bot' : 'Table full';

    if (isHost && room.players.length >= 2) {
      show('btnStart');
      el('lobbyHint').textContent = '';
    } else {
      hide('btnStart');
      el('lobbyHint').textContent = isHost ? 'Need at least 2 players to start.' : 'Waiting for the host to start the game…';
    }
  }

  // A room_state event is the server's one source of truth about the room, so this is the
  // single place a phase change moves the player between screens.
  function handleRoomState(room) {
    state.room = room;
    state.roomStateAt = Date.now();
    if (room.phase === 'arranging') startTomatoTick(); else stopTomatoTick();
    if (room.phase === 'lobby') {
      enterLobby();
      renderLobby(room);
    } else if (room.phase === 'arranging') {
      // Keep the header honest even if a state update lands after the screen was rendered.
      el('handNumber').textContent = room.handNumber;
      if (sittingOut()) { stopReveal(); showScreen('game'); }
      renderSitOut();
      updateLockStatus();
    } else if (room.phase === 'results') {
      renderReadyBar();
      if (revealInProgress) return; // don't let a late room_state event show the button mid-reveal
      renderNextHandButton();
    }
  }

  function mySeat() {
    return state.room ? state.room.players.find((p) => p.id === state.playerId) : null;
  }
  function sittingOut() {
    const me = mySeat();
    return !!me && me.sittingOut;
  }

  // Not dealt in: the table strip stays, the arranger makes way for one line of explanation.
  function renderSitOut() {
    const out = sittingOut();
    el('gameArranger').classList.toggle('hidden', out);
    el('sitOutNote').classList.toggle('hidden', !out);
  }

  // Up to two people, the host deals. With more, the ready check does.
  function renderNextHandButton() {
    const hostDeals = state.room && !state.room.readyCheck && state.room.hostId === state.playerId;
    el('btnNextHand').classList.toggle('hidden', !hostDeals);
  }

  // ---------- ready check ----------
  let readyTick = null;
  let readyOpenTimer = null;
  let autoTickedHand = null;   // one automatic tick per hand, so a refusal cannot loop

  function readyMsLeft() {
    if (!state.room || state.room.readyLeftMs == null) return null;
    return Math.max(0, state.room.readyLeftMs - (Date.now() - state.roomStateAt));
  }

  function renderReadyBar() {
    const room = state.room;
    const on = !!room && room.phase === 'results' && room.readyCheck;
    const opensIn = on ? room.readyOpensInMs - (Date.now() - state.roomStateAt) : 0;
    el('readyBar').classList.toggle('hidden', !on || opensIn > 0);
    el('screen-results').classList.toggle('has-ready-bar', on);
    clearInterval(readyTick);
    clearTimeout(readyOpenTimer);
    if (!on) return;
    if (opensIn > 0) {
      readyOpenTimer = setTimeout(renderReadyBar, opensIn + 20);
      return;
    }
    const me = mySeat();
    el('readyBox').checked = !!me && me.ready;
    el('autoReadyBox').checked = !!me && me.autoReady;
    autoTick();

    const seats = el('readySeats');
    seats.innerHTML = '';
    room.players.filter((p) => !p.isBot).forEach((p) => {
      const chip = document.createElement('span');
      chip.className = 'seat-chip' + (p.ready ? ' locked' : '');
      const name = document.createElement('span');
      name.className = 'seat-name';
      name.textContent = p.id === state.playerId ? 'You' : p.name;
      const mark = document.createElement('span');
      mark.className = 'seat-state';
      mark.textContent = p.ready ? '✓' : !p.connected ? 'offline' : p.autoReady ? 'auto' : '…';
      chip.append(name, mark);
      seats.appendChild(chip);
    });

    const paint = () => {
      const left = readyMsLeft();
      const ready = !!me && (me.ready || me.autoReady);   // either way, dealt in
      let text = 'Tick when you want the next hand.';
      if (left !== null) {
        const s = Math.ceil(left / 1000);
        text = ready ? `Next hand in ${s}s, or as soon as everyone is ready.`
          : `Next hand in ${s}s. Tick to be dealt in, or sit this one out.`;
      } else if (me && me.ready) {
        text = 'Waiting for one more player.';
      } else if (ready) {
        text = 'Ticks itself when your showdown ends.';
      }
      el('readyText').textContent = text;
      el('readyBar').classList.toggle('urgent', left !== null && !ready);
    };
    paint();
    if (readyMsLeft() !== null) readyTick = setInterval(paint, 250);
  }

  async function sendReady(ready) {
    const res = await api('/api/ready', {
      code: state.code, playerId: state.playerId, token: state.token, ready
    });
    // The hand can start in the instant between the tick and the server hearing it.
    if (!res.ok) renderReadyBar();
  }

  // Auto-ready waits for your own showdown to finish, so it never cuts it short for you.
  function autoTick() {
    const room = state.room;
    const me = mySeat();
    if (!me || !me.autoReady || me.ready || revealInProgress) return;
    if (room.phase !== 'results' || !room.readyCheck || el('readyBar').classList.contains('hidden')) return;
    if (autoTickedHand === room.handNumber) return;
    autoTickedHand = room.handNumber;
    sendReady(true);
  }

  el('readyBox').addEventListener('change', (ev) => sendReady(ev.target.checked));
  el('autoReadyBox').addEventListener('change', (ev) => {
    autoTickedHand = null;
    api('/api/auto_ready', {
      code: state.code, playerId: state.playerId, token: state.token, on: ev.target.checked
    });
  });

  // ---------- arranging ----------
  function liveCapacity() {
    return CAPACITY;
  }

  function handleYourHand({ hand, assignment }) {
    stopReveal();   // the next hand can start while you are still watching the last one
    state.myHand = hand;
    state.locked = !!assignment;
    // The server re-sends your hand whenever the connection comes back, which on a phone is
    // every time the screen wakes. Until it is locked, your own copy is the current one.
    state.assignment = deepCopy(assignment || draftFor(hand) || { one: [], two: [], four: [] });
    state.selectedCard = null;
    state.targetSlot = null;
    hide('gameError');
    showScreen('game');
    renderSitOut();
    renderGame();
  }

  function deepCopy(o) { return JSON.parse(JSON.stringify(o)); }

  function trayCards() {
    const used = new Set([...state.assignment.one, ...state.assignment.two, ...state.assignment.four]);
    return sortCards(state.myHand.filter((c) => !used.has(c)), cardSortMode);
  }

  function renderGame() {
    saveDraft();
    el('handNumber').textContent = state.room ? state.room.handNumber : '';

    el('slotTitleOne').textContent = '1-Card Hand';
    el('slotTitleTwo').textContent = '2-Card Hand';
    el('slotTitleFour').textContent = '4-Card PLO Hand';

    const cap = CAPACITY;
    const disabled = state.locked;
    ['one', 'two', 'four'].forEach((slot) => {
      const container = el('slot' + capitalize(slot));
      container.innerHTML = '';
      state.assignment[slot].forEach((c) => {
        const cardNode = cardEl(c);
        if (!disabled) {
          cardNode.addEventListener('click', () => {
            state.assignment[slot] = state.assignment[slot].filter((x) => x !== c);
            state.selectedCard = null;
            state.targetSlot = slot;   // taking a card out usually means swapping it
            renderGame();
          });
        }
        container.appendChild(cardNode);
      });
      fillSlotGhosts(container, state.assignment[slot].length, cap[slot]);
    });
    markDropTargets('gameSlots', state.assignment, !disabled && !!state.selectedCard, cap);
    markNextSlot('gameSlots', state.assignment, state.targetSlot, !disabled);
    setTrayHint('gameTrayHint', !disabled
      && !state.assignment.one.length && !state.assignment.two.length && !state.assignment.four.length);

    const tray = el('tray');
    tray.innerHTML = '';
    if (disabled) {
      const msg = document.createElement('div');
      msg.className = 'hint';
      msg.textContent = 'Hand locked — waiting for other players…';
      tray.appendChild(msg);
    } else {
      trayCards().forEach((c) => {
        const cardNode = cardEl(c);
        if (state.selectedCard === c) cardNode.classList.add('selected');
        cardNode.addEventListener('click', (ev) => {
          if (placesAtOnce(ev)) {
            placeInFirstOpenSlot(state.assignment, c, touchInput && state.targetSlot);
            { const S = Snd(); if (S) S.place(); }
            state.selectedCard = null;
            renderGame();
            return;
          }
          state.selectedCard = state.selectedCard === c ? null : c;
          renderGame();
        });
        tray.appendChild(cardNode);
      });
    }

    document.querySelectorAll('#screen-game .slot').forEach((slotDiv) => {
      slotDiv.onclick = (ev) => {
        if (disabled) return;
        const slot = slotDiv.dataset.slot;
        if (!state.selectedCard) {
          if (touchInput) { state.targetSlot = slot; renderGame(); }
          return;
        }
        if (state.assignment[slot].length >= cap[slot]) return;
        state.assignment[slot].push(state.selectedCard);
        { const S = Snd(); if (S) S.place(); }
        state.selectedCard = null;
        renderGame();
      };
    });

    const allPlaced = trayCards().length === 0
      && state.assignment.one.length === cap.one
      && state.assignment.two.length === cap.two
      && state.assignment.four.length === cap.four;
    el('btnLock').disabled = disabled || !allPlaced;
    el('btnClear').disabled = disabled;

    updateLockStatus();
  }

  function capitalize(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

  // Tap or ⌘/Ctrl+click a tray card to skip the select-then-click-a-slot dance: it drops
  // straight into the preferred slot, or the first (1-card, 2-card, 4-card) with room.
  // No-ops if every slot is full. Shared by the live game and Practice Mode, each with
  // their own separate assignment object.
  function placeInFirstOpenSlot(assignment, card, preferred) {
    const slot = nextOpenSlot(assignment, preferred);
    if (slot) assignment[slot].push(card);
    return !!slot;
  }

  el('btnClear').addEventListener('click', () => {
    state.assignment = { one: [], two: [], four: [] };
    state.selectedCard = null;
    state.targetSlot = null;
    renderGame();
  });

  el('btnLock').addEventListener('click', async () => {
    const res = await api('/api/lock_hand', { code: state.code, playerId: state.playerId, token: state.token, assignment: state.assignment });
    if (!res.ok) {
      el('gameError').textContent = res.error;
      show('gameError');
      return;
    }
    // committing the hand is the one decision you make, so it gets a small two-note close
    { const S = Snd(); if (S) S.lock(); }
    hide('gameError');
    state.locked = true;
    renderGame();
  });

  function updateLockStatus() {
    if (!state.room) return;
    const players = state.room.players;
    const playing = players.filter((p) => !p.sittingOut);
    const lockedCount = playing.filter((p) => p.locked).length;
    el('lockStatus').textContent = `${lockedCount}/${playing.length} locked`;

    // Who the table is actually waiting on. Without this a bot solving its hand looks
    // identical to a human who wandered off, which is exactly the moment the game feels
    // like it has hung.
    const strip = el('seatStatus');
    strip.innerHTML = '';
    players.forEach((p) => {
      const chip = document.createElement('span');
      const thinking = !!p.thinking && !p.locked;
      chip.className = 'seat-chip' + (p.locked ? ' locked' : thinking ? ' thinking' : '');

      const name = document.createElement('span');
      name.className = 'seat-name';
      name.textContent = p.name + (p.id === state.playerId ? ' (you)' : '');
      chip.appendChild(name);

      const status = document.createElement('span');
      status.className = 'seat-state';
      if (p.sittingOut) {
        status.textContent = 'sitting out';
      } else if (p.locked) {
        status.textContent = '✓';
      } else if (thinking) {
        const dots = document.createElement('span');
        dots.className = 'seat-dots';
        dots.innerHTML = '<i></i><i></i><i></i>';
        status.appendChild(dots);
        const word = document.createElement('span');
        word.className = 'seat-word';
        word.textContent = 'thinking';
        status.appendChild(word);
      } else {
        status.textContent = p.isBot ? 'waiting' : (p.connected ? 'arranging…' : 'offline');
      }
      chip.appendChild(status);

      // Once a seat has sat on its hand past the threshold, everyone else gets the option
      // to say so. Purely cosmetic — it never touches the hand, the clock or the score.
      const left = tomatoesLeft();
      if (!p.locked && !p.sittingOut && p.id !== state.playerId && tomatoesUnlocked() && left > 0) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'seat-tomato';
        btn.title = `Throw a tomato at ${p.name} (${left} left this round)`;
        btn.setAttribute('aria-label', btn.title);
        btn.textContent = '🍅'.repeat(left);
        btn.addEventListener('click', () => throwTomatoAt(p.id, btn));
        chip.appendChild(btn);
      }

      strip.appendChild(chip);
    });
  }

  // ---------- tomatoes ----------
  // The server decides when a seat is fair game and tells every client the same number, so
  // the button appears for the whole table at the same moment rather than whenever each
  // client happened to start counting.
  let tomatoTick = null;

  function tomatoesLeft() {
    const me = mySeat();
    return me ? me.tomatoesLeft : 0;
  }

  function tomatoesUnlocked() {
    if (!state.room || state.room.phase !== 'arranging') return false;
    const after = state.room.tomatoAfterMs || 20000;
    return arrangingElapsed() >= after;
  }

  // room.arrangingMs is a snapshot from when the state was sent; keep counting from there.
  function arrangingElapsed() {
    if (!state.room || !state.roomStateAt) return 0;
    return (state.room.arrangingMs || 0) + (Date.now() - state.roomStateAt);
  }

  // While a hand is being arranged, re-render the strip each second so the button appears
  // on time without waiting for the next server broadcast.
  function startTomatoTick() {
    stopTomatoTick();
    tomatoTick = setInterval(() => {
      if (!state.room || state.room.phase !== 'arranging') { stopTomatoTick(); return; }
      const strip = el('seatStatus');
      const already = strip && strip.querySelector('.seat-tomato');
      if (tomatoesUnlocked() && tomatoesLeft() > 0 && !already) updateLockStatus();
    }, 1000);
  }
  function stopTomatoTick() {
    if (tomatoTick) { clearInterval(tomatoTick); tomatoTick = null; }
  }

  async function throwTomatoAt(targetId, btn) {
    if (btn) { btn.disabled = true; setTimeout(() => { btn.disabled = false; }, 1200); }
    const res = await api('/api/throw_tomato', {
      code: state.code, playerId: state.playerId, token: state.token, targetId
    });
    if (res && !res.ok && res.error) showTomatoToast(res.error);
    if (res && res.ok && mySeat()) {
      mySeat().tomatoesLeft = res.left;
      // Redrawn once the cooldown is up, so the button is not swapped for a live one early.
      setTimeout(updateLockStatus, 1200);
    }
  }

  function showTomatoToast(text) {
    const old = document.querySelector('.tomato-toast');
    if (old) old.remove();
    const el2 = document.createElement('div');
    el2.className = 'tomato-toast';
    el2.setAttribute('role', 'status');
    el2.textContent = text;
    document.body.appendChild(el2);
    setTimeout(() => el2.remove(), 2500);
  }

  function handleTomato(msg) {
    if (!msg) return;
    if (msg.to !== state.playerId) return;   // it is aimed at someone else's screen
    if (window.Tomato) window.Tomato.splat({ seed: msg.seed, fromName: msg.fromName });
    const S = Snd(); if (S) S.splat();
    showTomatoToast('🍅 ' + msg.fromName + ' says hurry up');
  }

  // ---------- results ----------
  // The full results payload arrives from the server all at once (nothing is hidden),
  // but we reveal it to the player as a staged, timed "sweat" sequence: hole cards are
  // shown first (like a showdown), then each board is run one at a time — cards land,
  // then what everyone made on that board is revealed, then every comparison for that
  // board is stepped through live with the point swing posted right on the hand it
  // came from. Total runtime targets ~15s for a heads-up hand and scales up naturally
  // for more players/comparisons. "Skip" jumps straight to the end state.
  const RESULTS_TARGET_MS = 15000;
  let revealState = null; // { timers: [], cancelled: false }

  // How this player wants the showdown paced. It's a local preference, not a room setting:
  // the results payload is already complete and identical for everyone, so two players at
  // the same table can watch it at different speeds without desyncing anything. The host's
  // "Deal Next Hand" still moves everyone on together, exactly as before.
  //
  //   fast — the original board-by-board sweat, with your own hand in the main column
  //   slow — your duels one at a time: you versus each opponent, all six comparisons,
  //          then the loser's hand dims and a big enough win gets a flourish
  const REVEAL_PACE_KEY = 'taiwanese-poker-reveal-pace';
  let revealPace = 'fast';
  try {
    const saved = localStorage.getItem(REVEAL_PACE_KEY);
    if (saved === 'slow' || saved === 'fast') revealPace = saved;
  } catch (e) { /* private mode — just use the default */ }

  function renderPaceUi() {
    document.querySelectorAll('#paceRow .pace-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.pace === revealPace);
    });
  }
  renderPaceUi();

  document.querySelectorAll('#paceRow .pace-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (revealPace === btn.dataset.pace) return;
      revealPace = btn.dataset.pace;
      try { localStorage.setItem(REVEAL_PACE_KEY, revealPace); } catch (e) { /* ignore */ }
      renderPaceUi();
      // Switching mid-showdown replays this hand at the new pace rather than making you
      // wait for the next one — which is also how most people will discover the setting.
      if (state.lastResults && !el('screen-results').classList.contains('hidden')) {
        clearRevealTimers();
        startResultsReveal(state.lastResults);
      }
    });
  });

  function handleResults(results) {
    // Re-sent when a dropped connection comes back. If this hand is already on screen,
    // leave it alone rather than starting the showdown again.
    const seen = state.lastResults && state.lastResults.handNumber === results.handNumber
      && !el('screen-results').classList.contains('hidden');
    state.lastResults = results;
    showScreen('results');
    if (seen) return;
    // A reload lands on the result, and so does anyone who sat the hand out: the showdown
    // is your duels, and they had none.
    const played = results.players.some((p) => p.id === state.playerId);
    if (results.snapshot || !played) {
      stopReveal();
      resetResultsScreen(results);
      fastForwardResults(results, { silent: true });
      return;
    }
    startResultsReveal(results);
  }

  function stopReveal() {
    clearRevealTimers();
    revealInProgress = false;
    hide('btnSkipReveal');
    hide('revealStatus');
  }

  function clearRevealTimers() {
    if (revealState) {
      revealState.timers.forEach((t) => clearTimeout(t));
      revealState.cancelled = true;
    }
  }

  function runQueue(myRevealState, queue) {
    let i = 0;
    function step() {
      if (myRevealState.cancelled || i >= queue.length) return;
      const item = queue[i++];
      const t = setTimeout(() => {
        if (myRevealState.cancelled) return;
        item.run();
        step();
      }, item.delay);
      myRevealState.timers.push(t);
    }
    step();
  }

  // Fast and Slow are the same showdown — the same felt, the same duels, the same order —
  // run at different speeds. Fast used to be a separate board-by-board reveal, which meant
  // two implementations of "show the player what happened": two things to keep in step,
  // and two chances for the game to explain itself differently to two people at one table.
  const REVEAL_SPEEDS = { fast: 2.6, slow: 1 };

  function startResultsReveal(r) {
    startDuelReveal(r, REVEAL_SPEEDS[revealPace] || 1);
  }

  // Wipe the results screen back to empty. Both paces start here, so switching pace
  // mid-hand can simply re-run from scratch.
  function resetResultsScreen(r) {
    el('resultsHandNumber').textContent = r.handNumber;
    hide('homerunBanner');
    el('homerunBanner').innerHTML = '';
    el('homerunBanner').classList.remove('reveal');
    el('boardsRow').innerHTML = '';
    el('duelStage').innerHTML = '';
    el('duelStage').classList.add('hidden');
    clearResultsPlayers();
    el('scoreboard').innerHTML = '';
    el('scoreboard').classList.remove('card-reveal');
    el('comparisonLog').innerHTML = '';
    // Closed. It is every comparison at the table as raw text — the longest thing on the
    // page and, now that the duels walk you through the hand, the least needed. It stays
    // one click away for anyone checking the arithmetic.
    const logDetails = el('comparisonLog').closest('details');
    if (logDetails) logDetails.open = false;
    hide('btnNextHand');
  }

  function nameMapFor(r) {
    const nameById = {};
    r.players.forEach((p) => (nameById[p.id] = p.name));
    return nameById;
  }

  // The per-player detail boxes, fully revealed, with every point badge settled. This is
  // where the fast reveal ends up naturally; slow mode renders it in one go at the end so
  // both paces finish on the same screen.
  function renderFullDetail(r) {
    const nameById = nameMapFor(r);
    el('boardsRow').innerHTML = '';
    clearResultsPlayers();
    el('comparisonLog').innerHTML = '';

    r.players.forEach((p) => appendPlayerSkeleton(r, p));

    const cellPoints = {};
    [0, 1].forEach((boardIdx) => {
      ensureBoardBlock(boardIdx, BOARD_LABEL[boardIdx]);
      r.boards[boardIdx].forEach((c) => appendBoardCard(boardIdx, c));
      r.players.forEach((p) => {
        DUEL_CATS.forEach((cat) => revealPlayerBoardHand(r, p, cat, boardIdx));
      });
      r.comparisons.filter((c) => c.boardIndex === boardIdx).forEach((c) => {
        appendComparisonLine(c, nameById);
        if (c.winner) {
          const loser = c.winner === c.playerA ? c.playerB : c.playerA;
          bumpCellPoints(cellPoints, c.winner, c.category, c.boardIndex, c.points);
          bumpCellPoints(cellPoints, loser, c.category, c.boardIndex, -c.points);
        }
      });
    });
  }

  // ---------- the showdown: your duels, one at a time ----------
  // Scoring in this game is pairwise — you play a separate 6-comparison match against each
  // opponent (3 hands x 2 boards), and your score for the hand is the sum of those matches.
  // The fast reveal walks the table board by board, which is efficient but blurs that
  // structure. Slow mode shows it directly: one opponent at a time, all six comparisons,
  // then a verdict. You only watch the duels you're actually in.

  const DUEL_CATS = ['one', 'two', 'four'];
  const BOARD_LABEL = ['Board A', 'Board B'];
  const DUEL_MATCH_TOTAL = 12;      // 1 + 2 + 3 points, on each of two boards
  const DUEL_DOMINANT = 8;          // net swing that counts as a wide-margin win
  const MONSTER_CATEGORY = 7;       // score[0]: 7 = Quads, 8 = Straight Flush

  // Pull one pairing out of the full results payload.
  function buildDuel(r, oppId) {
    const me = state.playerId;
    const isOurs = (c) => (c.playerA === me && c.playerB === oppId)
      || (c.playerA === oppId && c.playerB === me);
    const comps = r.comparisons.filter(isOurs).slice().sort((a, b) =>
      a.boardIndex - b.boardIndex || DUEL_CATS.indexOf(a.category) - DUEL_CATS.indexOf(b.category));

    let mine = 0;
    let theirs = 0;
    comps.forEach((c) => {
      if (c.winner === me) mine += c.points;
      else if (c.winner === oppId) theirs += c.points;
    });

    const homerun = (r.homeruns || []).find(isOurs) || null;

    // A board sweep is all three hands on one board going the same way. It isn't a scoring
    // rule — only the full 6-for-6 sweep pays a bonus — but it's the moment worth watching.
    let sweepBoard = null;
    let sweepWinner = null;
    [0, 1].forEach((bi) => {
      const onBoard = comps.filter((c) => c.boardIndex === bi);
      if (onBoard.length === 3 && onBoard[0].winner && onBoard.every((c) => c.winner === onBoard[0].winner)) {
        sweepBoard = bi;
        sweepWinner = onBoard[0].winner;
      }
    });

    // Per hand-group, across both boards. This is the unit the slow reveal turns over:
    // each category is settled on its own before the next one is shown.
    //   net > 0  you take the group outright          -> their cards go face down
    //   net < 0  they take it                         -> your cards go face down
    //   net == 0 a chop (a board each, or ties)       -> both go face down
    const byCat = {};
    DUEL_CATS.forEach((cat) => {
      const inCat = comps.filter((c) => c.category === cat);
      const boards = [0, 1].map((bi) => {
        const c = inCat.find((x) => x.boardIndex === bi);
        return { winner: c ? c.winner : null, points: c ? c.points : 0 };
      });
      let catNet = 0;
      boards.forEach((b) => {
        if (b.winner === me) catNet += b.points;
        else if (b.winner === oppId) catNet -= b.points;
      });
      const split = boards[0].winner && boards[1].winner && boards[0].winner !== boards[1].winner;
      byCat[cat] = {
        cat,
        boards,
        net: catNet,
        winner: catNet > 0 ? me : catNet < 0 ? oppId : null,
        // "chop" is the headline case of a nil result: you each took a board.
        chop: catNet === 0,
        split: !!split
      };
    });

    const net = mine - theirs;
    const winner = net > 0 ? me : net < 0 ? oppId : null;

    // Strongest flourish wins — a homerun is already a board sweep and already dominant.
    let effect = null;
    if (homerun) effect = { tier: 'homerun', label: '⚾ HOMERUN', note: 'all six comparisons — the match total doubles', who: homerun.winner };
    else if (sweepBoard !== null) effect = { tier: 'sweep', label: '🧹 BOARD SWEEP', note: 'all three hands on ' + BOARD_LABEL[sweepBoard], who: sweepWinner };
    else if (Math.abs(net) >= DUEL_DOMINANT) effect = { tier: 'dominant', label: '💥 DOMINANT', note: Math.abs(net) + ' of ' + DUEL_MATCH_TOTAL + ' points', who: winner };

    return { oppId, comps, byCat, mine, theirs, net, winner, homerun, effect };
  }

  function duelsForViewer(r) {
    return r.players
      .filter((p) => p.id !== state.playerId)
      .map((p) => buildDuel(r, p.id))
      .filter((d) => d.comps.length > 0);
  }

  // A card that can be turned over. The reveal starts every hand face down on the felt and
  // turns groups up one at a time, so the card needs two faces rather than a single div.
  function flipCardEl(card) {
    const flip = document.createElement('div');
    flip.className = 'flip';
    const inner = document.createElement('div');
    inner.className = 'flip-inner';
    const back = document.createElement('div');
    back.className = 'flip-face flip-back';
    const front = document.createElement('div');
    front.className = 'flip-face flip-front';
    front.appendChild(cardEl(card));
    inner.appendChild(back);
    inner.appendChild(front);
    flip.appendChild(inner);
    return flip;
  }

  // One player's three hand-groups. `faceDown` is how a duel starts; the opening sweat
  // deals your own hand face up instead, because it is yours and you already know it.
  function duelHandRow(r, playerId, oppId, key, opts = {}) {
    const player = r.players.find((p) => p.id === playerId);
    const row = document.createElement('div');
    row.className = 'duel-hand-row';
    DUEL_CATS.forEach((cat) => {
      const group = document.createElement('div');
      group.className = 'duel-group';
      group.id = 'duelGroup-' + oppId + '-' + key + '-' + cat;

      const label = document.createElement('div');
      label.className = 'duel-group-cap';
      label.textContent = SLOT_TITLES[cat].replace(' Hand', '');
      group.appendChild(label);

      const cards = document.createElement('div');
      cards.className = 'duel-group-cards';
      cards.id = 'duelGroupCards-' + oppId + '-' + key + '-' + cat;
      if (!opts.empty) {
        player.assignment[cat].forEach((c) => {
          const node = flipCardEl(c);
          if (opts.faceUp) node.classList.add('is-up');
          cards.appendChild(node);
        });
      }
      group.appendChild(cards);

      // One line per runout, each filled in as that board is compared. Both lines exist
      // from the start so the felt never changes height when they appear.
      const made = document.createElement('div');
      made.className = 'duel-made';
      [0, 1].forEach((bi) => {
        const line = document.createElement('span');
        line.className = 'duel-made-line' + (key === 'me' ? ' mine' : '');
        line.id = 'duelMade-' + oppId + '-' + key + '-' + cat + '-' + bi;
        made.appendChild(line);
      });
      group.appendChild(made);

      row.appendChild(group);
    });
    return row;
  }

  // One board, in the middle, the way it sits on a real table.
  function duelBoardStrip(r, oppId, opts = {}) {
    const strip = document.createElement('div');
    strip.className = 'duel-boards';
    strip.id = 'duelStrip-' + oppId;
    [0, 1].forEach((bi) => {
      const block = document.createElement('div');
      block.className = 'duel-board';
      block.dataset.board = String(bi);
      block.id = 'duelBoard-' + oppId + '-' + bi;
      const lbl = document.createElement('span');
      lbl.className = 'duel-board-label';
      lbl.textContent = bi === 0 ? 'A' : 'B';
      block.appendChild(lbl);
      const cards = document.createElement('div');
      cards.className = 'duel-board-cards';
      cards.id = 'duelBoardCards-' + oppId + '-' + bi;
      if (!opts.empty) r.boards[bi].forEach((c) => cards.appendChild(cardEl(c, { size: 'small' })));
      block.appendChild(cards);
      strip.appendChild(block);
    });
    return strip;
  }

  // The whole duel on one screen: them across the top, the two runouts down the middle,
  // your hand in front. One duel is on screen at a time and the next replaces it, so
  // nothing scrolls and there is only ever one thing to look at.
  function buildDuelTable(r, duel, idx, total) {
    const opp = r.players.find((p) => p.id === duel.oppId);
    const stage = el('duelStage');
    stage.innerHTML = '';

    const panel = document.createElement('div');
    panel.className = 'duel card-reveal';
    panel.id = 'duel-' + duel.oppId;

    const head = document.createElement('div');
    head.className = 'duel-head';
    const counter = document.createElement('span');
    counter.className = 'duel-counter';
    counter.textContent = 'Duel ' + idx + ' of ' + total;
    const title = document.createElement('span');
    title.className = 'duel-title';
    title.textContent = 'You vs ' + opp.name;
    const score = document.createElement('span');
    score.className = 'duel-score';
    score.id = 'duelScore-' + duel.oppId;
    score.textContent = '0';
    head.appendChild(counter);
    head.appendChild(title);
    head.appendChild(score);
    panel.appendChild(head);

    const felt = document.createElement('div');
    felt.className = 'duel-felt';
    felt.id = 'duelFelt-' + duel.oppId;

    const theirName = document.createElement('div');
    theirName.className = 'duel-seat-name';
    theirName.textContent = opp.name;
    felt.appendChild(theirName);
    felt.appendChild(duelHandRow(r, duel.oppId, duel.oppId, 'opp'));
    felt.appendChild(duelBoardStrip(r, duel.oppId));
    felt.appendChild(duelHandRow(r, state.playerId, duel.oppId, 'me'));
    const myName = document.createElement('div');
    myName.className = 'duel-seat-name';
    myName.textContent = 'You';
    felt.appendChild(myName);

    const marks = document.createElement('div');
    marks.className = 'duel-marks';
    DUEL_CATS.forEach((cat) => {
      const m = document.createElement('div');
      m.className = 'duel-mark';
      m.id = 'duelMark-' + duel.oppId + '-' + cat;
      marks.appendChild(m);
    });
    felt.appendChild(marks);

    panel.appendChild(felt);

    const outcome = document.createElement('div');
    outcome.className = 'duel-outcome';
    outcome.id = 'duelOutcome-' + duel.oppId;
    panel.appendChild(outcome);

    stage.appendChild(panel);
    return panel;
  }

  // Compare ONE runout for one hand-group. The dealer pushes the winning five forward on
  // the shared board and lifts the winner's own cards with them; the loser's stay flat.
  // Both sides' made hands are named underneath, so you can see what beat what.
  function revealBoard(r, duel, cat, bi) {
    const me = state.playerId;
    const info = duel.byCat[cat].boards[bi];
    const winner = info.winner;

    const block = el('duelBoard-' + duel.oppId + '-' + bi);
    if (block) block.classList.add('live');

    if (winner) {
      const used = new Set(r.evals[winner][cat][bi].cards || []);
      const boardCards = el('duelBoardCards-' + duel.oppId + '-' + bi);
      if (boardCards) {
        boardCards.querySelectorAll('.playing-card').forEach((c) => {
          if (used.has(c.dataset.card)) c.classList.add('played');
        });
      }
      const key = winner === me ? 'me' : 'opp';
      const groupCards = el('duelGroupCards-' + duel.oppId + '-' + key + '-' + cat);
      if (groupCards) {
        groupCards.querySelectorAll('.flip').forEach((f) => {
          const card = f.querySelector('.playing-card');
          if (card && used.has(card.dataset.card)) f.classList.add('played');
        });
      }
    }

    [[me, 'me'], [duel.oppId, 'opp']].forEach(([pid, key]) => {
      const line = el('duelMade-' + duel.oppId + '-' + key + '-' + cat + '-' + bi);
      if (!line) return;
      const strength = Math.max(0, Math.min(8, (r.evals[pid][cat][bi].score || [])[0] | 0));
      line.textContent = (bi === 0 ? 'A ' : 'B ') + r.evals[pid][cat][bi].category;
      // Your own line is graded by what you actually made — dull for a high card, brighter
      // and heavier the better it gets — so that in a felt holding four of these your eye
      // has one thing to follow. The opponent's stays flat; outcome still sets the hue.
      line.className = 'duel-made-line shown ' + (pid === me ? 'mine hand-s' + strength + ' ' : '')
        + (winner === pid ? 'won' : winner ? 'lost' : 'tied');
      if (strength >= MONSTER_CATEGORY) line.classList.add('monster');
    });
  }

  // Clear one group's highlights before the next group is turned over.
  function clearCategoryHighlights(duel) {
    const felt = el('duelFelt-' + duel.oppId);
    if (!felt) return;
    felt.querySelectorAll('.played').forEach((n) => n.classList.remove('played'));
    felt.querySelectorAll('.duel-board.live').forEach((n) => n.classList.remove('live'));
  }

  // The opening table: your own hand, dealt face up because it is yours, and the two
  // runouts coming out a card at a time. Same felt the duels use, so the cut to duel 1
  // feels like the same table rather than a different screen.
  function buildSweatTable(r) {
    const stage = el('duelStage');
    stage.innerHTML = '';

    const panel = document.createElement('div');
    panel.className = 'duel card-reveal';

    const head = document.createElement('div');
    head.className = 'duel-head';
    const counter = document.createElement('span');
    counter.className = 'duel-counter';
    counter.textContent = 'Showdown';
    const title = document.createElement('span');
    title.className = 'duel-title';
    title.textContent = 'Your hand';
    head.appendChild(counter);
    head.appendChild(title);
    panel.appendChild(head);

    const felt = document.createElement('div');
    felt.className = 'duel-felt';

    const boards = document.createElement('div');
    boards.className = 'duel-boards';
    [0, 1].forEach((bi) => {
      const block = document.createElement('div');
      block.className = 'duel-board';
      const lbl = document.createElement('span');
      lbl.className = 'duel-board-label';
      lbl.textContent = bi === 0 ? 'A' : 'B';
      block.appendChild(lbl);
      const cards = document.createElement('div');
      cards.className = 'duel-board-cards';
      cards.id = 'sweatBoardCards-' + bi;
      block.appendChild(cards);
      boards.appendChild(block);
    });
    felt.appendChild(boards);

    const row = document.createElement('div');
    row.className = 'duel-hand-row';
    DUEL_CATS.forEach((cat) => {
      const group = document.createElement('div');
      group.className = 'duel-group';
      const label = document.createElement('div');
      label.className = 'duel-group-cap';
      label.textContent = SLOT_TITLES[cat].replace(' Hand', '');
      group.appendChild(label);
      const cards = document.createElement('div');
      cards.className = 'duel-group-cards';
      cards.id = 'sweatGroupCards-' + cat;
      // Already arranged and locked, so it is simply on the table — face up, all at once.
      const mine = r.players.find((p) => p.id === state.playerId);
      if (mine) {
        mine.assignment[cat].forEach((c) => {
          const node = flipCardEl(c);
          node.classList.add('is-up');
          cards.appendChild(node);
        });
      }
      group.appendChild(cards);
      row.appendChild(group);
    });
    felt.appendChild(row);

    const myName = document.createElement('div');
    myName.className = 'duel-seat-name';
    myName.textContent = 'You';
    felt.appendChild(myName);

    panel.appendChild(felt);
    stage.appendChild(panel);
  }

  // Step 1 of a hand-group: both players' cards turn face up. Nothing is named yet —
  // the two runouts are then compared one at a time.
  function flipCategoryUp(r, duel, cat) {
    clearCategoryHighlights(duel);
    [[state.playerId, 'me'], [duel.oppId, 'opp']].forEach(([, key]) => {
      const group = el('duelGroup-' + duel.oppId + '-' + key + '-' + cat);
      if (!group) return;
      group.classList.add('active');
      // A player turns a hand over, not one card at a time — the whole group flips as one.
      group.querySelectorAll('.flip').forEach((f) => f.classList.add('is-up'));
    });
    const S = Snd(); if (S) S.flip();
  }

  // Step 2: the group is settled. The loser's cards turn back over and dim; on a chop both
  // sides go down, because neither hand won anything.
  function settleCategory(r, duel, cat, running) {
    const info = duel.byCat[cat];
    const me = state.playerId;
    const opp = r.players.find((p) => p.id === duel.oppId);

    const fold = (key) => {
      const group = el('duelGroup-' + duel.oppId + '-' + key + '-' + cat);
      if (!group) return;
      group.classList.add('folded');
      group.querySelectorAll('.flip').forEach((f) => f.classList.remove('is-up'));
    };
    const keep = (key) => {
      const group = el('duelGroup-' + duel.oppId + '-' + key + '-' + cat);
      if (group) group.classList.add('kept');
    };

    [['me'], ['opp']].forEach(([k]) => {
      const g = el('duelGroup-' + duel.oppId + '-' + k + '-' + cat);
      if (g) g.classList.remove('active');
    });

    if (info.chop) { fold('me'); fold('opp'); }
    else if (info.winner === me) { keep('me'); fold('opp'); }
    else { keep('opp'); fold('me'); }

    const mark = el('duelMark-' + duel.oppId + '-' + cat);
    if (mark) {
      const verdict = document.createElement('span');
      verdict.className = 'duel-mark-result ' + (info.net > 0 ? 'pos' : info.net < 0 ? 'neg' : 'even');
      verdict.textContent = info.chop
        ? (info.split ? 'Chop — a board each' : 'Chop')
        : (info.net > 0 ? 'You take it ' : opp.name + ' takes it ') + fmtSigned(info.net);
      mark.appendChild(verdict);
      mark.classList.add('settled');
    }

    // One number, not a scoreline: what this duel is worth to you so far. "7 – 2" makes
    // you do the subtraction; the thing you actually care about is the +5.
    running.net += info.net;
    const S = Snd(); if (S) S.settle(info.net, { split: !!info.split });

    const scoreEl = el('duelScore-' + duel.oppId);
    if (scoreEl) {
      scoreEl.textContent = fmtSigned(running.net);
      scoreEl.className = 'duel-score ' + (running.net > 0 ? 'pos' : running.net < 0 ? 'neg' : '');
    }
  }

  // End of a duel: the verdict, and a flourish if it was big.
  function settleDuel(r, duel, opts = {}) {
    const me = state.playerId;
    const opp = r.players.find((p) => p.id === duel.oppId);
    const box = el('duelOutcome-' + duel.oppId);
    if (!box) return;
    box.innerHTML = '';
    box.classList.remove('hidden');

    // One cue per duel, shaped by the result and sized by the margin — rather than a win
    // chime per flourish, which fired two or three times a hand and stopped meaning much.
    if (!opts.silent) {
      const S = Snd();
      if (S) {
        if (duel.homerun && duel.winner === me) S.homerun();
        else S.duel(duel.net, DUEL_MATCH_TOTAL);
      }
    }

    const verdict = document.createElement('span');
    verdict.className = 'duel-verdict ' + (duel.net > 0 ? 'pos' : duel.net < 0 ? 'neg' : 'even');
    const margin = Math.abs(duel.net);
    const swing = Math.abs(duel.homerun ? duel.net * 2 : duel.net);
    verdict.textContent = duel.net === 0
      ? 'Dead even — no points either way'
      : (duel.net > 0 ? 'You beat ' + opp.name : opp.name + ' beat you') + ' by ' + margin
        + (duel.homerun ? ' — doubled to ' + swing : '');
    box.appendChild(verdict);

    if (duel.effect) {
      const badge = document.createElement('span');
      const mine = duel.effect.who === me;
      badge.className = 'duel-effect tier-' + duel.effect.tier + (mine ? ' mine' : ' theirs');
      badge.textContent = duel.effect.label + ' · ' + duel.effect.note;
      box.appendChild(badge);
      if (!opts.silent) {
        const panel = el('duel-' + duel.oppId);
        if (panel) panel.classList.add('flourish', 'flourish-' + duel.effect.tier);
      }
    }
  }

  function startDuelReveal(r, speed) {
    clearRevealTimers();
    revealState = { timers: [], cancelled: false };
    const myRevealState = revealState;
    revealInProgress = true;

    resetResultsScreen(r);
    el('duelStage').classList.remove('hidden');
    show('btnSkipReveal');
    el('revealStatus').textContent = 'Hands are in…';
    show('revealStatus');

    const duels = duelsForViewer(r);
    const queue = [];

    // ---- the sweat ----
    // Your hand is already arranged and locked, so it is simply on the table. The runouts
    // have NOT happened yet, so they come out a card at a time — that is the part worth
    // sweating, and the only part of this sequence that is really a sequence.
    queue.push({
      delay: 350,
      run: () => {
        // Your hand is already arranged — it is simply there, not dealt to you again.
        // What has not happened yet is the runouts, and that is what you sweat.
        el('revealStatus').textContent = 'Your hand is in. Running the boards…';
        buildSweatTable(r);
      }
    });
    [0, 1].forEach((bi) => {
      queue.push({
        delay: bi === 0 ? 650 : 450,
        run: () => { el('revealStatus').textContent = 'Running ' + BOARD_LABEL[bi] + '…'; }
      });
      r.boards[bi].forEach((c, ci) => {
        queue.push({
          delay: 340,
          run: () => {
            const box = el('sweatBoardCards-' + bi);
            if (box) {
              const node = cardEl(c, { size: 'small' });
              node.classList.add('card-reveal');
              box.appendChild(node);
            }
            // the runout gains a little pitch as it completes, so ten cards landing in a
            // row read as one deal building rather than ten identical clicks
            const S = Snd(); if (S) S.deal((bi * 5 + ci) / 9);
          }
        });
      });
    });
    queue.push({ delay: 900, run: () => { el('revealStatus').textContent = 'Both boards are out.'; } });

    duels.forEach((duel, i) => {
      const opp = r.players.find((p) => p.id === duel.oppId);
      const running = { net: 0 };
      queue.push({
        delay: i === 0 ? 500 : 1100,
        run: () => {
          el('revealStatus').textContent = 'You vs ' + opp.name + ' — duel ' + (i + 1) + ' of ' + duels.length;
          buildDuelTable(r, duel, i + 1, duels.length);
        }
      });
      DUEL_CATS.forEach((cat) => {
        queue.push({ delay: 800, run: () => flipCategoryUp(r, duel, cat) });
        // Board A, then Board B half a second later — comparing both at once gave you two
        // results to read in the same instant and no sense of which came from where.
        queue.push({ delay: 950, run: () => revealBoard(r, duel, cat, 0) });
        queue.push({ delay: 500, run: () => revealBoard(r, duel, cat, 1) });
        // then a beat to take both in before the group is settled
        queue.push({ delay: 1500, run: () => settleCategory(r, duel, cat, running) });
      });
      queue.push({ delay: 900, run: () => settleDuel(r, duel) });
    });

    queue.push({ delay: duels.some((d) => d.effect) ? 1400 : 900,
      run: () => { el('revealStatus').textContent = 'Tallying final results…'; } });
    const hasHomerun = !!(r.homeruns && r.homeruns.length > 0);
    queue.push({ delay: 400, run: () => {
      el('duelStage').classList.add('hidden');
      renderFullDetail(r);
      if (hasHomerun) showHomerunBanner(r, nameMapFor(r));
    } });
    queue.push({ delay: hasHomerun ? 900 : 250, run: () => finishReveal(r) });

    // One place scales the whole thing: the beats stay in proportion at either speed, so
    // Fast is the same showdown watched at 2.6x rather than a different telling of it.
    // A floor keeps the quickest beats from collapsing into a single frame.
    if (speed && speed !== 1) {
      queue.forEach((step) => { step.delay = Math.max(60, Math.round(step.delay / speed)); });
    }

    runQueue(myRevealState, queue);
  }

  function ensureBoardBlock(boardIdx, label) {
    const block = document.createElement('div');
    block.className = 'board-block';
    const h = document.createElement('h4');
    h.textContent = label;
    block.appendChild(h);
    const cardsDiv = document.createElement('div');
    cardsDiv.className = 'board-cards';
    cardsDiv.id = 'boardCards' + boardIdx;
    block.appendChild(cardsDiv);
    el('boardsRow').appendChild(block);
  }

  function appendBoardCard(boardIdx, card) {
    const cardsDiv = el('boardCards' + boardIdx);
    const node = cardEl(card);
    node.classList.add('card-reveal');
    cardsDiv.appendChild(node);
  }

  // Stage 0: player's box with just their hole cards (1/2/4 slots), plus empty
  // pending placeholders for each board's eventual hand-type + points.
  function appendPlayerSkeleton(r, p) {
    const box = document.createElement('div');
    box.className = 'player-result card-reveal';
    box.id = 'playerResult-' + p.id;

    const head = document.createElement('div');
    head.className = 'player-result-head';
    head.id = 'playerHead-' + p.id;
    const pname = document.createElement('span');
    pname.className = 'pname';
    pname.textContent = p.name + (p.id === state.playerId ? ' (you)' : '');
    const pscore = document.createElement('span');
    pscore.id = 'pscore-' + p.id;
    pscore.className = 'pscore';
    pscore.textContent = '0 this hand';
    head.appendChild(pname);
    head.appendChild(pscore);
    box.appendChild(head);

    const preview = document.createElement('div');
    preview.className = 'hole-cards-preview';
    ['one', 'two', 'four'].forEach((cat) => {
      const group = document.createElement('span');
      group.className = 'hc-group';
      const lbl = document.createElement('span');
      lbl.className = 'hc-label';
      lbl.textContent = SLOT_TITLES[cat] + ':';
      group.appendChild(lbl);
      group.appendChild(cardRow(p.assignment[cat], { size: 'small' }));
      preview.appendChild(group);
    });
    box.appendChild(preview);

    ['one', 'two', 'four'].forEach((cat) => {
      const row = document.createElement('div');
      row.className = 'cat-row';

      const labelDiv = document.createElement('div');
      labelDiv.className = 'cat-label';
      labelDiv.textContent = SLOT_TITLES[cat];
      row.appendChild(labelDiv);

      [0, 1].forEach((boardIndex) => {
        const cell = document.createElement('div');
        cell.className = 'board-eval';
        cell.id = 'boardEval-' + p.id + '-' + cat + '-' + boardIndex;
        const catName = document.createElement('span');
        catName.className = 'cat-name pending';
        catName.textContent = (boardIndex === 0 ? 'Board A: ' : 'Board B: ') + '…';
        cell.appendChild(catName);
        const ptsBadge = document.createElement('span');
        ptsBadge.className = 'cell-points hidden';
        ptsBadge.id = 'cellPts-' + p.id + '-' + cat + '-' + boardIndex;
        cell.appendChild(ptsBadge);
        row.appendChild(cell);
      });

      box.appendChild(row);
    });

    // Your own hand gets the main column; everyone else goes in the side column. Same
    // markup either way — only which container it lands in changes.
    if (p.id === state.playerId) {
      box.classList.add('is-you');
      el('resultsMine').appendChild(box);
    } else {
      el('resultsOthers').appendChild(box);
    }
  }

  function clearResultsPlayers() {
    el('resultsMine').innerHTML = '';
    el('resultsOthers').innerHTML = '';
    // With no "you" at the table (a stale id would do it) the focus layout has nothing to
    // focus, so fall back to a single plain column.
    const hasYou = !!(state.lastResults && state.lastResults.players.some((p) => p.id === state.playerId));
    el('resultsPlayers').classList.toggle('focus-layout', hasYou);
  }

  // Stage 2: fill in what a player made in one category on one board, once that
  // board's cards are known — replaces the "…" placeholder with the real category
  // name and the highlighted cards that made it.
  function revealPlayerBoardHand(r, p, cat, boardIndex) {
    const evalInfo = r.evals[p.id][cat][boardIndex];
    const cell = el('boardEval-' + p.id + '-' + cat + '-' + boardIndex);
    if (!cell) return;
    const catName = cell.querySelector('.cat-name');
    catName.classList.remove('pending');
    catName.textContent = (boardIndex === 0 ? 'Board A: ' : 'Board B: ') + evalInfo.category;
    const usedSet = new Set(evalInfo.cards);
    const handCardsRow = cardRow(p.assignment[cat], { size: 'small' });
    [...handCardsRow.children].forEach((child, idx) => {
      if (usedSet.has(p.assignment[cat][idx])) child.classList.add('used-in-best');
    });
    cell.insertBefore(handCardsRow, cell.querySelector('.cell-points'));
    cell.classList.add('card-reveal');
  }

  function updatePlayerScore(id, pts) {
    const span = el('pscore-' + id);
    if (!span) return;
    span.className = 'pscore ' + (pts > 0 ? 'pos' : pts < 0 ? 'neg' : '');
    span.textContent = fmtSigned(pts) + ' this hand';
  }

  // Stage 3: post the point swing directly on the (player, category, board) cell it
  // came from, accumulating if that player has multiple opponents at the table.
  function bumpCellPoints(cellPoints, playerId, cat, boardIndex, delta) {
    cellPoints[playerId] = cellPoints[playerId] || {};
    cellPoints[playerId][cat] = cellPoints[playerId][cat] || {};
    const current = (cellPoints[playerId][cat][boardIndex] || 0) + delta;
    cellPoints[playerId][cat][boardIndex] = current;

    const badge = el('cellPts-' + playerId + '-' + cat + '-' + boardIndex);
    if (badge) {
      badge.classList.remove('hidden', 'flash');
      badge.textContent = fmtSigned(current);
      badge.className = 'cell-points ' + (current > 0 ? 'pos' : current < 0 ? 'neg' : 'even');
      void badge.offsetWidth; // restart the flash animation even if it fires again
      badge.classList.add('flash');
    }

    const cell = el('boardEval-' + playerId + '-' + cat + '-' + boardIndex);
    if (cell) {
      cell.classList.remove('cell-pos', 'cell-neg', 'cell-even');
      cell.classList.add(current > 0 ? 'cell-pos' : current < 0 ? 'cell-neg' : 'cell-even');
    }
  }

  function appendComparisonLine(c, nameById) {
    const log = el('comparisonLog');
    const boardLabel = c.boardIndex === 0 ? 'Board A' : 'Board B';
    const catLabel = SLOT_TITLES[c.category];
    const line = document.createElement('div');
    line.className = 'log-reveal';
    if (!c.winner) {
      line.classList.add('push');
      line.textContent = `${nameById[c.playerA]} vs ${nameById[c.playerB]} — ${catLabel} on ${boardLabel}: push (no points)`;
    } else {
      const loserName = c.winner === c.playerA ? nameById[c.playerB] : nameById[c.playerA];
      line.textContent = `${nameById[c.winner]} beat ${loserName} — ${catLabel} on ${boardLabel}: +${c.points}`;
    }
    log.appendChild(line);
    log.scrollTop = log.scrollHeight;
  }

  function showHomerunBanner(r, nameById, opts = {}) {
    const banner = el('homerunBanner');
    banner.textContent = '';
    r.homeruns.forEach((h, i) => {
      if (i > 0) banner.appendChild(document.createElement('br'));
      const loserId = h.winner === h.playerA ? h.playerB : h.playerA;
      const text = `⚾ ${nameById[h.winner]} hit a HOMERUN — swept all 6 comparisons (both boards) vs ${nameById[loserId]} (double points!)`;
      banner.appendChild(document.createTextNode(text));
    });
    banner.classList.remove('hidden');
    banner.classList.add('reveal');

    r.homeruns.forEach((h) => {
      const head = el('playerHead-' + h.winner);
      if (!head || head.querySelector('.homerun-tag')) return;
      const hrCount = r.homeruns.filter((hh) => hh.winner === h.winner).length;
      const tag = document.createElement('span');
      tag.className = 'homerun-tag';
      tag.textContent = `⚾ HOMERUN${hrCount > 1 ? ' x' + hrCount : ''}`;
      head.querySelector('.pname').after(tag);
    });

    if (!opts.silent && r.homeruns.some((h) => h.winner === state.playerId)) { const S = Snd(); if (S) S.homerun(); }
  }

  function finishReveal(r, opts = {}) {
    revealInProgress = false;
    hide('revealStatus');
    hide('btnSkipReveal');

    // Force every displayed score and per-cell point badge to the authoritative final
    // values — guards against any drift in the live running tally and guarantees the
    // numbers match the server exactly.
    r.players.forEach((p) => updatePlayerScore(p.id, r.pointsThisHand[p.id]));

    const table = el('scoreboard');
    const dealtIn = new Set(r.players.map((p) => p.id));
    const sorted = [...r.players, ...(r.satOut || [])].sort((a, b) => r.cumulative[b.id] - r.cumulative[a.id]);
    table.innerHTML = '<tr><th>Player</th><th>This Hand</th><th>Total</th></tr>' + sorted.map((p) => `
      <tr>
        <td>${escapeHtml(p.name)}${p.id === state.playerId ? ' (you)' : ''}</td>
        <td>${dealtIn.has(p.id) ? fmtSigned(r.pointsThisHand[p.id]) : '<span class="sat-out">sat out</span>'}</td>
        <td><strong>${fmtSigned(r.cumulative[p.id])}</strong></td>
      </tr>
    `).join('');
    table.classList.add('card-reveal');

    // A homerun already got its own bigger fanfare (via showHomerunBanner, timed to the
    // banner appearing) — don't also play the plain win chime on top of that for the same
    // hand. Otherwise, a positive net score this hand gets the regular "you won" cue.
    // Sized by how big the hand was, so +1 and +22 are not the same noise, and a loss
    // gets a short fall rather than silence — it should register, not scold.
    const wonHomerun = !!(r.homeruns && r.homeruns.some((h) => h.winner === state.playerId));
    const mine = r.pointsThisHand[state.playerId] || 0;
    const biggest = Math.max(1, ...r.players.map((p) => Math.abs(r.pointsThisHand[p.id] || 0)));
    const S = Snd();
    if (S && !wonHomerun && !opts.silent) {
      if (mine > 0) S.win(Math.abs(mine) / biggest);
      else if (mine < 0) S.lose(Math.abs(mine) / biggest);
    }

    renderNextHandButton();
    autoTick();
  }

  function fastForwardResults(r, opts = {}) {
    // Skipping mid-duel shouldn't leave half-played duels on screen: finish them all
    // instantly (silently — no sounds or animations for a skip), then show the detail.
    // Slow mode shows one duel at a time on the felt and clears it at the end anyway, so
    // skipping just means going straight to that end state.
    el('duelStage').innerHTML = '';
    el('duelStage').classList.add('hidden');

    renderFullDetail(r);
    const hasHomerun = !!(r.homeruns && r.homeruns.length > 0);
    if (hasHomerun) showHomerunBanner(r, nameMapFor(r), opts); else hide('homerunBanner');
    finishReveal(r, opts);
  }

  function fmtSigned(n) { return (n > 0 ? '+' : '') + n; }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  }

  el('btnSkipReveal').addEventListener('click', () => {
    if (!state.lastResults) return;
    clearRevealTimers();
    fastForwardResults(state.lastResults);
  });

  el('btnNextHand').addEventListener('click', async () => {
    const res = await api('/api/next_hand', { code: state.code, playerId: state.playerId, token: state.token });
    if (res && !res.ok) alert(res.error);
  });

  // ---------- practice mode ----------
  // Entirely client-side after the initial pool fetch: no server round-trip per redo.
  // The "opponent" for each trial is a (hand, split) pair pulled from opponent-pool.json —
  // hands whose blind split was solved offline via the iterative best-response bootstrap
  // documented in experiments/solve/. Re-arranging your own hand re-scores instantly
  // against the SAME set of trials, so EV differences between your attempts are directly
  // comparable (no fresh variance each redo).
  let opponentPool = null; // cached after first fetch
  let practice = null; // { hand, trials, assignment, selectedCard, saved: [] }

  async function loadOpponentPool() {
    if (opponentPool) return opponentPool;
    const res = await fetch('/opponent-pool.json');
    opponentPool = await res.json();
    return opponentPool;
  }

  function shuffleArray(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function buildPracticeTrials(playerHand, pool, trialCount) {
    const playerSet = new Set(playerHand);
    const qualifying = pool.filter((entry) => {
      const oppHand = [...entry.one, ...entry.two, ...entry.four];
      return oppHand.every((c) => !playerSet.has(c));
    });

    let chosen;
    if (qualifying.length >= trialCount) {
      chosen = shuffleArray(qualifying).slice(0, trialCount);
    } else if (qualifying.length) {
      // More boards than opponents: cycle through the whole qualifying set (reshuffled each
      // pass) so every opponent is used an equal number of times, instead of drawing at
      // random and leaving some opponents over-sampled and others untouched. Measured at
      // 14,000 boards this makes the EV estimate ~44% tighter for the same board count,
      // which is most of the reason a ±0.05 standard error is affordable at all.
      chosen = [];
      while (chosen.length < trialCount) {
        const pass = shuffleArray(qualifying);
        for (let i = 0; i < pass.length && chosen.length < trialCount; i++) chosen.push(pass[i]);
      }
    } else {
      // No qualifying opponents at all (only possible with a broken pool) — fall back to
      // random draws so practice still works rather than dealing nothing.
      chosen = [];
      for (let i = 0; i < trialCount; i++) {
        chosen.push(qualifying[Math.floor(Math.random() * qualifying.length)] || pool[i % pool.length]);
      }
    }

    return chosen.map((entry) => {
      const oppHand = [...entry.one, ...entry.two, ...entry.four];
      const oppSet = new Set([...playerHand, ...oppHand]);
      const remaining = shuffleArray(window.Poker.freshDeck().filter((c) => !oppSet.has(c)));
      const boardA = remaining.slice(0, 5);
      const boardB = remaining.slice(5, 10);
      return { oppSplit: entry, boardA, boardB };
    });
  }

  async function startPractice() {
    showScreen('practice');
    el('practiceEvPanel').classList.add('hidden');
    el('practiceSlots').querySelectorAll('.slot-cards').forEach((n) => (n.innerHTML = ''));
    el('pTray').innerHTML = '<div class="hint">Loading opponent pool…</div>';

    const pool = await loadOpponentPool();
    renderHandFilterCount();
    const usable = filteredPool(pool);
    const seed = usable[Math.floor(Math.random() * usable.length)];
    const hand = [...seed.one, ...seed.two, ...seed.four];

    practice = {
      hand,
      solvedEv: typeof seed.ev === 'number' ? seed.ev : null,
      tables: newTables(hand, precision().cap, { one: seed.one, two: seed.two, four: seed.four }),
      assignment: { one: [], two: [], four: [] },
      selectedCard: null,
      saved: [],
      ideal: null,
      growing: true
    };
    el('practiceIdealPanel').classList.add('hidden');
    const idealBtn = el('btnPracticeIdeal');
    idealBtn.disabled = false;
    idealBtn.textContent = 'Show Ideal Split';
    renderPracticeArranger();
    renderPracticeSaved();
    renderPracticeSolvedEv();

    // Seed enough boards for an immediate reading, then keep adding in the background
    // until the target precision is reached. The panel updates after every chunk, so the
    // number is live from the first moment and simply tightens.
    const me = practice;
    const batch = buildPracticeTrials(hand, pool, PRECISION_SEED_BOARDS);
    for (let i = 0; i < batch.length; i++) addTrialToTables(me.tables, batch[i]);
    if (practice === me) renderPracticeArranger();

    growTablesAsync(me.tables, pool,
      () => (practice === me && practiceArrangementComplete() ? practice.assignment : null),
      () => { if (practice === me) refreshPracticeEv(); })
      .then(() => { if (practice === me) { me.growing = false; refreshPracticeEv(); } });
  }

  function practiceArrangementComplete() {
    return !!practice && practice.assignment.one.length === 1
      && practice.assignment.two.length === 2 && practice.assignment.four.length === 4;
  }

  // Re-score the current arrangement from the tables. This is the operation that used to
  // cost seconds and now costs a fraction of a millisecond, which is what lets it run on
  // every edit and after every chunk of new boards.
  function refreshPracticeEv() {
    if (!practice || !practiceArrangementComplete() || !practice.tables.n) {
      el('practiceEvPanel').classList.add('hidden');
      return;
    }
    const result = evalFromTables(practice.tables, practice.assignment, { keepPerTrial: true });
    practice.lastEv = result;
    renderPracticeEV(result);
    // The ideal split was computed against fewer boards than we now have, so drop it
    // rather than leave a stale answer on screen next to a fresher EV.
    if (practice.ideal && practice.ideal.n !== practice.tables.n) {
      practice.ideal = null;
      el('practiceIdealPanel').classList.add('hidden');
    }
  }

  function practiceTrayCards() {
    const used = new Set([...practice.assignment.one, ...practice.assignment.two, ...practice.assignment.four]);
    return sortCards(practice.hand.filter((c) => !used.has(c)), cardSortMode);
  }

  function renderPracticeArranger() {
    hide('practiceError');
    ['one', 'two', 'four'].forEach((slot) => {
      const container = el('pSlot' + capitalize(slot));
      container.innerHTML = '';
      practice.assignment[slot].forEach((c) => {
        const cardNode = cardEl(c);
        cardNode.addEventListener('click', () => {
          practice.assignment[slot] = practice.assignment[slot].filter((x) => x !== c);
          practice.selectedCard = null;
          practice.targetSlot = slot;
          renderPracticeArranger();
        });
        container.appendChild(cardNode);
      });
      fillSlotGhosts(container, practice.assignment[slot].length, CAPACITY[slot]);
    });
    markDropTargets('practiceSlots', practice.assignment, !!practice.selectedCard);
    markNextSlot('practiceSlots', practice.assignment, practice.targetSlot, true);
    setTrayHint('practiceTrayHint', !practice.assignment.one.length
      && !practice.assignment.two.length && !practice.assignment.four.length);

    const tray = el('pTray');
    tray.innerHTML = '';
    practiceTrayCards().forEach((c) => {
      const cardNode = cardEl(c);
      if (practice.selectedCard === c) cardNode.classList.add('selected');
      cardNode.addEventListener('click', (ev) => {
        if (placesAtOnce(ev)) {
          placeInFirstOpenSlot(practice.assignment, c, touchInput && practice.targetSlot);
          practice.selectedCard = null;
          renderPracticeArranger();
          return;
        }
        practice.selectedCard = practice.selectedCard === c ? null : c;
        renderPracticeArranger();
      });
      tray.appendChild(cardNode);
    });

    document.querySelectorAll('#practiceSlots .slot').forEach((slotDiv) => {
      slotDiv.onclick = () => {
        const slot = slotDiv.dataset.slot;
        if (!practice.selectedCard) {
          if (touchInput) { practice.targetSlot = slot; renderPracticeArranger(); }
          return;
        }
        if (practice.assignment[slot].length >= CAPACITY[slot]) return;
        practice.assignment[slot].push(practice.selectedCard);
        practice.selectedCard = null;
        renderPracticeArranger();
      };
    });

    const complete = practiceTrayCards().length === 0
      && practice.assignment.one.length === 1
      && practice.assignment.two.length === 2
      && practice.assignment.four.length === 4;
    el('btnPracticeSave').disabled = !complete;

    if (complete) {
      runPracticeEval();
    } else {
      el('practiceEvPanel').classList.add('hidden');
    }
  }

  el('btnPracticeClear').addEventListener('click', () => {
    if (!practice) return;
    practice.assignment = { one: [], two: [], four: [] };
    practice.selectedCard = null;
    practice.targetSlot = null;
    renderPracticeArranger();
  });

  function evalHandOnBoard(cards, board, cat) {
    return cat === 'four' ? window.Poker.bestPLO(cards, board) : window.Poker.bestGeneric(cards, board);
  }

  // Same point schedule as lib/game.js: the bigger the hand, the more it's worth per board.
  const PRACTICE_POINTS = { one: 1, two: 2, four: 3 };

  // Matches lib/game.js's rule exactly: sweeping all 6 comparisons against this one
  // opponent (both boards, all 3 hand sizes, no ties anywhere) doubles the match total
  // for that trial, 12 -> 24 (or -24 if you're the one swept). The opponent's split in
  // opponent-pool.json is itself solved for this same homerun rule (see
  // experiments/solve/solve_round_hr.js and solve_fixed_hr.js) — not a standard-rules
  // opponent that just happens to get scored with the bonus on top.
  const PRACTICE_MATCH_TOTAL = (PRACTICE_POINTS.one + PRACTICE_POINTS.two + PRACTICE_POINTS.four) * 2;

  // Score `assignment` against one trial's fixed opponent + boards. Returns the point
  // swing for each of the 6 (category, board) cells, the total, and whether this trial
  // was a homerun (for either side) once homerunMode's bonus is folded in.
  function scoreTrial(assignment, trial, homerunMode) {
    const cells = { one: [0, 0], two: [0, 0], four: [0, 0] };
    let total = 0;
    let allWon = true;
    let allLost = true;
    ['one', 'two', 'four'].forEach((cat) => {
      [trial.boardA, trial.boardB].forEach((board, bi) => {
        const mine = evalHandOnBoard(assignment[cat], board, cat);
        const theirs = evalHandOnBoard(trial.oppSplit[cat], board, cat);
        const cmp = window.Poker.compareScores(mine.score, theirs.score);
        const pts = PRACTICE_POINTS[cat];
        const delta = cmp > 0 ? pts : cmp < 0 ? -pts : 0;
        cells[cat][bi] = delta;
        total += delta;
        if (delta <= 0) allWon = false;
        if (delta >= 0) allLost = false;
      });
    });
    let homerun = null;
    if (homerunMode) {
      if (allWon) { total += PRACTICE_MATCH_TOTAL; homerun = 'win'; }
      else if (allLost) { total -= PRACTICE_MATCH_TOTAL; homerun = 'loss'; }
    }
    return { total, cells, homerun };
  }

  // ---------- per-trial delta tables ----------
  // The expensive part of an EV estimate is evaluating poker hands, and re-scoring the same
  // hand after every edit re-does all of it. But for a FIXED set of seven cards and a fixed
  // board, there are only 7 possible 1-card hands, 21 possible 2-card hands and 35 possible
  // 4-card hands — and what we ultimately need isn't the hand strength, it's the point
  // delta against that trial's opponent, which is one of {-pts, 0, +pts}.
  //
  // So we evaluate each trial once, up front, and store those deltas: 7 + 21 + 35 numbers
  // per board. After that, scoring ANY arrangement is three array lookups per board plus a
  // homerun check — no hand evaluation at all. Re-scoring stops costing anything that
  // scales with the board count, which is what makes a ±0.05 standard error affordable as
  // a default instead of a luxury.
  //
  // Memory is a byte per entry: 126 bytes per trial, so even 60,000 boards is ~7MB.
  const TABLE_PAIRS = [];
  const TABLE_PAIR_AT = [];
  for (let a = 0; a < 7; a++) for (let b = a + 1; b < 7; b++) { TABLE_PAIR_AT[a * 7 + b] = TABLE_PAIR_AT[b * 7 + a] = TABLE_PAIRS.length; TABLE_PAIRS.push([a, b]); }
  const TABLE_QUADS = [];
  for (let a = 0; a < 7; a++) for (let b = a + 1; b < 7; b++) for (let c = b + 1; c < 7; c++) for (let d = c + 1; d < 7; d++) TABLE_QUADS.push([a, b, c, d]);
  const TABLE_QUAD_AT = new Map(TABLE_QUADS.map((q, i) => [q.join(','), i]));
  const TABLE_QUAD_PAIRS = TABLE_QUADS.map((q) => {
    const out = [];
    for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) out.push(TABLE_PAIR_AT[q[a] * 7 + q[b]]);
    return out;
  });
  const BOARD_SUBSETS_4 = [];
  for (let drop = 0; drop < 5; drop++) BOARD_SUBSETS_4.push([0, 1, 2, 3, 4].filter((x) => x !== drop));
  const BOARD_SUBSETS_3 = [];
  for (let x = 0; x < 5; x++) for (let y = x + 1; y < 5; y++) for (let z = y + 1; z < 5; z++) BOARD_SUBSETS_3.push([x, y, z]);

  function newTables(hand, capacity, fallbackRef) {
    return {
      hand,
      pos: new Map(hand.map((c, i) => [c, i])),
      handI: window.Poker.cardsToInts(hand),
      n: 0,
      capacity,
      fallbackRef: fallbackRef || null,
      d1: new Int8Array(capacity * 2 * 7),
      d2: new Int8Array(capacity * 2 * TABLE_PAIRS.length),
      d4: new Int8Array(capacity * 2 * TABLE_QUADS.length)
    };
  }

  // Scratch buffers, reused across every trial so the hot loop allocates nothing.
  const SINGLE_ = new Int32Array(7);
  const PAIR_ = new Int32Array(TABLE_PAIRS.length);
  const BOARD_ = new Int32Array(5);
  const OPP_INTS_ = new Int32Array(4);

  // Evaluate one trial into the tables. This is the only place hand evaluation happens for
  // practice scoring, and it runs ~500 times per board, so everything here is integers:
  // cards are ints, hand strengths come back from eval5i as one comparable int, and
  // "which is better" is Math.max rather than a lexicographic array walk.
  function addTrialToTables(tables, trial) {
    const Poker = window.Poker;
    const ev5 = Poker.eval5i;
    const handI = tables.handI;
    const t = tables.n;

    for (let b = 0; b < 2; b++) {
      const boardCards = b === 0 ? trial.boardA : trial.boardB;
      for (let i = 0; i < 5; i++) BOARD_[i] = Poker.cardToInt(boardCards[i]);
      const b0 = BOARD_[0], b1 = BOARD_[1], b2 = BOARD_[2], b3 = BOARD_[3], b4 = BOARD_[4];

      // Playing the board: the floor for any hand that may use fewer than all its cards.
      const boardOnly = ev5(b0, b1, b2, b3, b4);

      // One of your cards + 4 of the board, best of the 5 ways.
      for (let c = 0; c < 7; c++) {
        const h = handI[c];
        let v = ev5(h, b1, b2, b3, b4);
        let x = ev5(h, b0, b2, b3, b4); if (x > v) v = x;
        x = ev5(h, b0, b1, b3, b4); if (x > v) v = x;
        x = ev5(h, b0, b1, b2, b4); if (x > v) v = x;
        x = ev5(h, b0, b1, b2, b3); if (x > v) v = x;
        SINGLE_[c] = v;
      }

      // Two of your cards + 3 of the board, best of the 10 ways. Every PLO hand in this
      // game is exactly 2 hole + 3 board, so this table IS the PLO answer for each pair.
      for (let k = 0; k < TABLE_PAIRS.length; k++) {
        const hi = handI[TABLE_PAIRS[k][0]];
        const hj = handI[TABLE_PAIRS[k][1]];
        let v = -1;
        for (let q = 0; q < BOARD_SUBSETS_3.length; q++) {
          const sub = BOARD_SUBSETS_3[q];
          const x = ev5(hi, hj, BOARD_[sub[0]], BOARD_[sub[1]], BOARD_[sub[2]]);
          if (x > v) v = x;
        }
        PAIR_[k] = v;
      }

      const oppOne = bestIntFor(trial.oppSplit.one, 'one', boardOnly);
      const oppTwo = bestIntFor(trial.oppSplit.two, 'two', boardOnly);
      const oppFour = bestIntFor(trial.oppSplit.four, 'four', boardOnly);

      const base1 = (t * 2 + b) * 7;
      for (let c = 0; c < 7; c++) {
        const mine = SINGLE_[c] > boardOnly ? SINGLE_[c] : boardOnly;
        tables.d1[base1 + c] = mine > oppOne ? PRACTICE_POINTS.one : mine < oppOne ? -PRACTICE_POINTS.one : 0;
      }
      const base2 = (t * 2 + b) * TABLE_PAIRS.length;
      for (let k = 0; k < TABLE_PAIRS.length; k++) {
        // A 2-card hand is hold'em style: it may use both, one, or neither of its cards.
        let mine = PAIR_[k] > boardOnly ? PAIR_[k] : boardOnly;
        const si = SINGLE_[TABLE_PAIRS[k][0]]; if (si > mine) mine = si;
        const sj = SINGLE_[TABLE_PAIRS[k][1]]; if (sj > mine) mine = sj;
        tables.d2[base2 + k] = mine > oppTwo ? PRACTICE_POINTS.two : mine < oppTwo ? -PRACTICE_POINTS.two : 0;
      }
      const base4 = (t * 2 + b) * TABLE_QUADS.length;
      for (let q = 0; q < TABLE_QUADS.length; q++) {
        // A 4-card PLO group's best hand is the best of its 6 two-card pairs.
        const qp = TABLE_QUAD_PAIRS[q];
        let mine = PAIR_[qp[0]];
        for (let x = 1; x < qp.length; x++) if (PAIR_[qp[x]] > mine) mine = PAIR_[qp[x]];
        tables.d4[base4 + q] = mine > oppFour ? PRACTICE_POINTS.four : mine < oppFour ? -PRACTICE_POINTS.four : 0;
      }
    }
    tables.n++;
  }

  // The opponent's three hands, on the board currently in BOARD_, as integer strengths.
  // Same hand rules as the player's: 1-card and 2-card may use fewer than all their cards
  // (so `boardOnly` is their floor); the 4-card group must use exactly two.
  function bestIntFor(cards, cat, boardOnly) {
    const ev5 = window.Poker.eval5i;
    const ints = OPP_INTS_;
    for (let i = 0; i < cards.length; i++) ints[i] = window.Poker.cardToInt(cards[i]);
    let v = cat === 'four' ? -1 : boardOnly;

    if (cat !== 'four') {
      // each single card + 4 of the board
      for (let i = 0; i < cards.length; i++) {
        const h = ints[i];
        for (let k = 0; k < BOARD_SUBSETS_4.length; k++) {
          const sub = BOARD_SUBSETS_4[k];
          const x = ev5(h, BOARD_[sub[0]], BOARD_[sub[1]], BOARD_[sub[2]], BOARD_[sub[3]]);
          if (x > v) v = x;
        }
      }
    }
    // every pair of their cards + 3 of the board
    for (let i = 0; i < cards.length; i++) {
      for (let j = i + 1; j < cards.length; j++) {
        for (let q = 0; q < BOARD_SUBSETS_3.length; q++) {
          const sub = BOARD_SUBSETS_3[q];
          const x = ev5(ints[i], ints[j], BOARD_[sub[0]], BOARD_[sub[1]], BOARD_[sub[2]]);
          if (x > v) v = x;
        }
      }
    }
    return v;
  }
  // Turn an arrangement into the three table indices it corresponds to.
  function assignmentIndices(tables, assignment) {
    const pos = tables.pos;
    const i = pos.get(assignment.one[0]);
    const tw = assignment.two.map((c) => pos.get(c)).sort((a, b) => a - b);
    const fr = assignment.four.map((c) => pos.get(c)).sort((a, b) => a - b);
    return { one: i, pair: TABLE_PAIR_AT[tw[0] * 7 + tw[1]], quad: TABLE_QUAD_AT.get(fr.join(',')) };
  }

  // Score an arrangement from the tables alone. Same return shape as
  // evalAssignmentAcrossTrials, which this replaces everywhere the tables exist.
  function evalFromTables(tables, assignment, opts) {
    const idx = assignmentIndices(tables, assignment);
    const n = tables.n;
    const perTrial = opts && opts.keepPerTrial ? new Float64Array(n) : null;
    const nPairs = TABLE_PAIRS.length;
    const nQuads = TABLE_QUADS.length;
    let sumTotal = 0;
    let sumTotalSq = 0;
    const sumCells = { one: [0, 0], two: [0, 0], four: [0, 0] };
    let homerunWins = 0;
    let homerunLosses = 0;

    for (let t = 0; t < n; t++) {
      const a1 = tables.d1[(t * 2) * 7 + idx.one];
      const b1 = tables.d1[(t * 2 + 1) * 7 + idx.one];
      const a2 = tables.d2[(t * 2) * nPairs + idx.pair];
      const b2 = tables.d2[(t * 2 + 1) * nPairs + idx.pair];
      const a4 = tables.d4[(t * 2) * nQuads + idx.quad];
      const b4 = tables.d4[(t * 2 + 1) * nQuads + idx.quad];
      let total = a1 + b1 + a2 + b2 + a4 + b4;
      if (a1 > 0 && b1 > 0 && a2 > 0 && b2 > 0 && a4 > 0 && b4 > 0) { total += PRACTICE_MATCH_TOTAL; homerunWins++; }
      else if (a1 < 0 && b1 < 0 && a2 < 0 && b2 < 0 && a4 < 0 && b4 < 0) { total -= PRACTICE_MATCH_TOTAL; homerunLosses++; }
      sumCells.one[0] += a1; sumCells.one[1] += b1;
      sumCells.two[0] += a2; sumCells.two[1] += b2;
      sumCells.four[0] += a4; sumCells.four[1] += b4;
      sumTotal += total;
      sumTotalSq += total * total;
      if (perTrial) perTrial[t] = total;
    }

    const avgCells = {};
    ['one', 'two', 'four'].forEach((cat) => { avgCells[cat] = [sumCells[cat][0] / n, sumCells[cat][1] / n]; });
    const avgTotal = sumTotal / n;
    const varianceTotal = n > 1 ? Math.max(0, (sumTotalSq - n * avgTotal * avgTotal) / (n - 1)) : 0;
    const sdTotal = Math.sqrt(varianceTotal);
    return { avgTotal, avgCells, homerunWins, homerunLosses, n, varianceTotal, sdTotal,
      seTotal: n > 0 ? sdTotal / Math.sqrt(n) : 0, perTrial };
  }

  // Rank every one of the 105 partitions straight from the tables — this is what makes the
  // ideal-split search essentially free once the tables are built.
  function rankPartitionsFromTables(tables) {
    const hand = tables.hand;
    const out = [];
    for (let one = 0; one < 7; one++) {
      const rest = [0, 1, 2, 3, 4, 5, 6].filter((x) => x !== one);
      for (let a = 0; a < rest.length; a++) {
        for (let b = a + 1; b < rest.length; b++) {
          const quad = rest.filter((x) => x !== rest[a] && x !== rest[b]);
          const assignment = {
            one: [hand[one]],
            two: [hand[rest[a]], hand[rest[b]]],
            four: quad.map((x) => hand[x])
          };
          const r = evalFromTables(tables, assignment);
          out.push({ assignment, key: fmtAssignmentKey(assignment), ev: r.avgTotal });
        }
      }
    }
    out.sort((x, y) => y.ev - x.ev);
    return out;
  }

  // ---------- precision presets ----------
  // The user picks a target precision, not a board count. Boards are added until the EV
  // estimate for the hand actually reaches that standard error, so "±0.05" is a guarantee
  // per hand rather than an average that swingier hands quietly miss. The cap stops a
  // pathological hand from running forever.
  const PRECISION_PRESETS = {
    standard: { key: 'standard', label: 'Standard', target: 0.05, cap: 30000 },
    deep: { key: 'deep', label: 'Deep', target: 0.03, cap: 80000 },
    max: { key: 'max', label: 'Max', target: 0.02, cap: 150000 }
  };
  const PRECISION_SEED_BOARDS = 400; // first chunk: something on screen almost immediately
  const PRECISION_CHUNK = 300;
  const GROW_SLICE_MS = 12;  // work per slice
  const GROW_YIELD_MS = 4;   // breathing room for input and repaint between slices
  let precisionPreset = 'standard';
  function precision() { return PRECISION_PRESETS[precisionPreset]; }

  // Grows a hand's tables until `reference` (the split whose precision we care about) is
  // measured to the target standard error, yielding between chunks so the tab stays live.
  // onProgress fires after every chunk so the panel can show a number that tightens.
  function growTablesAsync(tables, pool, reference, onProgress) {
    const target = precision().target;
    const cap = precision().cap;
    // The outcome SD barely depends on which split you pick, so the solved pool's own split
    // for this hand is a perfectly good yardstick for "how many boards is enough" — and it
    // exists from the first board, before the player has arranged anything. Without it the
    // loop has nothing to measure and runs all the way to the cap every time.
    const fallbackRef = tables.fallbackRef || null;
    return new Promise((resolve) => {
      function chunk() {
        const started = Date.now();
        do {
          const want = Math.min(PRECISION_CHUNK, cap - tables.n);
          if (want <= 0) break;
          const batch = buildPracticeTrials(tables.hand, pool, want);
          for (let i = 0; i < batch.length; i++) addTrialToTables(tables, batch[i]);
        } while (tables.n < cap && Date.now() - started < GROW_SLICE_MS);

        const ref = (reference && reference()) || fallbackRef;
        const se = ref ? evalFromTables(tables, ref).seTotal : Infinity;
        if (onProgress) onProgress(tables, se);
        if (tables.n >= cap || (ref && se <= target)) { resolve(tables); return; }
        // Yield long enough that clicks and repaints get a turn: the player is arranging
        // cards while this runs, and a solid-CPU loop makes the whole tab feel broken.
        setTimeout(chunk, GROW_YIELD_MS);
      }
      chunk();
    });
  }

  // Runs the current arrangement through all trials — cheap, pure client-side
  // evaluate5() calls, no network — so this can fire on every completed arrangement.
  // Also tracks the sum of squares of the per-hand total so it can report the variance
  // and standard deviation of the outcome (how swingy this split's results are trial to
  // trial), plus the standard error of the EV estimate itself — i.e. roughly how far off
  // "avgTotal" might be from the true long-run EV, given only `n` trials.
  function evalAssignmentAcrossTrials(assignment, trials, homerunMode, opts) {
    let sumTotal = 0;
    let sumTotalSq = 0;
    // Optionally keep each trial's own result. Two splits scored on the SAME boards are a
    // paired sample, and the spread of their per-board differences is far smaller than
    // either split's own spread — so this is what makes "is A really better than B?"
    // answerable, rather than comparing two noisy averages.
    const perTrial = opts && opts.keepPerTrial ? new Float64Array(trials.length) : null;
    let ti = 0;
    const sumCells = { one: [0, 0], two: [0, 0], four: [0, 0] };
    let homerunWins = 0;
    let homerunLosses = 0;
    trials.forEach((trial) => {
      const r = scoreTrial(assignment, trial, homerunMode);
      if (perTrial) perTrial[ti] = r.total;
      ti++;
      sumTotal += r.total;
      sumTotalSq += r.total * r.total;
      ['one', 'two', 'four'].forEach((cat) => {
        sumCells[cat][0] += r.cells[cat][0];
        sumCells[cat][1] += r.cells[cat][1];
      });
      if (r.homerun === 'win') homerunWins++;
      else if (r.homerun === 'loss') homerunLosses++;
    });
    const n = trials.length;
    const avgCells = {};
    ['one', 'two', 'four'].forEach((cat) => {
      avgCells[cat] = [sumCells[cat][0] / n, sumCells[cat][1] / n];
    });
    const avgTotal = sumTotal / n;
    // Sample variance (n-1 denominator); guard the n===1 edge case.
    const varianceTotal = n > 1 ? Math.max(0, (sumTotalSq - n * avgTotal * avgTotal) / (n - 1)) : 0;
    const sdTotal = Math.sqrt(varianceTotal);
    const seTotal = n > 0 ? sdTotal / Math.sqrt(n) : 0;
    return { avgTotal, avgCells, homerunWins, homerunLosses, n, varianceTotal, sdTotal, seTotal, perTrial };
  }

  function fmtEv(n) { return (n > 0 ? '+' : '') + n.toFixed(2); }

  function runPracticeEval() { refreshPracticeEv(); }

  function renderPracticeSolvedEv() {
    const node = el('practiceSolvedEv');
    if (!node) return;
    if (!practice || practice.solvedEv === null) { node.classList.add('hidden'); return; }
    const ev = practice.solvedEv;
    node.innerHTML = `This hand's solved value: <strong class="${ev > 0 ? 'pos' : ev < 0 ? 'neg' : ''}">${fmtEv(ev)}</strong> pts/hand `
      + `<span class="hint-inline">— what the solver's own split for these cards is worth against the field</span>`;
    node.classList.remove('hidden');
  }

  function renderPracticeEV(result) {
    const { avgTotal, avgCells, homerunWins, homerunLosses, n, varianceTotal, sdTotal, seTotal } = result;
    el('practiceTrialCount').textContent = result.n.toLocaleString() + (practice.growing ? '+' : '');
    const totalSpan = el('practiceEvTotal');
    totalSpan.textContent = fmtEv(avgTotal);
    totalSpan.className = 'pscore ' + (avgTotal > 0 ? 'pos' : avgTotal < 0 ? 'neg' : '');

    // Just for fun / for the curious: how swingy is this split's outcome trial-to-trial
    // (variance / SD of the per-hand total), and how precise is the EV number above given
    // only `n` trials (standard error of the mean — roughly, the true EV is within about
    // +/-2*SE of avgTotal, 95% of the time).
    const varLine = el('practiceVarianceLine');
    if (varLine) {
      const target = precision().target;
      const hit = seTotal <= target;
      varLine.textContent =
        `\u{1F4CA} SD ±${sdTotal.toFixed(2)} pts/hand · this estimate is accurate to ±${seTotal.toFixed(3)} ` +
        `over ${n.toLocaleString()} boards` +
        (practice && practice.growing && !hit
          ? ` · still tightening toward ±${target.toFixed(2)}…`
          : hit ? ` · at the ${precision().label} target of ±${target.toFixed(2)}` : '');
    }

    const breakdown = el('practiceEvBreakdown');
    breakdown.innerHTML = '';
    ['one', 'two', 'four'].forEach((cat) => {
      const row = document.createElement('div');
      row.className = 'pcat-row';
      const label = document.createElement('div');
      label.className = 'pcat-label';
      label.textContent = SLOT_TITLES[cat];
      row.appendChild(label);
      [0, 1].forEach((bi) => {
        const v = avgCells[cat][bi];
        const cell = document.createElement('div');
        cell.innerHTML = `<span class="pcell-sub">${bi === 0 ? 'Board A' : 'Board B'}: </span><span class="pcell ${v > 0 ? 'pos' : v < 0 ? 'neg' : 'even'}">${fmtEv(v)}</span>`;
        row.appendChild(cell);
      });
      breakdown.appendChild(row);
    });

    const hrLine = el('practiceHomerunRate');
    if (n) {
      hrLine.innerHTML = `⚾ Homerun rate: you swept <span class="pcell pos">${homerunWins}/${n}</span> boards &middot; opponent swept <span class="pcell neg">${homerunLosses}/${n}</span> boards`;
      hrLine.classList.remove('hidden');
    } else {
      hrLine.classList.add('hidden');
    }

    el('practiceEvPanel').classList.remove('hidden');
  }

  // ---------- practice mode: "Show Ideal Split" ----------
  // Scores all 105 ways to split the 7 practice cards against the same trial set used
  // everywhere else in this session, and returns the best (plus 2 runner-ups). The work
  // happens in scorePartitionsAsync above.
  function allPartitions(cards) {
    const partitions = [];
    const oneCombos = window.Poker.combinations(cards, 1);
    for (const one of oneCombos) {
      const rest6 = cards.filter((c) => !one.includes(c));
      const twoCombos = window.Poker.combinations(rest6, 2);
      for (const two of twoCombos) {
        const four = rest6.filter((c) => !two.includes(c));
        partitions.push({ one, two, four });
      }
    }
    return partitions;
  }


  // Scores all 105 partitions and returns the best, plus the two runners-up.
  //
  // This used to be a successive-halving race — score everything for 200 boards, keep the
  // top 10, then the top 3 — because a flat search cost `boards x 105` hand evaluations and
  // took the better part of a minute at high board counts. That made it a heuristic: a
  // split that got unlucky early was eliminated for good. The table-based scorer removed
  // the reason for it, so this is now an exact exhaustive search over every partition and
  // every board, and the answer is the true best of the 105 on the boards you ran.

  function renderPracticeIdeal(ideal) {
    const cardsWrap = el('practiceIdealCards');
    cardsWrap.innerHTML = '';
    const catShortLabel = { one: '1-Card:', two: '2-Card:', four: '4-Card:' };
    ['one', 'two', 'four'].forEach((cat) => {
      const group = document.createElement('span');
      group.className = 'hc-group';
      const lbl = document.createElement('span');
      lbl.className = 'hc-label';
      lbl.textContent = catShortLabel[cat];
      group.appendChild(lbl);
      group.appendChild(cardRow(ideal.assignment[cat], { size: 'small' }));
      cardsWrap.appendChild(group);
    });

    const evSpan = el('practiceIdealEv');
    evSpan.textContent = fmtEv(ideal.avgTotal);
    evSpan.className = 'pscore ' + (ideal.avgTotal > 0 ? 'pos' : ideal.avgTotal < 0 ? 'neg' : '');

    // The search runs against however many boards the "Ideal split search boards" slider
    // asked for, clamped down to however many this hand actually has (from the main EV
    // slider at deal time). Make that explicit whenever the clamp actually kicked in —
    // otherwise "Average EV" here and the EV panel's own number are silently over
    // different-sized (if overlapping) trial sets.
    const noteEl = el('practiceIdealTrialNote');
    if (noteEl) {
      noteEl.textContent = `(all 105 splits, checked against the same ${ideal.n.toLocaleString()} boards)`;
    }

    renderPracticeRunnersUp(ideal.runnersUp || []);

    el('practiceIdealPanel').classList.remove('hidden');
  }

  // Renders the 2nd- and 3rd-place partitions inside a collapsed <details> — off by
  // default so it doesn't clutter the panel, but there for anyone curious how close the
  // field was (a clear standout winner vs. a virtual tie with a couple of alternatives).
  function renderPracticeRunnersUp(runnersUp) {
    const list = el('practiceRunnerUps');
    if (!list) return;
    list.innerHTML = '';
    const catShortLabel = { one: '1-Card:', two: '2-Card:', four: '4-Card:' };
    runnersUp.forEach((ru, i) => {
      const item = document.createElement('div');
      item.className = 'practice-runnerup-item';

      const rank = document.createElement('div');
      rank.className = 'practice-runnerup-rank';
      rank.textContent = `#${i + 2}`;
      item.appendChild(rank);

      const cardsWrap = document.createElement('div');
      cardsWrap.className = 'practice-ideal-cards';
      ['one', 'two', 'four'].forEach((cat) => {
        const group = document.createElement('span');
        group.className = 'hc-group';
        const lbl = document.createElement('span');
        lbl.className = 'hc-label';
        lbl.textContent = catShortLabel[cat];
        group.appendChild(lbl);
        group.appendChild(cardRow(ru.assignment[cat], { size: 'small' }));
        cardsWrap.appendChild(group);
      });
      item.appendChild(cardsWrap);

      const footer = document.createElement('div');
      footer.className = 'practice-ideal-footer';
      const evSpan = document.createElement('span');
      evSpan.innerHTML = `Average EV: <span class="pscore ${ru.avgTotal > 0 ? 'pos' : ru.avgTotal < 0 ? 'neg' : ''}">${fmtEv(ru.avgTotal)}</span> pts/hand`;
      footer.appendChild(evSpan);
      const loadBtn = document.createElement('button');
      loadBtn.className = 'secondary';
      loadBtn.textContent = 'Load This Split';
      loadBtn.addEventListener('click', () => {
        if (!practice) return;
        practice.assignment = deepCopy(ru.assignment);
        practice.selectedCard = null;
        renderPracticeArranger();
      });
      footer.appendChild(loadBtn);
      item.appendChild(footer);

      list.appendChild(item);
    });
  }

  el('btnPracticeIdeal').addEventListener('click', async () => {
    if (!practice) return;
    if (practice.ideal) { renderPracticeIdeal(practice.ideal); return; }

    const ranked = rankPartitionsFromTables(practice.tables);
    practice.ideal = {
      assignment: ranked[0].assignment,
      avgTotal: ranked[0].ev,
      n: practice.tables.n,
      runnersUp: ranked.slice(1, 3).map((e) => ({ assignment: e.assignment, avgTotal: e.ev }))
    };
    renderPracticeIdeal(practice.ideal);
  });

  el('btnPracticeLoadIdeal').addEventListener('click', () => {
    if (!practice || !practice.ideal) return;
    practice.assignment = deepCopy(practice.ideal.assignment);
    practice.selectedCard = null;
    renderPracticeArranger();
  });

  el('btnPracticeSave').addEventListener('click', () => {
    if (!practice || !practice.lastEv) return;
    const key = fmtAssignmentKey(practice.assignment);
    if (practice.saved.some((s) => s.key === key)) {
      el('practiceError').textContent = "You've already saved this exact split.";
      show('practiceError');
      return;
    }
    hide('practiceError');
    practice.saved.push({
      key,
      assignment: deepCopy(practice.assignment),
      avgTotal: practice.lastEv.avgTotal,
      avgCells: practice.lastEv.avgCells,
      perTrial: practice.lastEv.perTrial
    });
    renderPracticeSaved();
  });

  function fmtAssignmentKey(a) {
    return ['one', 'two', 'four'].map((c) => c + ':' + [...a[c]].sort().join(',')).join('|');
  }

  // Paired comparison of two splits scored on the same boards. Because the boards are
  // shared, most of the variance cancels: what matters is the spread of the per-board
  // DIFFERENCE, not each split's own spread. Returns the mean gap and its standard error,
  // plus whether the gap clears two standard errors (~95%) — i.e. whether the boards you
  // ran can actually tell these two splits apart.
  function pairedComparison(a, b) {
    if (!a || !b || !a.perTrial || !b.perTrial) return null;
    const n = Math.min(a.perTrial.length, b.perTrial.length);
    if (n < 2) return null;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += a.perTrial[i] - b.perTrial[i];
    const mean = sum / n;
    let sq = 0;
    for (let i = 0; i < n; i++) {
      const d = (a.perTrial[i] - b.perTrial[i]) - mean;
      sq += d * d;
    }
    const sd = Math.sqrt(sq / (n - 1));
    const se = sd / Math.sqrt(n);
    return { mean, se, n, separated: Math.abs(mean) > 2 * se };
  }

  function renderPracticeSaved() {
    const list = el('practiceSaved');
    list.innerHTML = '';
    if (!practice || practice.saved.length === 0) {
      show('practiceSavedEmpty');
      return;
    }
    hide('practiceSavedEmpty');

    const sorted = [...practice.saved].sort((a, b) => b.avgTotal - a.avgTotal);
    sorted.forEach((s, i) => {
      const item = document.createElement('div');
      item.className = 'practice-saved-item' + (i === 0 ? ' best' : '');

      const rank = document.createElement('div');
      rank.className = 'psi-rank';
      rank.textContent = '#' + (i + 1);
      item.appendChild(rank);

      const cardsWrap = document.createElement('div');
      cardsWrap.className = 'psi-cards';
      const catShortLabel = { one: '1:', two: '2:', four: '4:' };
      ['one', 'two', 'four'].forEach((cat) => {
        const group = document.createElement('span');
        group.className = 'psi-group';
        const lbl = document.createElement('span');
        lbl.className = 'hc-label';
        lbl.textContent = catShortLabel[cat];
        group.appendChild(lbl);
        group.appendChild(cardRow(s.assignment[cat], { size: 'small' }));
        cardsWrap.appendChild(group);
      });
      item.appendChild(cardsWrap);

      const ev = document.createElement('div');
      ev.className = 'psi-ev ' + (s.avgTotal > 0 ? 'pos' : s.avgTotal < 0 ? 'neg' : '');
      ev.textContent = fmtEv(s.avgTotal) + ' EV';
      item.appendChild(ev);

      // How this split compares with the current leader, on the boards you actually ran.
      if (i > 0) {
        const cmp = pairedComparison(sorted[0], s);
        if (cmp) {
          const gap = document.createElement('div');
          gap.className = 'psi-gap' + (cmp.separated ? '' : ' tossup');
          gap.textContent = cmp.separated
            ? `#1 by ${cmp.mean.toFixed(2)} ± ${cmp.se.toFixed(2)}`
            : `too close to call (${cmp.mean.toFixed(2)} ± ${cmp.se.toFixed(2)})`;
          gap.title = cmp.separated
            ? `Measured on the same ${cmp.n.toLocaleString()} boards. The gap is more than twice its standard error, so it is unlikely to be noise.`
            : `Measured on the same ${cmp.n.toLocaleString()} boards. The gap is smaller than twice its standard error — deal more boards per split to separate these.`;
          item.appendChild(gap);
        }
      }

      const actions = document.createElement('div');
      actions.className = 'psi-actions';
      const loadBtn = document.createElement('button');
      loadBtn.textContent = 'Load';
      loadBtn.addEventListener('click', () => {
        practice.assignment = deepCopy(s.assignment);
        practice.selectedCard = null;
        renderPracticeArranger();
      });
      const removeBtn = document.createElement('button');
      removeBtn.textContent = 'Remove';
      removeBtn.addEventListener('click', () => {
        practice.saved = practice.saved.filter((x) => x.key !== s.key);
        renderPracticeSaved();
      });
      actions.appendChild(loadBtn);
      actions.appendChild(removeBtn);
      item.appendChild(actions);

      list.appendChild(item);
    });
  }

  el('btnPracticeStart').addEventListener('click', () => {
    showScreen('practice');
    setPracticeMode('explore');
  });
  el('btnPracticeNewHand').addEventListener('click', () => { startPractice(); });
  el('btnPracticeBack').addEventListener('click', () => {
    rapid = null;
    practiceMode = 'explore';
    showScreen('landing');
  });
  document.querySelectorAll('#practiceModeRow .rapid-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => setPracticeMode(btn.dataset.practiceMode));
  });
  el('handFilterSelect').addEventListener('change', () => {
    applyHandFilterUi();
    // a changed filter only takes effect on the next hand, so say so rather than
    // silently leaving the current one in place
    if (practiceMode === 'explore') startPractice();
    else if (rapid && PRACTICE_DRILLS.includes(practiceMode)) {
      rapid.next = null;
      rapidNext();
    }
  });
  ['handFilterMin', 'handFilterMax'].forEach((id) => {
    el(id).addEventListener('change', () => {
      applyHandFilterUi();
      if (practiceMode === 'explore') startPractice();
      else if (rapid && PRACTICE_DRILLS.includes(practiceMode)) { rapid.next = null; rapidNext(); }
    });
  });

  // ---------- precision control ----------
  function renderPrecisionUi() {
    document.querySelectorAll('#precisionRow .precision-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.precision === precisionPreset);
    });
    const p = PRECISION_PRESETS[precisionPreset];
    el('precisionNote').textContent =
      `Boards are added until each hand's EV is measured to ±${p.target.toFixed(2)} points `
      + `(up to ${p.cap.toLocaleString()}). Applies to the EV panel, the ideal-split search and the drills.`;
  }

  document.querySelectorAll('#precisionRow .precision-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (precisionPreset === btn.dataset.precision) return;
      precisionPreset = btn.dataset.precision;
      try { localStorage.setItem('taiwanese-poker-precision', precisionPreset); } catch (e) { /* ignore */ }
      renderPrecisionUi();
      // a new target means a new board budget, so restart whatever is on screen
      if (practiceMode === 'explore') startPractice();
      else if (rapid && PRACTICE_DRILLS.includes(practiceMode)) { rapid.next = null; rapidNext(); }
    });
  });
  try {
    const savedPrecision = localStorage.getItem('taiwanese-poker-precision');
    if (savedPrecision && PRECISION_PRESETS[savedPrecision]) precisionPreset = savedPrecision;
  } catch (e) { /* ignore */ }
  renderPrecisionUi();

  // ---------- practice: one screen, five modes ----------
  // Explore is the original free-play mode (arrange, see EV, hunt the ideal split, save and
  // compare). Arrange / Estimate EV / Locked NLH are the graded drills, and Mistakes is
  // their shared retry list. They all deal from the same pool and obey the same hand
  // filter, which is why they belong together rather than behind separate menu entries.
  let practiceMode = 'explore';
  const PRACTICE_MODE_CAPTIONS = {
    explore: '— free play: arrange, price it, hunt the best split',
    arrange: '— drill: build the highest-EV split',
    estimate: '— drill: price each hand you build',
    locked: '— drill: the NLH hand is fixed, maximise the rest',
    mistakes: '— hands you misplayed, ready to re-drill'
  };
  const PRACTICE_DRILLS = ['arrange', 'estimate', 'locked'];

  function setPracticeMode(mode) {
    practiceMode = mode;
    const isDrill = PRACTICE_DRILLS.includes(mode);
    el('practiceExplore').classList.toggle('hidden', mode !== 'explore');
    el('practiceDrill').classList.toggle('hidden', !isDrill);
    el('practiceMistakes').classList.toggle('hidden', mode !== 'mistakes');
    el('btnPracticeNewHand').classList.toggle('hidden', mode !== 'explore');
    el('practiceModeCaption').textContent = PRACTICE_MODE_CAPTIONS[mode] || '';
    // Mode switching is locked while a retry is in flight — but it has to be unlocked
    // again the moment the retry ends, and the retry ends by landing on the Mistakes pane,
    // which never re-renders the drill. So own the enabled state here rather than leaving
    // it to whichever pane happened to render last.
    const retrying = !!(rapid && rapid.retry);
    document.querySelectorAll('#practiceModeRow .rapid-mode-btn').forEach((b) => {
      const m = b.dataset.practiceMode;
      b.classList.toggle('active', m === mode);
      if (m !== 'mistakes' && m !== 'explore') b.disabled = retrying;
    });

    if (isDrill) {
      ensureRapidState();
      if (rapid.mode !== mode) {
        // switching between drills starts a fresh hand for the new one
        rapid.mode = mode;
        rapid.current = null;
        rapid.next = null;
        el('rapidFeedback').classList.add('hidden');
        renderRapidStats();
        renderRapidDrill();
        rapidNext();
      } else {
        renderRapidStats();
        renderRapidDrill();
        if (!rapid.current && !rapid.loading) rapidNext();
      }
    } else if (mode === 'mistakes') {
      ensureRapidState();
      setRapidView('mistakes');
    } else if (!practice) {
      startPractice();
    }
  }

  // ---------- hand difficulty filter ----------
  // Every pool entry carries `ev`: what the solver's own split for that hand is worth
  // against the field, measured over 300 boards offline (see experiments/solve/
  // measure_pool_ev.js). That makes "only deal me hands GTO can't win with" a lookup
  // rather than something we'd have to solve for at deal time.
  let handFilter = { kind: 'any', min: -Infinity, max: Infinity };

  function poolHasEvData(pool) {
    return !!(pool && pool.length && typeof pool[0].ev === 'number');
  }

  // Percentile cut points, computed once from the pool itself rather than hardcoded, so the
  // presets stay honest if the pool is ever regenerated.
  let evQuantiles = null;
  function ensureEvQuantiles(pool) {
    if (evQuantiles || !poolHasEvData(pool)) return evQuantiles;
    const sorted = pool.map((e) => e.ev).sort((a, b) => a - b);
    const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
    evQuantiles = { p20: at(0.2), p30: at(0.3), p70: at(0.7), p80: at(0.8) };
    return evQuantiles;
  }

  function handFilterRange(pool) {
    const q = ensureEvQuantiles(pool);
    switch (handFilter.kind) {
      case 'rough': return q ? { min: -Infinity, max: q.p20 } : null;
      case 'belowzero': return { min: -Infinity, max: 0 };
      case 'average': return q ? { min: q.p30, max: q.p70 } : null;
      case 'premium': return q ? { min: q.p80, max: Infinity } : null;
      case 'custom': return { min: handFilter.min, max: handFilter.max };
      default: return null;
    }
  }

  function filteredPool(pool) {
    const range = handFilterRange(pool);
    if (!range || !poolHasEvData(pool)) return pool;
    const out = pool.filter((e) => e.ev >= range.min && e.ev <= range.max);
    // Never hand back an empty deck: a range nothing matches falls back to the full pool
    // and the UI says so, rather than silently failing to deal.
    return out.length >= 20 ? out : pool;
  }

  function renderHandFilterCount() {
    const node = el('handFilterCount');
    if (!opponentPool) { node.textContent = ''; return; }
    if (!poolHasEvData(opponentPool)) {
      node.textContent = 'this pool has no solved EVs, so filtering is unavailable';
      return;
    }
    const range = handFilterRange(opponentPool);
    if (!range) { node.textContent = `${opponentPool.length.toLocaleString()} hands available`; return; }
    const matching = opponentPool.filter((e) => e.ev >= range.min && e.ev <= range.max).length;
    const pct = ((matching / opponentPool.length) * 100).toFixed(0);
    node.textContent = matching >= 20
      ? `${matching.toLocaleString()} hands match (${pct}% of the pool)`
      : `only ${matching} hands match — too few, dealing from the full pool instead`;
  }

  function applyHandFilterUi() {
    const kind = el('handFilterSelect').value;
    handFilter.kind = kind;
    el('handFilterCustom').classList.toggle('hidden', kind !== 'custom');
    const min = parseFloat(el('handFilterMin').value);
    const max = parseFloat(el('handFilterMax').value);
    handFilter.min = isNaN(min) ? -Infinity : min;
    handFilter.max = isNaN(max) ? Infinity : max;
    renderHandFilterCount();
  }

  // ---------- rapid fire (GTO drills) ----------
  // Three drills on the one decision this game actually has, all scored against the same
  // homerun-solved opponents Practice Mode uses (full-match-sweep bonus included, since
  // that's always on):
  //   arrange  — you build the 1/2/4 split yourself, graded against the true best of all
  //              105 partitions of that hand.
  //   estimate — you build the split AND price it: one EV guess per hand (1-card, 2-card,
  //              4-card PLO), so you practise reading where the points actually come from
  //              rather than just recognizing good shapes.
  //   locked   — the 2-card NLH hand is fixed for you; you choose which of the remaining
  //              five cards plays alone, and the other four become the PLO hand.
  // Quiz hands are drawn from the solved pool itself, so the offline solver's own split for
  // the hand is always reachable — but "best" is always whatever genuinely graded best on
  // this hand's board set, never an assumption about what the solver picked.
  //
  // The "show live EV" assist (rapid.assist) is a training wheel: it prices each hand as
  // you build it. Hands played with it on are deliberately NOT scored — the whole point of
  // the averages is that they measure unaided judgement.
  // Every mode uses the same board count as free play, so a split's EV reads the same
  // wherever you see it. 120 used to be a speed compromise; the table-based solver below
  // made it unnecessary — 500 boards now grade faster than 120 did before.
  const RAPID_SEED_BOARDS = 400;
  // "Close EV is fine": within this of the best split counts as correct. Two splits inside
  // ~0.15 pts/hand are a coin flip at this many boards (well inside the standard error), so
  // insisting on the exact argmax would be grading Monte Carlo noise.
  const RAPID_TOLERANCE = 0.15;
  const RAPID_TIERS = [
    { key: 'inaccuracy', label: 'Inaccuracy', mark: '?!', max: 0.75 },
    { key: 'mistake', label: 'Mistake', mark: '?', max: 2.0 },
    { key: 'blunder', label: 'Blunder', mark: '??', max: Infinity }
  ];
  // Estimate mode grades absolute error instead of EV lost, so it needs its own scale.
  const RAPID_EST_TOLERANCE = 0.75;
  const RAPID_EST_TIERS = [
    { key: 'inaccuracy', label: 'Close', mark: '?!', max: 2.0 },
    { key: 'mistake', label: 'Off', mark: '?', max: 4.0 },
    { key: 'blunder', label: 'Way off', mark: '??', max: Infinity }
  ];
  const RAPID_CATS = ['one', 'two', 'four'];
  const RAPID_MODE_HINTS = {
    arrange: 'Build the highest-EV split you can. Click a card then a hand, press 1-7 to drop the next card into the first open slot, Backspace to undo. Graded against all 105 ways to split this hand.',
    estimate: 'Build a split, then price each hand: what is the 1-card hand worth per hand played, and the 2-card, and the PLO hand? Negative is normal — most hands lose ground somewhere against a solved opponent.',
    locked: 'The 2-card NLH hand is locked. Pick which of the five remaining cards plays as the 1-card hand — the other four become the PLO hand. Press 1-5 or click.'
  };

  let rapid = null;

  function rapidNewModeStats() {
    return { played: 0, totalLoss: 0, totalAbsErr: 0, totalSignedErr: 0, totalPerHandErr: 0,
      streak: 0, bestStreak: 0, counts: { best: 0, inaccuracy: 0, mistake: 0, blunder: 0 } };
  }

  function rapidNewState() {
    return {
      mode: 'arrange',
      assist: false,
      current: null,
      next: null,
      stats: { arrange: rapidNewModeStats(), estimate: rapidNewModeStats(), locked: rapidNewModeStats() },
      mistakes: [],
      mistakeSeq: 0,
      view: 'drill',
      retry: null,
      loading: false
    };
  }

  function nextTick() { return new Promise((resolve) => setTimeout(resolve, 0)); }

  // Score an arbitrary list of partitions against a fixed trial set, returning every one
  // ranked. Same shape of optimization as Practice Mode's ideal-split search — the
  // opponent's evaluation is hoisted out of the partition loop, and the expensive 4-card
  // PLO evaluation is computed once per distinct 4-card subset rather than once per
  // partition — but it keeps ALL results instead of just the winner, which is what lets a
  // freely-arranged split be ranked (#k of 105) rather than only compared to the best.
  // Runs in small batches with a yield between them so the tab never freezes.
  // Score a list of partitions of the SAME seven cards against a fixed trial set, ranked.
  //
  // Across the 105 partitions of one hand there are only 7 distinct 1-card hands, 21
  // distinct 2-card hands and 21 distinct hole PAIRS — and a PLO hand is by definition
  // exactly 2 hole cards plus 3 board cards, so the best PLO hand for a 4-card group is
  // just the best of its 6 pairs. So per board we evaluate three small tables once and
  // every hand any partition could hold becomes a max over a couple of lookups:
  //   1-card {c}        = max(boardOnly, single[c])
  //   2-card {a,b}      = max(boardOnly, single[a], single[b], pair[a,b])
  //   4-card PLO {abcd} = max over its 6 pairs
  // That's 246 evaluations per board instead of ~5,000. Same approach (and same answers)
  // as lib/bot.js uses for live bot seats.
  function scorePartitionsAsync(parts, trials, onProgress) {
    return new Promise((resolve) => {
      const Poker = window.Poker;
      const hand = [...parts[0].one, ...parts[0].two, ...parts[0].four];
      const pos = new Map(hand.map((c, i) => [c, i]));

      const PAIRS = [];
      const pairAt = [];
      for (let a = 0; a < 7; a++) for (let b = a + 1; b < 7; b++) { pairAt[a * 7 + b] = pairAt[b * 7 + a] = PAIRS.length; PAIRS.push([a, b]); }
      const B4 = [];
      for (let drop = 0; drop < 5; drop++) B4.push([0, 1, 2, 3, 4].filter((x) => x !== drop));
      const B3 = [];
      for (let x = 0; x < 5; x++) for (let y = x + 1; y < 5; y++) for (let z = y + 1; z < 5; z++) B3.push([x, y, z]);

      // each partition as index tuples into the tables
      const specs = parts.map((p) => {
        const two = p.two.map((c) => pos.get(c));
        const four = p.four.map((c) => pos.get(c));
        const quadPairs = [];
        for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) quadPairs.push(pairAt[four[a] * 7 + four[b]]);
        return { one: pos.get(p.one[0]), pair: pairAt[two[0] * 7 + two[1]], two, quadPairs };
      });

      const totals = new Float64Array(parts.length);
      const single = new Array(7);
      const pair = new Array(PAIRS.length);
      const d1 = [new Int8Array(7), new Int8Array(7)];
      const d2 = [new Int8Array(PAIRS.length), new Int8Array(PAIRS.length)];
      const best = (a, b) => (a === null ? b : b === null ? a : (Poker.compareScores(a, b) >= 0 ? a : b));
      let ti = 0;

      function scoreTrialFast(trial) {
        const boards = [trial.boardA, trial.boardB];
        for (let b = 0; b < 2; b++) {
          const board = boards[b];
          const boardOnly = Poker.evaluate5(board);
          for (let c = 0; c < 7; c++) {
            let v = null;
            for (let k = 0; k < B4.length; k++) {
              const sub = B4[k];
              v = best(v, Poker.evaluate5([hand[c], board[sub[0]], board[sub[1]], board[sub[2]], board[sub[3]]]));
            }
            single[c] = v;
          }
          for (let k = 0; k < PAIRS.length; k++) {
            const i = PAIRS[k][0];
            const j = PAIRS[k][1];
            let v = null;
            for (let t = 0; t < B3.length; t++) {
              const sub = B3[t];
              v = best(v, Poker.evaluate5([hand[i], hand[j], board[sub[0]], board[sub[1]], board[sub[2]]]));
            }
            pair[k] = v;
          }
          const oppOne = evalHandOnBoard(trial.oppSplit.one, board, 'one').score;
          const oppTwo = evalHandOnBoard(trial.oppSplit.two, board, 'two').score;
          const oppFour = evalHandOnBoard(trial.oppSplit.four, board, 'four').score;
          for (let c = 0; c < 7; c++) {
            const cmp = Poker.compareScores(best(boardOnly, single[c]), oppOne);
            d1[b][c] = cmp > 0 ? 1 : cmp < 0 ? -1 : 0;
          }
          for (let k = 0; k < PAIRS.length; k++) {
            const i = PAIRS[k][0];
            const j = PAIRS[k][1];
            const cmp = Poker.compareScores(best(best(boardOnly, best(single[i], single[j])), pair[k]), oppTwo);
            d2[b][k] = cmp > 0 ? 2 : cmp < 0 ? -2 : 0;
          }
          for (let sIdx = 0; sIdx < specs.length; sIdx++) {
            const qp = specs[sIdx].quadPairs;
            let v = pair[qp[0]];
            for (let x = 1; x < qp.length; x++) v = best(v, pair[qp[x]]);
            const cmp = Poker.compareScores(v, oppFour);
            specs[sIdx]['d4' + b] = cmp > 0 ? 3 : cmp < 0 ? -3 : 0;
          }
        }
        for (let sIdx = 0; sIdx < specs.length; sIdx++) {
          const sp = specs[sIdx];
          const a1 = d1[0][sp.one];
          const b1 = d1[1][sp.one];
          const a2 = d2[0][sp.pair];
          const b2 = d2[1][sp.pair];
          const a4 = sp.d40;
          const b4 = sp.d41;
          let pts = a1 + b1 + a2 + b2 + a4 + b4;
          if (a1 > 0 && b1 > 0 && a2 > 0 && b2 > 0 && a4 > 0 && b4 > 0) pts += PRACTICE_MATCH_TOTAL;
          else if (a1 < 0 && b1 < 0 && a2 < 0 && b2 < 0 && a4 < 0 && b4 < 0) pts -= PRACTICE_MATCH_TOTAL;
          totals[sIdx] += pts;
        }
      }

      function step() {
        // time-sliced so a long search never freezes the tab
        const started = Date.now();
        do { scoreTrialFast(trials[ti++]); } while (ti < trials.length && Date.now() - started < 8);
        if (onProgress) onProgress(ti / trials.length);
        if (ti < trials.length) { setTimeout(step, 0); return; }
        const scored = parts.map((assignment, idx) => ({
          assignment,
          key: fmtAssignmentKey(assignment),
          ev: totals[idx] / trials.length
        }));
        scored.sort((a, b) => b.ev - a.ev);
        resolve(scored);
      }
      step();
    });
  }

  // Per-hand EV of a complete split, plus the homerun bonus broken out. The bonus can't be
  // attributed to any single hand-group (it only exists when all six comparisons sweep), so
  // it's reported on its own line rather than smeared across the three.
  function splitEvBreakdown(result) {
    const cats = {};
    let subtotal = 0;
    RAPID_CATS.forEach((cat) => {
      cats[cat] = result.avgCells[cat][0] + result.avgCells[cat][1];
      subtotal += cats[cat];
    });
    return { cats, subtotal, homerun: result.avgTotal - subtotal, total: result.avgTotal };
  }

  function rapidSeedHand(pool) {
    const usable = filteredPool(pool);
    const seed = usable[Math.floor(Math.random() * usable.length)];
    return { seed, hand: [...seed.one, ...seed.two, ...seed.four] };
  }

  function emptyArrangeFields() {
    return { assignment: { one: [], two: [], four: [] }, selected: null, placeOrder: [] };
  }

  // Every drill builds the same kind of table set the EV panel uses, to the same precision
  // target. Ranking all 105 splits off the finished tables costs milliseconds, so the drill
  // can grade against tens of thousands of boards without the player waiting on it.
  // `seedSplit` is the solved pool's own split for this hand: the yardstick the growth loop
  // measures its standard error against before the player has arranged anything.
  async function buildDrillTables(hand, pool, seedSplit, reference) {
    const tables = newTables(hand, precision().cap, seedSplit);
    const seed = buildPracticeTrials(hand, pool, RAPID_SEED_BOARDS);
    for (let i = 0; i < seed.length; i++) addTrialToTables(tables, seed[i]);
    await growTablesAsync(tables, pool, reference || (() => null));
    return tables;
  }

  async function buildArrangeQuiz() {
    const pool = await loadOpponentPool();
    const { seed, hand } = rapidSeedHand(pool);
    const quiz = Object.assign({ mode: 'arrange', hand, solved: null, answered: false }, emptyArrangeFields());
    // Built in the background while the player arranges; by the time seven cards are placed
    // the full 105-partition answer is already waiting.
    quiz.solvePromise = buildDrillTables(hand, pool, seed, () => quiz.assignment.four.length === 4 ? quiz.assignment : null)
      .then((tables) => { quiz.tables = tables; quiz.solved = rankPartitionsFromTables(tables); return quiz.solved; });
    return quiz;
  }

  // Estimate mode deals a hand and nothing else: you choose the split AND price it, so
  // there's no solve to precompute — the target is whatever your own split turns out to be
  // worth, which is only known once you've built it.
  async function buildEstimateQuiz() {
    const pool = await loadOpponentPool();
    const { seed, hand } = rapidSeedHand(pool);
    const quiz = Object.assign({
      mode: 'estimate', hand, answered: false,
      guesses: { one: null, two: null, four: null }, result: null, breakdown: null
    }, emptyArrangeFields());
    quiz.solvePromise = buildDrillTables(hand, pool, seed, () => quiz.assignment.four.length === 4 ? quiz.assignment : null)
      .then((tables) => { quiz.tables = tables; return tables; });
    return quiz;
  }

  async function buildLockedQuiz() {
    const pool = await loadOpponentPool();
    const { seed, hand } = rapidSeedHand(pool);
    const lockedTwo = [...seed.two]; // the solver's own NLH hand for this holding
    const rest = hand.filter((c) => !lockedTwo.includes(c));
    const parts = rest.map((c) => ({ one: [c], two: lockedTwo, four: rest.filter((x) => x !== c) }));
    const quiz = { mode: 'locked', hand, lockedTwo, rest, parts, solved: null, answered: false, chosenCard: null };
    quiz.solvePromise = buildDrillTables(hand, pool, parts[0], () => parts[0])
      .then((tables) => {
        quiz.tables = tables;
        quiz.solved = parts.map((assignment) => ({
          assignment, key: fmtAssignmentKey(assignment), ev: evalFromTables(tables, assignment).avgTotal
        })).sort((a, b) => b.ev - a.ev);
        return quiz.solved;
      });
    return quiz;
  }

  function buildQuizForMode(mode) {
    if (mode === 'estimate') return buildEstimateQuiz();
    if (mode === 'locked') return buildLockedQuiz();
    return buildArrangeQuiz();
  }

  function classifyLoss(loss, mode) {
    const tiers = mode === 'estimate' ? RAPID_EST_TIERS : RAPID_TIERS;
    const tol = mode === 'estimate' ? RAPID_EST_TOLERANCE : RAPID_TOLERANCE;
    if (loss <= tol) return { key: 'best', label: mode === 'estimate' ? 'Sharp' : 'Best', mark: '!' };
    return tiers.find((t) => loss <= t.max);
  }

  // A short rising two-note blip — deliberately much shorter than the live game's win
  // chime, since in a drill you hear it many times a minute.
  function playCorrectSound() {
    const S = Snd(); if (S) S.correct();
  }


  function rapidActiveQuiz() {
    return rapid && (rapid.retry ? rapid.retry.quiz : rapid.current);
  }
  function rapidModeStats() { return rapid.stats[rapid.mode]; }
  function rapidUsesArranger(quiz) { return quiz && (quiz.mode === 'arrange' || quiz.mode === 'estimate'); }

  function splitGroupsNode(assignment, opts = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'rapid-split-groups';
    const labels = { one: '1', two: '2', four: '4' };
    RAPID_CATS.forEach((cat) => {
      const group = document.createElement('span');
      group.className = 'rapid-split-group';
      const lbl = document.createElement('span');
      lbl.className = 'hc-label';
      lbl.textContent = labels[cat] + ':';
      group.appendChild(lbl);
      group.appendChild(cardRow(assignment[cat], { size: opts.size || 'small' }));
      wrap.appendChild(group);
    });
    return wrap;
  }

  function renderRapidStats() {
    const st = rapidModeStats();
    const isEst = rapid.mode === 'estimate';
    const headlineVal = st.played ? (isEst ? st.totalAbsErr : st.totalLoss) / st.played : 0;
    const headlineLabel = isEst ? 'Avg total EV error' : 'Avg EV lost / hand';
    const good = isEst ? 1.0 : 0.25;
    const mid = isEst ? 2.5 : 0.9;
    const bias = st.played ? st.totalSignedErr / st.played : 0;
    const perHand = st.played ? st.totalPerHandErr / st.played : 0;
    const extra = isEst
      ? `<div class="rapid-stat">
           <span class="rs-label">Per-hand err</span>
           <span class="rs-value">${st.played ? perHand.toFixed(2) : '—'}</span>
         </div>
         <div class="rapid-stat">
           <span class="rs-label">Bias</span>
           <span class="rs-value">${st.played ? `${bias > 0 ? '+' : ''}${bias.toFixed(2)} <span class="rs-sub">${Math.abs(bias) < 0.3 ? '(calibrated)' : bias > 0 ? '(too high)' : '(too low)'}</span>` : '—'}</span>
         </div>`
      : `<div class="rapid-stat">
           <span class="rs-label">Streak</span>
           <span class="rs-value">${st.streak}${st.bestStreak ? ` <span class="rs-sub">(best ${st.bestStreak})</span>` : ''}</span>
         </div>`;
    el('rapidStats').innerHTML = `
      <div class="rapid-stat headline">
        <span class="rs-label">${headlineLabel}</span>
        <span class="rs-value ${headlineVal <= good ? 'good' : headlineVal <= mid ? 'mid' : 'bad'}">${headlineVal.toFixed(3)}</span>
      </div>
      <div class="rapid-stat">
        <span class="rs-label">Hands</span>
        <span class="rs-value">${st.played}</span>
      </div>
      <div class="rapid-stat">
        <span class="rs-label">${isEst ? 'Sharp' : 'Best found'}</span>
        <span class="rs-value">${st.counts.best}${st.played ? ` <span class="rs-sub">(${((st.counts.best / st.played) * 100).toFixed(0)}%)</span>` : ''}</span>
      </div>
      ${extra}
      <div class="rapid-stat tiers">
        <span class="tier-chip inaccuracy">${isEst ? 'Close' : '?!'} ${st.counts.inaccuracy}</span>
        <span class="tier-chip mistake">${isEst ? 'Off' : '?'} ${st.counts.mistake}</span>
        <span class="tier-chip blunder">${isEst ? 'Way off' : '??'} ${st.counts.blunder}</span>
      </div>`;
    el('rapidMistakeCount').textContent = rapid.mistakes.filter((m) => !m.resolved).length;
  }

  // ---- the arranger (shared by arrange + estimate) ----
  function rapidTrayCards(quiz) {
    const used = new Set([...quiz.assignment.one, ...quiz.assignment.two, ...quiz.assignment.four]);
    return sortCards(quiz.hand.filter((c) => !used.has(c)), cardSortMode);
  }

  function rapidPlace(quiz, card, slot) {
    if (quiz.assignment[slot].length >= CAPACITY[slot]) return false;
    quiz.assignment[slot].push(card);
    quiz.placeOrder.push({ slot, card });
    return true;
  }

  function rapidUnplace(quiz, card) {
    for (const slot of RAPID_CATS) {
      if (quiz.assignment[slot].includes(card)) {
        quiz.assignment[slot] = quiz.assignment[slot].filter((c) => c !== card);
        quiz.placeOrder = quiz.placeOrder.filter((p) => p.card !== card);
        return;
      }
    }
  }

  function rapidPlaceFirstOpen(quiz, card, preferred) {
    const slot = nextOpenSlot(quiz.assignment, preferred);
    return !!slot && rapidPlace(quiz, card, slot);
  }

  function rapidArrangeComplete(quiz) {
    return quiz.assignment.one.length === 1 && quiz.assignment.two.length === 2 && quiz.assignment.four.length === 4;
  }

  function renderRapidArrange() {
    const quiz = rapidActiveQuiz();
    RAPID_CATS.forEach((slot) => {
      const container = el('rSlot' + capitalize(slot));
      container.innerHTML = '';
      quiz.assignment[slot].forEach((c) => {
        const node = cardEl(c);
        if (!quiz.answered) {
          node.addEventListener('click', (ev) => {
            ev.stopPropagation();
            rapidUnplace(quiz, c);
            quiz.selected = null;
            quiz.targetSlot = slot;
            renderRapidDrill();
          });
        }
        container.appendChild(node);
      });
      fillSlotGhosts(container, quiz.assignment[slot].length, CAPACITY[slot]);
    });
    markDropTargets('rapidSlots', quiz.assignment, !quiz.answered && !!quiz.selected);
    markNextSlot('rapidSlots', quiz.assignment, quiz.targetSlot, !quiz.answered);

    const tray = el('rTray');
    tray.innerHTML = '';
    if (quiz.answered) {
      const msg = document.createElement('div');
      msg.className = 'hint';
      msg.textContent = 'Graded — see below.';
      tray.appendChild(msg);
    } else {
      rapidTrayCards(quiz).forEach((c, i) => {
        const node = cardEl(c);
        if (quiz.selected === c) node.classList.add('selected');
        const num = document.createElement('span');
        num.className = 'rapid-tray-key';
        num.textContent = String(i + 1);
        node.appendChild(num);
        node.addEventListener('click', (ev) => {
          if (placesAtOnce(ev)) {
            rapidPlaceFirstOpen(quiz, c, touchInput && quiz.targetSlot);
            quiz.selected = null;
          } else {
            quiz.selected = quiz.selected === c ? null : c;
          }
          renderRapidDrill();
        });
        tray.appendChild(node);
      });
    }

    document.querySelectorAll('#rapidSlots .slot').forEach((slotDiv) => {
      slotDiv.onclick = () => {
        if (quiz.answered) return;
        if (!quiz.selected) {
          if (touchInput) { quiz.targetSlot = slotDiv.dataset.rslot; renderRapidDrill(); }
          return;
        }
        if (rapidPlace(quiz, quiz.selected, slotDiv.dataset.rslot)) quiz.selected = null;
        renderRapidDrill();
      };
    });

    el('btnRapidSubmit').disabled = quiz.answered || !rapidArrangeComplete(quiz);
    el('btnRapidClear').disabled = quiz.answered;
  }

  // ---- live EV assist ----
  // Prices each hand-group that's currently complete. Incomplete groups show a dash rather
  // than a misleading partial number. Once all three are placed it switches to the full
  // evaluation, which is also the only point at which the homerun bonus can exist.
  function renderRapidLiveEv() {
    const quiz = rapidActiveQuiz();
    const panel = el('rapidLiveEv');
    if (!rapid.assist || !rapidUsesArranger(quiz) || quiz.answered || !quiz.tables) {
      panel.classList.add('hidden');
      return;
    }
    const complete = rapidArrangeComplete(quiz);
    let cats = {};
    let homerun = null;
    let total = null;
    if (complete) {
      const b = splitEvBreakdown(evalFromTables(quiz.tables, quiz.assignment));
      cats = b.cats; homerun = b.homerun; total = b.total;
    } else {
      // Partial splits: fill the unplaced groups with any spare cards just to get a legal
      // lookup, then read only the categories the player has actually completed.
      const used = new Set([...quiz.assignment.one, ...quiz.assignment.two, ...quiz.assignment.four]);
      const spare = quiz.hand.filter((c) => !used.has(c));
      let si = 0;
      const probe = {
        one: quiz.assignment.one.length === 1 ? quiz.assignment.one : [spare[si++]],
        two: quiz.assignment.two.length === 2 ? quiz.assignment.two : [spare[si++], spare[si++]],
        four: quiz.assignment.four.length === 4 ? quiz.assignment.four : [spare[si++], spare[si++], spare[si++], spare[si++]]
      };
      const probed = splitEvBreakdown(evalFromTables(quiz.tables, probe));
      RAPID_CATS.forEach((cat) => {
        cats[cat] = quiz.assignment[cat].length === CAPACITY[cat] ? probed.cats[cat] : null;
      });
    }
    const cell = (v) => v === null
      ? '<span class="rle-val none">—</span>'
      : `<span class="rle-val ${v > 0 ? 'pos' : v < 0 ? 'neg' : 'even'}">${fmtEv(v)}</span>`;
    panel.innerHTML = `
      <span class="rle-title">Live EV</span>
      <span class="rle-item"><span class="rle-label">1-card</span>${cell(cats.one)}</span>
      <span class="rle-item"><span class="rle-label">2-card</span>${cell(cats.two)}</span>
      <span class="rle-item"><span class="rle-label">4-card PLO</span>${cell(cats.four)}</span>
      <span class="rle-item"><span class="rle-label">Homerun</span>${cell(homerun)}</span>
      <span class="rle-item total"><span class="rle-label">Total</span>${cell(total)}</span>
      <span class="rle-note">${complete ? 'assisted — this hand is not scored' : 'each hand prices itself once it is full'}</span>`;
    panel.classList.remove('hidden');
  }

  // ---- estimate mode ----
  function renderRapidEstimate() {
    const quiz = rapidActiveQuiz();
    const complete = rapidArrangeComplete(quiz);
    el('rapidEstGate').classList.toggle('hidden', complete);
    el('rapidEstFields').classList.toggle('hidden', !complete);

    RAPID_CATS.forEach((cat) => {
      const input = el('rapidEst' + capitalize(cat));
      input.disabled = quiz.answered || !complete;
      if (!quiz.answered && !complete) input.value = '';
    });
    el('btnRapidEstSubmit').disabled = quiz.answered || !complete;
    renderRapidEstTotal();
    if (!quiz.answered) el('rapidEstReveal').classList.add('hidden');
  }

  function rapidEstGuesses() {
    const out = {};
    RAPID_CATS.forEach((cat) => {
      const raw = el('rapidEst' + capitalize(cat)).value.trim();
      out[cat] = raw === '' || isNaN(Number(raw)) ? null : Number(raw);
    });
    return out;
  }

  function renderRapidEstTotal() {
    const g = rapidEstGuesses();
    const filled = RAPID_CATS.filter((c) => g[c] !== null);
    el('rapidEstTotal').textContent = filled.length === 3
      ? fmtEv(g.one + g.two + g.four)
      : `— (${filled.length}/3 priced)`;
  }

  function renderRapidEstimateReveal() {
    const quiz = rapidActiveQuiz();
    const b = quiz.breakdown;
    const labels = { one: '1-Card Hand', two: '2-Card Hand', four: '4-Card PLO Hand' };
    const rows = RAPID_CATS.map((cat) => {
      const err = quiz.guesses[cat] - b.cats[cat];
      return `<div class="rer-row">
        <span class="rer-label">${labels[cat]}</span>
        <span class="rer-guess">you said ${fmtEv(quiz.guesses[cat])}</span>
        <span class="rer-actual ${b.cats[cat] > 0 ? 'pos' : b.cats[cat] < 0 ? 'neg' : 'even'}">actually ${fmtEv(b.cats[cat])}</span>
        <span class="rer-err ${Math.abs(err) <= RAPID_EST_TOLERANCE ? 'ok' : ''}">${err > 0 ? 'over' : 'under'} by ${Math.abs(err).toFixed(2)}</span>
      </div>`;
    }).join('');
    const guessTotal = quiz.guesses.one + quiz.guesses.two + quiz.guesses.four;
    el('rapidEstReveal').innerHTML = `
      <div class="rer-rows">${rows}</div>
      <div class="rer-summary">
        <span>Your three hands: <strong>${fmtEv(guessTotal)}</strong> vs. actual <strong class="${b.subtotal > 0 ? 'pos' : 'neg'}">${fmtEv(b.subtotal)}</strong></span>
        <span class="rer-hr">⚾ Homerun bonus (can't be attributed to one hand): <strong>${fmtEv(b.homerun)}</strong></span>
        <span>Whole split is worth <strong class="${b.total > 0 ? 'pos' : 'neg'}">${fmtEv(b.total)}</strong> pts/hand</span>
      </div>`;
    el('rapidEstReveal').classList.remove('hidden');
  }

  // ---- locked-NLH mode ----
  function renderRapidLocked() {
    const quiz = rapidActiveQuiz();
    const lockedWrap = el('rapidLockedTwo');
    lockedWrap.innerHTML = '';
    const lbl = document.createElement('span');
    lbl.className = 'hc-label';
    lbl.textContent = 'Locked 2-card NLH hand:';
    lockedWrap.appendChild(lbl);
    lockedWrap.appendChild(cardRow(quiz.lockedTwo));

    // With the assist on, every completion is priced up front — that's the whole point of
    // the training wheel, and it's why assisted hands aren't scored.
    const reveal = quiz.answered || (rapid.assist && quiz.solved);
    const choices = el('rapidLockedChoices');
    choices.innerHTML = '';
    sortCards(quiz.rest, cardSortMode).forEach((card, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rapid-locked-choice';
      btn.disabled = quiz.answered;

      const num = document.createElement('span');
      num.className = 'rapid-opt-num';
      num.textContent = String(i + 1);
      btn.appendChild(num);

      [['1:', [card]], ['4:', quiz.rest.filter((x) => x !== card)]].forEach(([text, cards]) => {
        const part = document.createElement('span');
        part.className = 'rlc-part';
        const l = document.createElement('span');
        l.className = 'hc-label';
        l.textContent = text;
        part.appendChild(l);
        part.appendChild(cardRow(cards, { size: 'small' }));
        btn.appendChild(part);
      });

      const meta = document.createElement('span');
      meta.className = 'rapid-opt-meta';
      if (reveal) {
        const entry = quiz.solved.find((s) => s.assignment.one[0] === card);
        const loss = quiz.solved[0].ev - entry.ev;
        const ev = document.createElement('span');
        ev.className = 'rapid-opt-ev';
        ev.textContent = `${fmtEv(entry.ev)} EV`;
        meta.appendChild(ev);
        if (loss > RAPID_TOLERANCE) {
          const l = document.createElement('span');
          l.className = 'rapid-opt-loss';
          l.textContent = `−${loss.toFixed(2)}`;
          meta.appendChild(l);
        }
        if (entry.key === quiz.solved[0].key) btn.classList.add('is-best');
        else if (loss <= RAPID_TOLERANCE) btn.classList.add('is-close');
        if (quiz.answered && card === quiz.chosenCard) btn.classList.add('is-chosen');
      }
      btn.appendChild(meta);

      if (!quiz.answered) btn.addEventListener('click', () => rapidAnswerLocked(card));
      choices.appendChild(btn);
    });
  }

  // ---- shared rendering ----
  function renderRapidDrill() {
    const quiz = rapidActiveQuiz();
    const isRetry = !!(rapid && rapid.retry);

    el('rapidRetryBanner').classList.toggle('hidden', !isRetry);
    if (isRetry) {
      const m = rapid.retry.mistake;
      el('rapidRetryBanner').innerHTML = `↻ Retrying a stored ${m.tier.label.toLowerCase()} — same hand, same boards. Retries don't count toward your session average.`;
    }

    document.querySelectorAll('#practiceModeRow .rapid-mode-btn').forEach((b) => {
      const m = b.dataset.practiceMode;
      if (m && m !== 'mistakes' && m !== 'explore') b.disabled = isRetry;
    });
    el('rapidModeHint').textContent = RAPID_MODE_HINTS[rapid.mode];
    el('rapidAssist').checked = rapid.assist;

    ['rapidArrange', 'rapidArrangeActions', 'rapidEstimate', 'rapidLocked', 'rapidLiveEv'].forEach((id) => el(id).classList.add('hidden'));
    if (!quiz) {
      el('rapidLoading').classList.remove('hidden');
      el('btnRapidNext').classList.add('hidden');
      return;
    }
    el('rapidLoading').classList.add('hidden');

    if (rapidUsesArranger(quiz)) {
      el('rapidArrange').classList.remove('hidden');
      renderRapidArrange();
      renderRapidLiveEv();
      if (quiz.mode === 'arrange') el('rapidArrangeActions').classList.remove('hidden');
      else { el('rapidEstimate').classList.remove('hidden'); renderRapidEstimate(); if (quiz.answered) renderRapidEstimateReveal(); }
    } else {
      el('rapidLocked').classList.remove('hidden');
      renderRapidLocked();
    }

    el('btnRapidNext').classList.toggle('hidden', !quiz.answered);
    el('btnRapidNext').textContent = isRetry ? 'Back to Mistakes' : 'Next Hand (Enter)';
  }

  // Records a graded hand. `assisted` hands are deliberately left out of the averages --
  // the stats are meant to measure unaided judgement, and the live-EV panel hands you the
  // answer. They still get graded and shown, they just don't move the numbers.
  function rapidRecord(tier, loss, signedErr, perHandErr, quiz, extra) {
    const isRetry = !!rapid.retry;
    const correct = tier.key === 'best';
    const assisted = !!quiz.assisted;
    if (isRetry) {
      const m = rapid.retry.mistake;
      m.attempts = (m.attempts || 0) + 1;
      if (correct) m.resolved = true;
    } else if (!assisted) {
      const st = rapidModeStats();
      st.played++;
      st.totalLoss += loss;
      st.totalAbsErr += Math.abs(signedErr === null ? loss : signedErr);
      if (signedErr !== null) st.totalSignedErr += signedErr;
      if (perHandErr !== null) st.totalPerHandErr += perHandErr;
      st.counts[tier.key]++;
      if (correct) {
        st.streak++;
        if (st.streak > st.bestStreak) st.bestStreak = st.streak;
      } else {
        st.streak = 0;
        // Estimate mode is deliberately not retryable: once you've been told the answer,
        // re-guessing the same hand tests memory, not calibration.
        if (quiz.mode !== 'estimate') {
          rapid.mistakeSeq++;
          rapid.mistakes.push(Object.assign({
            id: rapid.mistakeSeq, mode: quiz.mode, hand: quiz.hand, tables: quiz.tables,
            solved: quiz.solved, loss, tier, attempts: 0, resolved: false
          }, extra));
        }
      }
    }
    if (correct) playCorrectSound();
    return { correct, assisted };
  }

  function rapidAssistNote(assisted) {
    return assisted ? ' <span class="fb-assist">· assisted, not scored</span>' : '';
  }

  async function rapidSubmitArrange() {
    const quiz = rapidActiveQuiz();
    if (!quiz || quiz.answered || !rapidArrangeComplete(quiz)) return;
    if (!quiz.solved) {
      const fb = el('rapidFeedback');
      fb.className = 'rapid-feedback';
      fb.textContent = 'Grading all 105 splits…';
      fb.classList.remove('hidden');
      await quiz.solvePromise;
    }
    quiz.answered = true;
    const key = fmtAssignmentKey(quiz.assignment);
    const rank = quiz.solved.findIndex((s) => s.key === key);
    const mine = quiz.solved[rank];
    const best = quiz.solved[0];
    const loss = Math.max(0, best.ev - mine.ev);
    const tier = classifyLoss(loss, 'arrange');
    const { correct, assisted } = rapidRecord(tier, loss, null, null, quiz, {
      userAssignment: deepCopy(quiz.assignment), bestAssignment: best.assignment,
      userEv: mine.ev, bestEv: best.ev, rank
    });

    const fb = el('rapidFeedback');
    fb.className = 'rapid-feedback tier-' + tier.key;
    fb.innerHTML = `<strong>${tier.mark} ${correct ? (rapid.retry ? 'Fixed' : 'Best split') : tier.label}</strong>
      <span class="fb-sub">your split graded ${fmtEv(mine.ev)} EV · ranked #${rank + 1} of ${quiz.solved.length}${correct ? '' : ` · the best split was ${fmtEv(best.ev)}, costing you ${loss.toFixed(2)} pts/hand`}${rapidAssistNote(assisted)}</span>`;
    if (!correct) {
      const cmp = document.createElement('div');
      cmp.className = 'rapid-best-reveal';
      const lbl = document.createElement('span');
      lbl.className = 'hc-label';
      lbl.textContent = 'Best split:';
      cmp.appendChild(lbl);
      cmp.appendChild(splitGroupsNode(best.assignment));
      fb.appendChild(cmp);
    }
    fb.classList.remove('hidden');

    renderRapidStats();
    renderRapidDrill();
    renderRapidMistakes();
    if (correct && !rapid.retry) setTimeout(() => { if (rapid && rapid.view === 'drill' && !rapid.retry) rapidNext(); }, 1100);
  }

  async function rapidSubmitEstimate() {
    const quiz = rapidActiveQuiz();
    if (!quiz || quiz.answered || !rapidArrangeComplete(quiz)) return;
    const guesses = rapidEstGuesses();
    const missing = RAPID_CATS.find((c) => guesses[c] === null);
    if (missing) { el('rapidEst' + capitalize(missing)).focus(); return; }

    quiz.answered = true;
    quiz.guesses = guesses;
    if (!quiz.tables) await quiz.solvePromise;
    quiz.result = evalFromTables(quiz.tables, quiz.assignment);
    quiz.breakdown = splitEvBreakdown(quiz.result);

    // Graded on how well the three estimates price the hand as a whole; the per-hand errors
    // are reported separately, since estimates that are each wrong but cancel out is a
    // different (and more forgivable) problem than being wrong about the total.
    const guessTotal = guesses.one + guesses.two + guesses.four;
    const signedErr = guessTotal - quiz.breakdown.subtotal; // positive = too optimistic
    const absErr = Math.abs(signedErr);
    const perHandErr = RAPID_CATS.reduce((s, c) => s + Math.abs(guesses[c] - quiz.breakdown.cats[c]), 0) / 3;
    const tier = classifyLoss(absErr, 'estimate');
    const { correct, assisted } = rapidRecord(tier, absErr, signedErr, perHandErr, quiz, null);

    const worst = RAPID_CATS.reduce((a, c) =>
      Math.abs(guesses[c] - quiz.breakdown.cats[c]) > Math.abs(guesses[a] - quiz.breakdown.cats[a]) ? c : a, 'one');
    const worstLabel = { one: '1-card', two: '2-card', four: 'PLO' }[worst];
    const fb = el('rapidFeedback');
    fb.className = 'rapid-feedback tier-' + tier.key;
    fb.innerHTML = `<strong>${tier.mark} ${tier.label}</strong>
      <span class="fb-sub">your three hands totalled ${absErr.toFixed(2)} off (${signedErr > 0 ? 'too optimistic' : 'too pessimistic'}) · biggest miss was the ${worstLabel} hand${rapidAssistNote(assisted)}</span>`;
    fb.classList.remove('hidden');

    renderRapidStats();
    renderRapidDrill();
    // Estimate mode never auto-advances, even on a sharp read. Its reveal is the whole
    // point of the drill -- per-hand estimate vs. actual, the homerun bonus broken out, the
    // split's real value -- and that's worth reading rather than having it yanked away
    // after a second. The other drills still advance themselves on a correct answer, where
    // there's nothing to study.
  }

  async function rapidAnswerLocked(card) {
    const quiz = rapidActiveQuiz();
    if (!quiz || quiz.answered) return;
    if (!quiz.solved) await quiz.solvePromise;
    quiz.answered = true;
    quiz.chosenCard = card;
    const mine = quiz.solved.find((s) => s.assignment.one[0] === card);
    const best = quiz.solved[0];
    const rank = quiz.solved.findIndex((s) => s.key === mine.key);
    const loss = Math.max(0, best.ev - mine.ev);
    const tier = classifyLoss(loss, 'locked');
    const { correct, assisted } = rapidRecord(tier, loss, null, null, quiz, {
      userAssignment: mine.assignment, bestAssignment: best.assignment,
      userEv: mine.ev, bestEv: best.ev, rank, lockedTwo: quiz.lockedTwo, rest: quiz.rest, parts: quiz.parts
    });

    const fb = el('rapidFeedback');
    fb.className = 'rapid-feedback tier-' + tier.key;
    fb.innerHTML = `<strong>${tier.mark} ${correct ? (rapid.retry ? 'Fixed' : 'Best completion') : tier.label}</strong>
      <span class="fb-sub">${fmtEv(mine.ev)} EV · ranked #${rank + 1} of ${quiz.solved.length} completions${correct ? '' : ` · best was ${fmtEv(best.ev)}, costing you ${loss.toFixed(2)} pts/hand`}${rapidAssistNote(assisted)}</span>`;
    fb.classList.remove('hidden');

    renderRapidStats();
    renderRapidDrill();
    renderRapidMistakes();
    if (correct && !rapid.retry) setTimeout(() => { if (rapid && rapid.view === 'drill' && !rapid.retry) rapidNext(); }, 1100);
  }

  function rapidSubmit() {
    const quiz = rapidActiveQuiz();
    if (!quiz) return;
    if (quiz.mode === 'arrange') rapidSubmitArrange();
    else if (quiz.mode === 'estimate') rapidSubmitEstimate();
  }

  async function rapidNext() {
    if (!rapid) return;
    if (rapid.retry) {
      rapid.retry = null;
      setPracticeMode('mistakes');
      return;
    }
    el('rapidFeedback').classList.add('hidden');
    if (rapid.next) {
      rapid.current = rapid.next;
      rapid.next = null;
      rapid.current.assisted = rapid.assist;
      renderRapidDrill();
      preloadRapidNext();
      return;
    }
    if (rapid.loading) return;
    rapid.loading = true;
    rapid.current = null;
    renderRapidDrill();
    const mode = rapid.mode;
    const quiz = await buildQuizForMode(mode);
    rapid.loading = false;
    if (!rapid || rapid.mode !== mode) return; // mode switched while building
    quiz.assisted = rapid.assist;
    rapid.current = quiz;
    renderRapidDrill();
    preloadRapidNext();
  }

  async function preloadRapidNext() {
    if (!rapid || rapid.next || rapid.loading) return;
    const mode = rapid.mode;
    const quiz = await buildQuizForMode(mode);
    if (rapid && rapid.mode === mode && !rapid.next) rapid.next = quiz;
  }

  async function setRapidMode(mode) {
    if (!rapid || rapid.mode === mode || rapid.retry) return;
    rapid.mode = mode;
    rapid.current = null;
    rapid.next = null;
    el('rapidFeedback').classList.add('hidden');
    renderRapidStats();
    renderRapidDrill();
    await rapidNext();
  }

  function renderRapidMistakes() {
    const list = el('rapidMistakeList');
    list.innerHTML = '';
    if (!rapid.mistakes.length) {
      show('rapidMistakeEmpty');
      return;
    }
    hide('rapidMistakeEmpty');
    [...rapid.mistakes].reverse().forEach((m) => {
      const item = document.createElement('div');
      item.className = 'rapid-mistake' + (m.resolved ? ' resolved' : '');

      const head = document.createElement('div');
      head.className = 'rm-head';
      head.innerHTML = `
        <span class="tier-chip ${m.tier.key}">${m.tier.mark} ${m.tier.label}</span>
        <span class="rm-mode">${m.mode === 'locked' ? 'Locked NLH' : 'Arrange'}</span>
        <span class="rm-loss">−${m.loss.toFixed(2)} pts/hand</span>
        ${m.resolved ? '<span class="rm-fixed">✓ fixed on retry</span>' : m.attempts ? `<span class="rm-tries">${m.attempts} attempt${m.attempts === 1 ? '' : 's'}</span>` : ''}`;
      item.appendChild(head);

      const handWrap = document.createElement('div');
      handWrap.className = 'rm-hand';
      const hl = document.createElement('span');
      hl.className = 'hc-label';
      hl.textContent = 'Hand:';
      handWrap.appendChild(hl);
      handWrap.appendChild(cardRow(sortCards(m.hand, cardSortMode), { size: 'small' }));
      item.appendChild(handWrap);

      const cmp = document.createElement('div');
      cmp.className = 'rm-compare';
      [['You played', m.userAssignment, m.userEv, 'bad'], ['Best was', m.bestAssignment, m.bestEv, 'good']].forEach(([label, assignment, ev, cls]) => {
        const line = document.createElement('div');
        line.className = 'rm-line ' + cls;
        const lab = document.createElement('span');
        lab.className = 'hc-label';
        lab.textContent = label + ':';
        line.appendChild(lab);
        line.appendChild(splitGroupsNode(assignment));
        const evs = document.createElement('span');
        evs.className = 'rapid-opt-ev';
        evs.textContent = `${fmtEv(ev)} EV`;
        line.appendChild(evs);
        cmp.appendChild(line);
      });
      item.appendChild(cmp);

      const actions = document.createElement('div');
      actions.className = 'rm-actions';
      const retryBtn = document.createElement('button');
      retryBtn.className = 'secondary';
      retryBtn.textContent = m.resolved ? 'Retry again' : 'Retry this hand';
      retryBtn.addEventListener('click', () => startRapidRetry(m.id));
      actions.appendChild(retryBtn);
      const dropBtn = document.createElement('button');
      dropBtn.className = 'secondary';
      dropBtn.textContent = 'Remove';
      dropBtn.addEventListener('click', () => {
        rapid.mistakes = rapid.mistakes.filter((x) => x.id !== m.id);
        renderRapidStats();
        renderRapidMistakes();
      });
      actions.appendChild(dropBtn);
      item.appendChild(actions);

      list.appendChild(item);
    });
  }

  // Re-drill a stored mistake on the exact same hand and boards, graded against the same
  // precomputed solve — so a retry is a real second attempt at the same problem, with the
  // arrangement cleared so you have to rebuild it rather than recognize a position.
  function startRapidRetry(mistakeId) {
    const m = rapid.mistakes.find((x) => x.id === mistakeId);
    if (!m) return;
    const base = { hand: m.hand, tables: m.tables, solved: m.solved, solvePromise: Promise.resolve(m.solved),
      answered: false, assisted: false };
    const quiz = m.mode === 'locked'
      ? Object.assign({ mode: 'locked', lockedTwo: m.lockedTwo, rest: m.rest, parts: m.parts, chosenCard: null }, base)
      : Object.assign({ mode: 'arrange' }, base, emptyArrangeFields());
    rapid.retry = { mistake: m, quiz };
    el('rapidFeedback').classList.add('hidden');
    setPracticeMode(m.mode === 'locked' ? 'locked' : 'arrange');
  }

  // The drills and free play are one screen now, so "view" just records which of the two
  // drill panes is showing; which top-level mode is active lives in practiceMode.
  function setRapidView(view) {
    if (!rapid) return;
    rapid.view = view;
    if (view === 'drill') renderRapidDrill(); else renderRapidMistakes();
  }

  function ensureRapidState() {
    if (!rapid) {
      rapid = rapidNewState();
      renderRapidStats();
      renderRapidMistakes();
    }
    return rapid;
  }

  el('btnRapidNext').addEventListener('click', () => rapidNext());
  el('btnRapidSubmit').addEventListener('click', () => rapidSubmitArrange());
  el('btnRapidEstSubmit').addEventListener('click', () => rapidSubmitEstimate());
  el('btnRapidClear').addEventListener('click', () => {
    const quiz = rapidActiveQuiz();
    if (!quiz || quiz.answered || !rapidUsesArranger(quiz)) return;
    Object.assign(quiz, emptyArrangeFields());
    renderRapidDrill();
  });

  el('rapidAssist').addEventListener('change', () => {
    if (!rapid) return;
    rapid.assist = el('rapidAssist').checked;
    // Turning the assist on mid-hand marks that hand assisted (you're about to see the
    // answer); turning it off can't un-see it, so the hand stays marked for the rest of it.
    const quiz = rapidActiveQuiz();
    if (quiz && rapid.assist) quiz.assisted = true;
    renderRapidDrill();
  });
  RAPID_CATS.forEach((cat) => {
    el('rapidEst' + capitalize(cat)).addEventListener('input', renderRapidEstTotal);
  });

  // Each sort control re-renders only its own screen — renderGame/renderPracticeArranger are
  // each guarded internally against running before that screen has real state, and a hidden
  // screen's buttons can't be clicked, so the right one always fires.
  wireSortControl('gameSortControl', renderGame);
  wireSortControl('practiceSortControl', renderPracticeArranger);
  wireSortControl('rapidSortControl', () => { if (rapid && rapid.view === 'drill') renderRapidDrill(); });

  document.addEventListener('keydown', (ev) => {
    if (!rapid || el('screen-practice').classList.contains('hidden')) return;
    if (practiceMode !== 'arrange' && practiceMode !== 'estimate' && practiceMode !== 'locked') return;
    const quiz = rapidActiveQuiz();
    // Only text entry should swallow the number keys — a focused checkbox (the assist
    // toggle) must not stop 1-7 from placing cards.
    const t = ev.target;
    const typing = !!t && (/^(TEXTAREA|SELECT)$/.test(t.tagName)
      || (t.tagName === 'INPUT' && t.type !== 'checkbox'));

    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (!quiz) return;
      if (quiz.answered) rapidNext(); else rapidSubmit();
      return;
    }
    if (typing || !quiz || quiz.answered) return;

    if (/^[1-9]$/.test(ev.key)) {
      const i = Number(ev.key) - 1;
      if (rapidUsesArranger(quiz)) {
        const tray = rapidTrayCards(quiz);
        if (i < tray.length) {
          ev.preventDefault();
          rapidPlaceFirstOpen(quiz, tray[i]);
          quiz.selected = null;
          renderRapidDrill();
          // Once the split is complete in estimate mode, jump straight to pricing it.
          if (quiz.mode === 'estimate' && rapidArrangeComplete(quiz)) el('rapidEstOne').focus();
        }
      } else if (quiz.mode === 'locked') {
        const choices = sortCards(quiz.rest, cardSortMode);
        if (i < choices.length) { ev.preventDefault(); rapidAnswerLocked(choices[i]); }
      }
      return;
    }
    if (ev.key === 'Backspace' && rapidUsesArranger(quiz) && quiz.placeOrder.length) {
      ev.preventDefault();
      rapidUnplace(quiz, quiz.placeOrder[quiz.placeOrder.length - 1].card);
      renderRapidDrill();
    }
  });

  // Exposed for tests/duel_reveal.test.js. A duel's net swing has to reconcile exactly with
  // the server's own pointsThisHand, and the flourish tiers fire on hands too rare to wait
  // for in a live game, so both need to be checkable without playing thousands of hands.
  window.__revealInternals = {
    buildDuel: (r, oppId) => buildDuel(r, oppId),
    duelsForViewer: (r) => duelsForViewer(r),
    setViewer: (id) => { state.playerId = id; },
    lastResults: () => state.lastResults,
    viewer: () => state.playerId,
    // Render a duel table straight from a payload and push one group's best five, so the
    // highlighting can be checked against the real hands without playing a live game.
    renderDuelTable: (r, oppId) => {
      const duel = buildDuel(r, oppId);
      el('duelStage').classList.remove('hidden');
      buildDuelTable(r, duel, 1, 1);
      return duel;
    },
    revealBoard: (r, oppId, cat, bi) => revealBoard(r, buildDuel(r, oppId), cat, bi),
    flipCategoryUp: (r, oppId, cat) => flipCategoryUp(r, buildDuel(r, oppId), cat),
    DUEL_DOMINANT, MONSTER_CATEGORY
  };

  // Exposed for the equivalence test. The delta tables are an optimization over the plain
  // per-trial scorer below them, so a test has to be able to prove the two agree exactly.
  window.__practiceInternals = {
    newTables, addTrialToTables, evalFromTables, rankPartitionsFromTables,
    evalAssignmentAcrossTrials, scorePartitionsAsync, buildPracticeTrials, allPartitions,
    PRECISION_PRESETS, precision: () => precision()
  };

  // ---------- boot / rejoin ----------
  const params = new URLSearchParams(location.search);
  const joinParam = params.get('join');
  if (joinParam) el('joinCode').value = joinParam.toUpperCase();
  if (joinParam) document.querySelector('.tab-btn[data-tab="join"]').click();

  // A reload goes straight back to your table. The two times it doesn't are when you asked
  // for the menu, or followed a link to a different table; then the way back is a button.
  const saved = loadSession();
  function returnToTable() {
    state.code = saved.code; state.playerId = saved.playerId; state.token = saved.token; state.name = saved.name;
    history.replaceState(null, '', location.pathname);
    hide('landingError');
    connectStream();
  }
  el('btnMenu').addEventListener('click', () => { location.href = location.pathname + '?menu'; });
  if (saved && saved.code && saved.playerId && saved.token) {
    el('seatBannerCode').textContent = saved.code;
    show('seatBanner');
    el('btnReturn').addEventListener('click', returnToTable);
    const elsewhere = params.has('menu') || (joinParam && joinParam.toUpperCase() !== saved.code);
    if (!elsewhere) returnToTable();
  }
})();
