// public/sound.js — the game's voice.
//
// Everything is synthesised at play time; there are no audio files. The point of this
// file over a pile of oscillators is the BUS: every cue runs through one gain, one soft
// limiter and a small room, so cues that overlap duck instead of clipping and a dozen
// different sounds feel like they happen in the same place.
//
// Exposed as window.Sound.
(function () {
  'use strict';

  let ctx = null;
  let bus = null;        // everything dry goes here
  let verbSend = null;   // ...and a little of it here
  let enabled = true;

  function audio() {
    try {
      if (!ctx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return null;
        ctx = new Ctx();
        buildBus();
      }
      // resume() throws outright on an offline context and returns a promise that can
      // reject in a live one before the page has had a user gesture. Either way it must
      // not take the caller down — a sound that cannot play is not an error worth raising.
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        try {
          const p = ctx.resume();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch (e) { /* offline, or not allowed yet */ }
      }
      return ctx;
    } catch (e) {
      return null;
    }
  }

  // A room, made rather than loaded: exponentially decaying noise is a serviceable
  // impulse response and costs nothing to ship.
  function impulse(seconds, decay) {
    const len = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < len; i++) {
        d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
      }
    }
    return buf;
  }

  function buildBus() {
    bus = ctx.createGain();
    bus.gain.value = 0.9;

    // A soft limiter, not an effect: it stops a flurry of cues — a runout landing while a
    // duel resolves — from summing past full scale and crackling.
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -10;
    limiter.knee.value = 12;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.18;

    const verb = ctx.createConvolver();
    verb.buffer = impulse(0.4, 3.2);
    verbSend = ctx.createGain();
    verbSend.gain.value = 0.16;   // a hint of space, not a cathedral

    bus.connect(limiter);
    bus.connect(verbSend);
    verbSend.connect(verb);
    verb.connect(limiter);
    limiter.connect(ctx.destination);
  }

  // --- voices --------------------------------------------------------------------------

  // A pitched note. Two detuned layers rather than one bare oscillator: a lone sine reads
  // as a test tone, a pair a few cents apart reads as an instrument.
  function note(opts) {
    const t0 = opts.at;
    const dur = opts.dur || 0.3;
    const peak = (opts.gain || 0.15) * (opts.scale == null ? 1 : opts.scale);
    const layers = opts.layers || [{ type: 'sine', detune: 0, mix: 1 },
      { type: 'triangle', detune: 7, mix: 0.4 }];

    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(peak, t0 + (opts.attack || 0.012));
    g.gain.exponentialRampToValueAtTime(0.0008, t0 + dur);

    // A gentle low-pass that closes as the note decays — the top end dying first is what
    // makes a sound read as struck rather than switched on.
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(Math.min(16000, (opts.freq || 440) * 7), t0);
    lp.frequency.exponentialRampToValueAtTime(Math.max(400, (opts.freq || 440) * 2.2), t0 + dur);
    lp.Q.value = 0.6;

    layers.forEach((L) => {
      const osc = ctx.createOscillator();
      osc.type = L.type;
      osc.frequency.setValueAtTime(opts.freq, t0);
      if (opts.slideTo) osc.frequency.exponentialRampToValueAtTime(opts.slideTo, t0 + dur);
      osc.detune.value = L.detune;
      const lg = ctx.createGain();
      lg.gain.value = L.mix;
      osc.connect(lg);
      lg.connect(lp);
      osc.start(t0);
      osc.stop(t0 + dur + 0.05);
    });

    lp.connect(g);
    g.connect(bus);
  }

  // Filtered noise: the transient half of anything physical — a card landing, a splat.
  function noise(opts) {
    const t0 = opts.at;
    const dur = opts.dur || 0.08;
    const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;

    const src = ctx.createBufferSource();
    src.buffer = buf;

    const f = ctx.createBiquadFilter();
    f.type = opts.filter || 'bandpass';
    f.frequency.setValueAtTime(opts.freq || 1800, t0);
    if (opts.freqTo) f.frequency.exponentialRampToValueAtTime(opts.freqTo, t0 + dur);
    f.Q.value = opts.q == null ? 1 : opts.q;

    // An optional second stage that caps the top. A bandpass only sheds 6dB an octave, so
    // a burst centred at 1.8kHz still leaks audible energy at 10kHz — which is the
    // difference between a card and a hiss. `cap` cuts that off; `capTo` closes it as the
    // burst decays, the same trick that makes the pitched voice read as struck.
    let tail = f;
    if (opts.cap) {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.Q.value = 0.7;
      lp.frequency.setValueAtTime(opts.cap, t0);
      if (opts.capTo) lp.frequency.exponentialRampToValueAtTime(opts.capTo, t0 + dur);
      f.connect(lp);
      tail = lp;
    }

    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime((opts.gain || 0.1) * (opts.scale == null ? 1 : opts.scale),
      t0 + (opts.attack || 0.002));
    g.gain.exponentialRampToValueAtTime(0.0008, t0 + dur);

    src.connect(f);
    tail.connect(g);
    g.connect(bus);
    src.start(t0);
    src.stop(t0 + dur + 0.02);
  }

  function ready() {
    if (!enabled) return null;
    const c = audio();
    return c ? c.currentTime : null;
  }

  // --- cues ----------------------------------------------------------------------------

  // A card dealt onto felt: two events a few milliseconds apart, not one. The slip off the
  // pack is a brief brightness with no body; the card touching down is a mid-band tick
  // whose top closes immediately. There is deliberately nothing below ~200Hz — a playing
  // card weighs two grams and has no thud in it, and ten of them in a runout used to pile
  // up into a bass pulse. `step` runs 0..1 so a runout gains a little momentum.
  function deal(step) {
    const t = ready(); if (t === null) return;
    const k = step == null ? 0 : step;
    // A few per cent of pitch jitter on top of the ramp: without it ten cards are the same
    // card ten times, which is what made the old runout sound like a machine.
    const j = 1 + (Math.random() - 0.5) * 0.09;
    noise({ at: t, dur: 0.012, freq: (2900 + k * 600) * j, freqTo: 1900, q: 1.3, gain: 0.13,
      filter: 'bandpass', cap: 6000, capTo: 3200, attack: 0.0014 });
    noise({ at: t + 0.009, dur: 0.038, freq: (1800 + k * 550) * j, freqTo: 1000, q: 0.9,
      gain: 0.46, filter: 'bandpass', cap: 4600, capTo: 1800, attack: 0.0022 });
    note({ at: t + 0.009, freq: 330 + k * 70, slideTo: 240, dur: 0.009, gain: 0.062,
      attack: 0.0008, layers: [{ type: 'sine', detune: 0, mix: 1 }] });
  }

  // A hand turning face up: airier and softer than a deal, with no low end — it is paper
  // moving, not landing.
  function flip() {
    const t = ready(); if (t === null) return;
    noise({ at: t, dur: 0.12, freq: 3000, freqTo: 700, q: 0.4, gain: 0.3, filter: 'lowpass' });
  }

  // A hand-group settling. The shape of the sound says the result before the number does.
  //
  // Won lifts, lost drops — one note that moves. A CHOP is deliberately neither: two notes
  // a fifth apart struck together, level, with no slide in them. A single flat low note
  // used to serve for this, which was the problem — it sat in the loser's register with
  // the loser's timbre, so a chopped board felt like a board lost. Two pitches at once is
  // the one thing neither of the other outcomes ever does, so it reads as its own event
  // rather than a quieter version of bad news. `split` — a board each rather than a true
  // tie — strikes that same dyad twice, one per board.
  function settle(outcome, opts) {
    const t = ready(); if (t === null) return;
    const up = outcome > 0, down = outcome < 0;

    if (!up && !down) {
      // A true tie is struck as one chord: the hands were the same, so the two voices are
      // simultaneous. A board each is the same chord rolled — two boards, 35ms apart —
      // which says "two of them" without doubling the cue's length. Repeating the whole
      // hit instead made the commonest nil result the longest sound in the showdown.
      // Rolling the two voices apart makes them overlap near their peaks rather than
      // sharing one attack, so the pair lands ~1.6x louder unless it is scaled back down.
      const split = !!(opts && opts.split);
      const roll = split ? 0.035 : 0;
      const sc = split ? 0.7 : 1;
      note({ at: t, freq: 220, dur: 0.15, gain: 0.138, scale: sc, attack: 0.005 });
      note({ at: t + roll, freq: 329.63, dur: 0.15, gain: 0.138, scale: sc, attack: 0.005 });
      noise({ at: t, dur: 0.03, freq: 1250, q: 0.9, gain: 0.3, cap: 3600, capTo: 1600 });
      return;
    }

    const f = up ? 196 : 146.83;                       // G3 / D3
    note({ at: t, freq: f, slideTo: up ? f * 1.18 : f * 0.86, dur: 0.17,
      gain: 0.24, attack: 0.006 });
    noise({ at: t, dur: 0.035, freq: 950, q: 0.8, gain: 0.34 });
  }

  // The end of a duel. Scaled by margin so a 12-point sweep does not sound like a 1-pointer.
  function duel(net, matchTotal) {
    const t = ready(); if (t === null) return;
    const share = Math.min(1, Math.abs(net) / (matchTotal || 12));
    // A drawn duel is the whole-duel chop, and it borrows the chop's dyad an octave up so
    // the player learns one idea rather than two. It used to be D4 twice — which is the
    // losing cue's second note, played twice.
    if (net === 0) {
      [329.63, 493.88].forEach((f) => {               // E4 + B4
        note({ at: t, freq: f, dur: 0.2, gain: 0.045 });
        note({ at: t + 0.11, freq: f, dur: 0.24, gain: 0.037 });
      });
      return;
    }
    const scale = 0.72 + share * 0.28;
    if (net > 0) {
      [392, 493.88, 587.33].forEach((f, i) =>
        note({ at: t + i * 0.07, freq: f, dur: 0.3, gain: 0.11, scale }));
    } else {
      [349.23, 293.66].forEach((f, i) =>
        note({ at: t + i * 0.09, freq: f, dur: 0.26, gain: 0.105, scale }));
    }
  }

  // Winning the hand. The arpeggio is the one cue that was already here; it keeps its
  // notes and gains the bus, the layering and a margin-aware size.
  function win(share) {
    const t = ready(); if (t === null) return;
    const scale = 0.6 + Math.min(1, share == null ? 0.5 : share) * 0.4;
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) =>
      note({ at: t + i * 0.085, freq: f, dur: 0.38, gain: 0.13, scale }));
  }

  function lose(share) {
    const t = ready(); if (t === null) return;
    const scale = 0.5 + Math.min(1, share == null ? 0.4 : share) * 0.4;
    // A short fall, quiet. Losing a hand should register, not scold.
    [349.23, 311.13, 261.63].forEach((f, i) =>
      note({ at: t + i * 0.1, freq: f, dur: 0.34, gain: 0.1, scale }));
  }

  function homerun() {
    const t = ready(); if (t === null) return;
    [523.25, 659.25, 783.99, 1046.5, 1318.51].forEach((f, i) =>
      note({ at: t + i * 0.075, freq: f, dur: 0.42, gain: 0.14 }));
    note({ at: t, freq: 130.81, dur: 0.9, gain: 0.1,
      layers: [{ type: 'triangle', detune: 0, mix: 1 }] });     // an octave underneath
    note({ at: t + 0.4, freq: 1567.98, dur: 0.6, gain: 0.1,
      layers: [{ type: 'triangle', detune: 4, mix: 1 }] });     // the sparkle on top
  }

  // Wet impact. Low thud for the mass, a noise burst collapsing from bright to dull for
  // the spread, and a short slap in the middle for the skin breaking.
  function splat() {
    const t = ready(); if (t === null) return;
    note({ at: t, freq: 95, slideTo: 42, dur: 0.24, gain: 0.34, attack: 0.002,
      layers: [{ type: 'sine', detune: 0, mix: 1 }] });
    noise({ at: t, dur: 0.32, freq: 3400, freqTo: 240, q: 0.4, gain: 0.3, filter: 'lowpass' });
    noise({ at: t + 0.012, dur: 0.12, freq: 780, q: 1.0, gain: 0.5 });
  }

  // Setting a card into a slot: the same card, placed rather than thrown. Same two-part
  // shape as a deal, a touch lower and softer — you hear it seven times per hand.
  function place() {
    const t = ready(); if (t === null) return;
    const j = 1 + (Math.random() - 0.5) * 0.09;
    noise({ at: t, dur: 0.012, freq: 2500 * j, freqTo: 1700, q: 1.2, gain: 0.068,
      filter: 'bandpass', cap: 5200, capTo: 3000, attack: 0.0016 });
    noise({ at: t + 0.007, dur: 0.030, freq: 1550 * j, freqTo: 950, q: 0.9, gain: 0.265,
      filter: 'bandpass', cap: 4200, capTo: 1700, attack: 0.0022 });
  }

  function lock() {
    const t = ready(); if (t === null) return;
    note({ at: t, freq: 261.63, dur: 0.14, gain: 0.12 });
    note({ at: t + 0.06, freq: 392, dur: 0.2, gain: 0.12 });
  }

  function correct() {
    const t = ready(); if (t === null) return;
    [659.25, 987.77].forEach((f, i) =>
      note({ at: t + i * 0.07, freq: f, dur: 0.24, gain: 0.11 }));
  }

  window.Sound = {
    setEnabled: (on) => { enabled = !!on; },
    isEnabled: () => enabled,
    deal, flip, settle, duel, win, lose, homerun, splat, place, lock, correct,
    // exposed for the offline analysis in tests/sound.test.js
    _voices: { note, noise },
    _attach: (c, b) => { ctx = c; bus = b; }
  };
})();
