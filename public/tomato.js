// public/tomato.js — the tomato.
//
// Drawn rather than drawn-on: there is no image file here. A tomato is modelled as a
// lit sphere and rendered per frame, so it can tumble in three dimensions on the way in,
// squash against the glass, and burst into a splat whose shape is generated fresh each
// time. The whole thing runs on one full-screen canvas with pointer-events disabled.
//
// Exposed as window.Tomato.splat({ seed, fromName }).
(function () {
  'use strict';

  const TAU = Math.PI * 2;

  // --- deterministic noise, so one seed always produces the same tomato -----------------
  function rng(seed) {
    let s = (seed >>> 0) || 1;
    return function () {
      s ^= s << 13; s >>>= 0;
      s ^= s >> 17;
      s ^= s << 5; s >>>= 0;
      return s / 4294967296;
    };
  }

  const lerp = (a, b, t) => a + (b - a) * t;
  const clamp01 = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);
  // easings: the flight accelerates toward you, the aftermath settles
  const easeInCubic = (t) => t * t * t;
  const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
  const easeOutBack = (t) => 1 + 2.2 * Math.pow(t - 1, 3) + 1.4 * Math.pow(t - 1, 2);

  // --- the canvas ------------------------------------------------------------------------
  let canvas = null;
  let ctx = null;
  let dpr = 1;

  function ensureCanvas() {
    if (canvas) return canvas;
    canvas = document.createElement('canvas');
    canvas.className = 'tomato-canvas';
    document.body.appendChild(canvas);
    ctx = canvas.getContext('2d');
    resize();
    window.addEventListener('resize', resize);
    return canvas;
  }

  function resize() {
    if (!canvas) return;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(window.innerWidth * dpr);
    canvas.height = Math.floor(window.innerHeight * dpr);
    canvas.style.width = window.innerWidth + 'px';
    canvas.style.height = window.innerHeight + 'px';
  }

  // --- the fruit --------------------------------------------------------------------------
  // A tomato is not a ball: it is a slightly oblate sphere with vertical lobes, a waxy
  // specular, and a calyx that has to sit on the surface and turn with it. Each of those
  // is a separate pass so the lighting stays consistent as the thing tumbles.
  function drawTomato(g, x, y, radius, spinX, spinY, squash, rand, withShadow) {
    // Pressed flat against the glass it spreads in BOTH directions — it is coming at the
    // camera, so what you see is the contact disc widening, not a fruit squeezed sideways.
    const rx = radius * (1 + squash * 0.3);
    const ry = radius * (1 + squash * 0.16) * 0.94; // tomatoes are a touch wider than tall

    g.save();
    g.translate(x, y);

    // Contact shadow on the glass. Blur is the most expensive thing on this canvas, and
    // in flight the shadow is behind the fruit and invisible anyway — so it is drawn only
    // on impact, and never for the motion-blur ghosts.
    if (withShadow) {
      g.save();
      g.fillStyle = '#000';
      g.globalAlpha = 0.12;
      g.beginPath();
      g.ellipse(radius * 0.1, radius * 0.12, rx * 1.1, ry * 1.1, 0, 0, TAU);
      g.fill();
      g.globalAlpha = 0.18;
      g.beginPath();
      g.ellipse(radius * 0.1, radius * 0.12, rx * 1.03, ry * 1.03, 0, 0, TAU);
      g.fill();
      g.restore();
    }

    // body: diffuse falloff from an upper-left key light
    const lx = -0.42 * rx, ly = -0.46 * ry;
    const body = g.createRadialGradient(lx, ly, radius * 0.06, 0, 0, radius * 1.16);
    body.addColorStop(0.00, '#ff7a63');
    body.addColorStop(0.22, '#f2402f');
    body.addColorStop(0.58, '#d3201c');
    body.addColorStop(0.86, '#9d1113');
    body.addColorStop(1.00, '#5e0a0d');
    g.fillStyle = body;
    g.beginPath();
    g.ellipse(0, 0, rx, ry, 0, 0, TAU);
    g.fill();

    // lobes: the soft vertical creases, swinging with the spin so the form reads as solid
    g.save();
    g.beginPath();
    g.ellipse(0, 0, rx, ry, 0, 0, TAU);
    g.clip();
    g.globalCompositeOperation = 'multiply';
    for (let i = 0; i < 5; i++) {
      const phase = (i / 5) * TAU + spinY;
      const px = Math.sin(phase) * rx * 0.82;
      const depth = Math.cos(phase);           // only creases on the near side read
      if (depth < 0.05) continue;
      g.globalAlpha = 0.16 * depth;
      const crease = g.createLinearGradient(px - rx * 0.16, 0, px + rx * 0.16, 0);
      crease.addColorStop(0, 'rgba(255,255,255,0)');
      crease.addColorStop(0.5, 'rgba(96,8,10,1)');
      crease.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = crease;
      g.beginPath();
      g.ellipse(px, 0, rx * 0.17, ry * 0.99, 0, 0, TAU);
      g.fill();
    }
    g.restore();

    // rim light: a cool bounce along the lower-right edge, which is what sells roundness
    g.save();
    g.beginPath();
    g.ellipse(0, 0, rx, ry, 0, 0, TAU);
    g.clip();
    const rim = g.createRadialGradient(rx * 0.46, ry * 0.5, radius * 0.1, rx * 0.3, ry * 0.34, radius * 1.25);
    rim.addColorStop(0, 'rgba(255,150,120,0.5)');
    rim.addColorStop(0.55, 'rgba(255,120,90,0.09)');
    rim.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = rim;
    g.fillRect(-rx, -ry, rx * 2, ry * 2);
    g.restore();

    // specular: a waxy, slightly stretched highlight that drifts as it turns
    g.save();
    g.globalCompositeOperation = 'screen';
    const hx = lx + Math.sin(spinY) * radius * 0.05;
    const hy = ly + Math.sin(spinX) * radius * 0.04;
    const spec = g.createRadialGradient(hx, hy, 0, hx, hy, radius * 0.5);
    spec.addColorStop(0, 'rgba(255,255,255,0.92)');
    spec.addColorStop(0.35, 'rgba(255,228,214,0.3)');
    spec.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = spec;
    g.beginPath();
    g.ellipse(hx, hy, radius * 0.34, radius * 0.24, -0.5 + spinY * 0.1, 0, TAU);
    g.fill();
    // a second, tighter glint
    g.globalAlpha = 0.75;
    g.beginPath();
    g.ellipse(hx - radius * 0.1, hy - radius * 0.1, radius * 0.1, radius * 0.07, -0.5, 0, TAU);
    g.fillStyle = 'rgba(255,255,255,0.95)';
    g.fill();
    g.restore();

    drawCalyx(g, rx, ry, radius, spinX, spinY);
    g.restore();
  }

  // The star of leaves and the little stem. It sits ON the sphere, so its position is a
  // projection of a point on the surface — that is what makes the tumble look like a solid
  // object turning rather than a sprite spinning.
  function drawCalyx(g, rx, ry, radius, spinX, spinY) {
    const nz = Math.cos(spinX);                 // how much the calyx faces us
    if (nz <= -0.2) return;                     // turned away — hidden behind the fruit
    const cx = Math.sin(spinY) * rx * 0.1;
    const cy = -Math.cos(spinX) * ry * 0.74;
    const squish = clamp01(Math.abs(nz));       // foreshortening as it rolls away

    g.save();
    g.translate(cx, cy);
    g.scale(1, Math.max(0.18, squish));
    g.globalAlpha = clamp01((nz + 0.2) / 0.5);

    const leafL = radius * 0.46;
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * TAU + spinY * 0.6;
      g.save();
      g.rotate(a);
      const grad = g.createLinearGradient(0, 0, 0, -leafL);
      grad.addColorStop(0, '#2f6b1f');
      grad.addColorStop(0.6, '#3f8a27');
      grad.addColorStop(1, '#1f4a15');
      g.fillStyle = grad;
      g.beginPath();
      g.moveTo(0, 0);
      g.quadraticCurveTo(leafL * 0.34, -leafL * 0.42, 0, -leafL);
      g.quadraticCurveTo(-leafL * 0.34, -leafL * 0.42, 0, 0);
      g.fill();
      g.restore();
    }
    // stem
    g.fillStyle = '#3c6b22';
    g.beginPath();
    g.ellipse(0, 0, radius * 0.1, radius * 0.1, 0, 0, TAU);
    g.fill();
    g.fillStyle = 'rgba(255,255,255,0.18)';
    g.beginPath();
    g.ellipse(-radius * 0.03, -radius * 0.03, radius * 0.05, radius * 0.04, 0, 0, TAU);
    g.fill();
    g.restore();
  }

  // --- the splat ---------------------------------------------------------------------------
  // Generated from the seed. The shapes matter more than the shading here: a splat is
  // recognisable by its silhouette, so the outline carries two octaves of noise plus the
  // occasional thin filament flicked out past the rim, rather than an even scallop.
  function noisyRing(rand, radius, lobes, rough, spikeChance) {
    const pts = [];
    const p1 = rand() * 6.28, p2 = rand() * 6.28, p3 = rand() * 6.28;
    for (let i = 0; i < lobes; i++) {
      const a = (i / lobes) * TAU;
      let r = 1
        + Math.sin(a * 2 + p1) * 0.17 * rough
        + Math.sin(a * 5 + p2) * 0.1 * rough
        + Math.sin(a * 11 + p3) * 0.05 * rough
        + (rand() - 0.5) * 0.12 * rough;
      // every so often the rim throws a finger of pulp outward — kept short, because a
      // long one stops reading as splatter and starts reading as a starfish arm
      if (rand() < spikeChance) r *= 1.12 + rand() * 0.2;
      pts.push({ a, r: radius * Math.max(0.42, r) });
    }
    return pts;
  }

  function buildSplat(rand, radius, dirX, dirY) {
    const travel = Math.atan2(dirY, dirX);
    const core = noisyRing(rand, radius, 26, 1, 0.055).map((p) => {
      // stretched along the direction it was travelling, so it reads as thrown not dropped
      const stretch = 1 + 0.22 * Math.max(0, Math.cos(p.a - travel));
      return { a: p.a, r: p.r * stretch };
    });

    const blobs = [];
    const n = 16 + Math.floor(rand() * 10);
    for (let i = 0; i < n; i++) {
      const a = rand() * TAU;
      const bias = 0.5 + 0.5 * Math.cos(a - travel);
      // Spatter thins out with distance; scattering evenly put every droplet on the same
      // ring, which is the one thing real spatter never does. Cubed random clusters them
      // near the impact, and the occasional outlier is thrown much further.
      const u = Math.pow(rand(), 3);
      const far = rand() < 0.14 ? 1.5 + rand() * 1.1 : 1;
      const dist = radius * (0.9 + u * 1.9) * (0.6 + bias * 0.7) * far;
      // and the far ones are the small ones
      const br = radius * (0.035 + Math.pow(rand(), 1.8) * 0.12) / Math.sqrt(far);
      blobs.push({
        x: Math.cos(a) * dist,
        y: Math.sin(a) * dist,
        r: br,
        // Flung droplets are near-round and irregular. Squashing them along their escape
        // angle turned every one into a petal and the whole thing into a flower.
        ring: noisyRing(rand, br, 10, 0.55, 0),
        rot: rand() * TAU,
        squash: 0.84 + rand() * 0.16,
        delay: rand() * 0.18
      });
    }

    // Tapered flicks, curving slightly as they go — the arc is what stops them reading
    // as spokes on a wheel.
    const streaks = [];
    for (let i = 0; i < 8 + Math.floor(rand() * 6); i++) {
      const a = rand() * TAU;
      const bias = 0.45 + 0.55 * Math.max(0, Math.cos(a - travel));
      streaks.push({
        a,
        len: radius * (0.45 + rand() * 1.15) * bias,
        w: radius * (0.035 + rand() * 0.055),
        curve: (rand() - 0.5) * 0.9,
        tipR: radius * (0.018 + rand() * 0.04),
        delay: rand() * 0.12
      });
    }

    const seeds = [];
    for (let i = 0; i < 16 + Math.floor(rand() * 12); i++) {
      const a = rand() * TAU;
      const d = radius * Math.sqrt(rand()) * 0.9;
      seeds.push({ x: Math.cos(a) * d, y: Math.sin(a) * d, r: radius * (0.012 + rand() * 0.026),
        rot: rand() * TAU, alpha: 0.28 + rand() * 0.5 });
    }

    const drips = [];
    for (let i = 0; i < 7 + Math.floor(rand() * 5); i++) {
      const a = (rand() - 0.5) * 1.6 + Math.PI / 2;
      drips.push({
        x: Math.cos(a) * radius * (0.28 + rand() * 0.66),
        y: Math.sin(a) * radius * (0.24 + rand() * 0.52),
        w: radius * (0.04 + rand() * 0.075),
        len: radius * (0.55 + rand() * 2.1),
        drift: (rand() - 0.5) * radius * 0.2,
        speed: 0.75 + rand() * 0.9,
        // the pulp settles for a beat, then the heaviest runs start — but soon enough
        // that they are actually running while anyone is still looking
        delay: 0.2 + rand() * 0.5
      });
    }
    return { core, blobs, streaks, seeds, drips, travel };
  }

  // A closed Catmull-Rom through the ring, which keeps the sharp filaments sharp instead
  // of rounding them away the way a plain quadratic chain does.
  function ringPath(g, pts, scale) {
    const n = pts.length;
    const P = (i) => {
      const p = pts[((i % n) + n) % n];
      return { x: Math.cos(p.a) * p.r * scale, y: Math.sin(p.a) * p.r * scale };
    };
    g.beginPath();
    const s0 = P(0);
    g.moveTo(s0.x, s0.y);
    for (let i = 0; i < n; i++) {
      const p0 = P(i - 1), p1 = P(i), p2 = P(i + 1), p3 = P(i + 2);
      g.bezierCurveTo(
        p1.x + (p2.x - p0.x) / 6, p1.y + (p2.y - p0.y) / 6,
        p2.x - (p3.x - p1.x) / 6, p2.y - (p3.y - p1.y) / 6,
        p2.x, p2.y
      );
    }
    g.closePath();
  }

  function pulpFill(g, radius) {
    const pulp = g.createRadialGradient(-radius * 0.26, -radius * 0.3, radius * 0.04, 0, 0, radius * 1.2);
    pulp.addColorStop(0.00, '#e0402e');
    pulp.addColorStop(0.34, '#c21f1c');
    pulp.addColorStop(0.72, '#991216');
    pulp.addColorStop(1.00, '#6d0a11');
    return pulp;
  }

  // Drips keep running long after the rest has settled, so they are drawn live every
  // frame while the static pulp behind them is painted once and blitted. Canvas blur is
  // by far the most expensive thing here, and the static layer uses five of them.
  function drawDrips(g, splat, radius, t) {
    const pulp = pulpFill(g, radius);
    g.fillStyle = pulp;
    splat.drips.forEach((d) => {
      const dt = clamp01((t - d.delay) / 1.25) * d.speed;
      if (dt <= 0) return;
      const len = d.len * easeOutCubic(clamp01(dt));
      const bead = d.w * (0.9 + 0.7 * clamp01(dt));
      g.beginPath();
      // wide where it leaves the pulp, narrowing as it runs
      g.moveTo(d.x - d.w, d.y);
      g.bezierCurveTo(
        d.x - d.w * 0.9, d.y + len * 0.5,
        d.x + d.drift - bead * 0.95, d.y + len * 0.75,
        d.x + d.drift - bead * 0.6, d.y + len);
      g.lineTo(d.x + d.drift + bead * 0.6, d.y + len);
      g.bezierCurveTo(
        d.x + d.drift + bead * 0.95, d.y + len * 0.75,
        d.x + d.w * 0.9, d.y + len * 0.5,
        d.x + d.w, d.y);
      g.closePath();
      g.fill();
      g.beginPath();
      g.ellipse(d.x + d.drift, d.y + len, bead, bead * 1.15, 0, 0, TAU);
      g.fill();
    });
  }

  // Everything that stops moving: core, flicks, satellites, seeds, rim, sheen. Drawn
  // around the origin so it can be cached and blitted.
  function drawSplatStatic(g, splat, radius, t) {
    const grow = easeOutBack(clamp01(t / 0.24));
    const pulp = pulpFill(g, radius);

    // contact shadow — it is sitting on the glass, a few millimetres from your eye.
    // Two offset fills at low alpha instead of one blurred one: canvas blur is by far the
    // most expensive operation available here, and under an opaque splat nobody can tell.
    g.save();
    g.fillStyle = '#2a0205';
    g.translate(radius * 0.03, radius * 0.05);
    g.globalAlpha = 0.16;
    ringPath(g, splat.core, grow * 1.06);
    g.fill();
    g.globalAlpha = 0.22;
    ringPath(g, splat.core, grow * 1.03);
    g.fill();
    g.restore();

    // flicks: tapered, curved, round-tipped
    splat.streaks.forEach((st) => {
      const sp = clamp01((t - st.delay) / 0.34);
      if (sp <= 0) return;
      const l = st.len * easeOutCubic(sp);
      g.save();
      g.rotate(st.a);
      g.fillStyle = pulp;
      const cy = st.curve * l * 0.35;
      g.beginPath();
      g.moveTo(0, -st.w);
      g.quadraticCurveTo(l * 0.55, cy - st.w * 0.42, l, cy - st.tipR);
      g.arc(l, cy, st.tipR, -Math.PI / 2, Math.PI / 2);
      g.quadraticCurveTo(l * 0.55, cy + st.w * 0.42, 0, st.w);
      g.closePath();
      g.fill();
      g.restore();
    });

    // a thin translucent skirt — pulp thins where it stopped, so a hard edge all the way
    // round is the giveaway that something was stamped on
    g.save();
    g.fillStyle = pulp;
    g.globalAlpha = 0.16;
    ringPath(g, splat.core, grow * 1.04);
    g.fill();
    g.globalAlpha = 0.3;
    ringPath(g, splat.core, grow * 1.018);
    g.fill();
    g.restore();

    g.fillStyle = pulp;
    ringPath(g, splat.core, grow);
    g.fill();

    // satellites, each a bead with its own shading
    splat.blobs.forEach((b) => {
      const bt = clamp01((t - b.delay) / 0.32);
      if (bt <= 0) return;
      const sc = easeOutBack(bt);
      g.save();
      g.translate(b.x * sc, b.y * sc);
      g.rotate(b.rot);
      g.scale(1, b.squash);
      // Its own gradient. Filling these from the core's gradient handed every droplet the
      // same bright centre colour, so they read as flat stickers rather than beads.
      const bead = g.createRadialGradient(-b.r * 0.3, -b.r * 0.35, 0, 0, 0, b.r * 1.25);
      bead.addColorStop(0, '#ef4a35');
      bead.addColorStop(0.55, '#c92420');
      bead.addColorStop(1, '#8c0e14');
      g.fillStyle = bead;
      ringPath(g, b.ring, sc);
      g.fill();
      g.globalCompositeOperation = 'screen';
      g.globalAlpha = 0.45;
      g.fillStyle = 'rgba(255,240,235,0.9)';
      g.beginPath();
      g.ellipse(-b.r * 0.32, -b.r * 0.38, b.r * 0.26 * sc, b.r * 0.18 * sc, -0.5, 0, TAU);
      g.fill();
      g.restore();
    });

    // inside the core: seeds, pale flesh, and a darker wet rim
    g.save();
    ringPath(g, splat.core, grow);
    g.clip();

    g.fillStyle = '#ffdcae';
    splat.seeds.forEach((sd) => {
      g.save();
      g.globalAlpha = sd.alpha;
      g.translate(sd.x, sd.y);
      g.rotate(sd.rot);
      g.beginPath();
      g.ellipse(0, 0, sd.r * 1.6, sd.r, 0, 0, TAU);
      g.fill();
      g.restore();
    });

    g.globalAlpha = 0.2;
    const flesh = g.createRadialGradient(radius * 0.12, radius * 0.06, 0, 0, 0, radius * 0.85);
    flesh.addColorStop(0, '#ff9f7c');
    flesh.addColorStop(1, 'rgba(255,159,124,0)');
    g.fillStyle = flesh;
    g.fillRect(-radius * 1.5, -radius * 1.5, radius * 3, radius * 3);

    // Two passes at the rim: a wide soft band of shadow just inside it, then a tighter
    // dark line on the edge. One pass alone either disappeared or looked drawn on.
    // A stack of widening strokes at falling alpha reads as a soft band for a fraction of
    // the cost of blurring one.
    g.strokeStyle = 'rgba(88,5,12,0.5)';
    [[0.30, 0.18], [0.20, 0.3], [0.12, 0.42]].forEach(([w, a]) => {
      g.globalAlpha = a;
      g.lineWidth = radius * w;
      ringPath(g, splat.core, grow);
      g.stroke();
    });
    g.globalAlpha = 0.8;
    g.lineWidth = radius * 0.05;
    g.strokeStyle = 'rgba(70,3,10,0.75)';
    ringPath(g, splat.core, grow);
    g.stroke();
    g.restore();

    // wet: a broad sheen plus a couple of glints, which is what reads as "on glass"
    g.save();
    ringPath(g, splat.core, grow);
    g.clip();
    g.globalCompositeOperation = 'screen';
    g.globalAlpha = 0.42;
    const gloss = g.createLinearGradient(-radius * 0.9, -radius * 0.9, radius * 0.4, radius * 0.5);
    gloss.addColorStop(0, 'rgba(255,245,235,0.62)');
    gloss.addColorStop(0.38, 'rgba(255,220,210,0.06)');
    gloss.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gloss;
    g.fillRect(-radius * 1.5, -radius * 1.5, radius * 3, radius * 3);
    g.fillStyle = 'rgba(255,255,255,0.8)';
    g.beginPath();
    g.ellipse(-radius * 0.3, -radius * 0.34, radius * 0.2, radius * 0.085, -0.62, 0, TAU);
    g.fill();
    g.globalAlpha = 0.25;
    g.beginPath();
    g.ellipse(radius * 0.12, radius * 0.3, radius * 0.1, radius * 0.045, -0.3, 0, TAU);
    g.fill();
    g.restore();
  }

  // Once the pulp has finished spreading, bake the static layer into an offscreen canvas.
  // After that a frame costs one blit instead of five blurred passes.
  const CACHE_AFTER = 0.62;   // seconds of splat time
  function cacheStatic(shot, radius) {
    const pad = radius * 3.4;
    const size = Math.ceil(pad * 2 * dpr);
    const off = document.createElement('canvas');
    off.width = size;
    off.height = size;
    const og = off.getContext('2d');
    og.setTransform(dpr, 0, 0, dpr, 0, 0);
    og.translate(pad, pad);
    drawSplatStatic(og, shot.splat, radius, 1);
    shot.cache = off;
    shot.cachePad = pad;
  }

  // Baking is a one-off cost but a big one, and bots throw in a volley — three splats
  // reaching the cache point on the same frame stalled for over a second. One per frame.
  let bakedThisFrame = false;

  function drawSplat(g, x, y, shot, radius, t, fade) {
    g.save();
    g.globalAlpha = fade;
    g.translate(x, y);
    drawDrips(g, shot.splat, radius, t);
    if (t >= CACHE_AFTER && (shot.cache || !bakedThisFrame)) {
      if (!shot.cache) { cacheStatic(shot, radius); bakedThisFrame = true; }
      const pad = shot.cachePad;
      g.drawImage(shot.cache, -pad, -pad, pad * 2, pad * 2);
    } else {
      drawSplatStatic(g, shot.splat, radius, t);
    }
    g.restore();
  }

  // --- orchestration -------------------------------------------------------------------------
  const live = [];
  let running = false;
  let reduced = false;
  try {
    reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch (e) { /* older browsers just get the full thing */ }

  function splat(opts) {
    opts = opts || {};
    ensureCanvas();
    const rand = rng(opts.seed || Math.floor(Math.random() * 1e9));
    const W = window.innerWidth, H = window.innerHeight;

    // comes in from an edge, toward a point a little off-centre
    const edge = Math.floor(rand() * 4);
    const from = edge === 0 ? { x: rand() * W, y: -H * 0.25 }
      : edge === 1 ? { x: W * 1.25, y: rand() * H }
        : edge === 2 ? { x: rand() * W, y: H * 1.25 }
          : { x: -W * 0.25, y: rand() * H };
    const to = { x: W * (0.3 + rand() * 0.4), y: H * (0.3 + rand() * 0.35) };
    const radius = Math.max(96, Math.min(W, H) * (0.17 + rand() * 0.06));

    const shot = {
      rand, from, to, radius,
      spin: rand() * TAU,
      spinRate: 2.4 + rand() * 2.6,
      tilt: (rand() - 0.5) * 2,
      flight: reduced ? 0.001 : 680,
      born: performance.now(),
      splat: null,
      label: opts.fromName || null
    };
    shot.splat = buildSplat(rand, radius * 1.04,
      to.x - from.x, to.y - from.y);
    live.push(shot);
    if (live.length > 4) live.shift();
    if (!running) { running = true; requestAnimationFrame(frame); }
    if (!reduced) shake();
    return shot;
  }

  // The window flinches. Kept short and small — the point is the impact, not nausea.
  function shake() {
    const app = document.getElementById('app') || document.body;
    app.classList.remove('tomato-shake');
    void app.offsetWidth;
    app.classList.add('tomato-shake');
    setTimeout(() => app.classList.remove('tomato-shake'), 620);
  }

  const SPLAT_HOLD = 2600;
  const SPLAT_FADE = 1500;

  function frame(now) {
    const g = ctx;
    bakedThisFrame = false;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, window.innerWidth, window.innerHeight);

    for (let i = live.length - 1; i >= 0; i--) {
      const s = live[i];
      const age = now - s.born;

      if (age < s.flight) {
        // --- flight: tumbling in from off-screen, growing as it closes
        const t = clamp01(age / s.flight);
        // readable the whole way in: most of the growth is spread across the flight, with
        // only the last stretch rushing. A pure ease-in left it a speck for half the throw.
        const e = 0.35 * t + 0.65 * easeInCubic(t);
        const path = (u) => ({
          x: lerp(s.from.x, s.to.x, 0.35 * u + 0.65 * easeInCubic(u)),
          y: lerp(s.from.y, s.to.y, 0.35 * u + 0.65 * easeInCubic(u)) - Math.sin(u * Math.PI) * 54
        });
        const here = path(t);
        const r = lerp(s.radius * 0.26, s.radius, e);
        const spinY = s.spin + t * s.spinRate * TAU;
        const spinX = s.tilt + t * s.spinRate * 0.6 * TAU;

        // Motion blur: ghosts strung back along the path, scaled to where they were. The
        // trail is what tells you how fast it is coming, so it needs to show — but a ghost
        // at 20% alpha does not need lobes, rim light, specular or a calyx. Rendering the
        // full fruit six times a frame was most of the cost of a throw.
        for (let k = 5; k >= 1; k--) {
          const bt = t - k * 0.028;
          if (bt <= 0) continue;
          const bp = path(bt);
          const be = 0.35 * bt + 0.65 * easeInCubic(bt);
          const br = lerp(s.radius * 0.26, s.radius, be);
          g.save();
          g.globalAlpha = 0.3 * (6 - k) / 5 * Math.min(1, t * 2.5);
          const ghost = g.createRadialGradient(
            bp.x - br * 0.4, bp.y - br * 0.42, br * 0.05, bp.x, bp.y, br * 1.1);
          ghost.addColorStop(0, '#f0533c');
          ghost.addColorStop(0.55, '#cf2420');
          ghost.addColorStop(1, '#790d11');
          g.fillStyle = ghost;
          g.beginPath();
          g.ellipse(bp.x, bp.y, br, br * 0.94, 0, 0, TAU);
          g.fill();
          g.restore();
        }
        drawTomato(g, here.x, here.y, r, spinX, spinY, 0, s.rand, false);
      } else {
        const after = age - s.flight;
        // --- impact: it keeps coming at you for a beat, flattening against the glass,
        // with a shock ring thrown off the contact point before the skin gives.
        const SQUASH = reduced ? 0 : 110;
        if (after < SQUASH) {
          const q = after / SQUASH;
          const e = easeOutCubic(q);
          g.save();
          g.globalAlpha = 0.5 * (1 - q);
          g.strokeStyle = '#ff8c6b';
          g.lineWidth = s.radius * 0.07 * (1 - q);
          g.beginPath();
          g.ellipse(s.to.x, s.to.y, s.radius * (1 + e * 0.75), s.radius * (1 + e * 0.75) * 0.9, 0, 0, TAU);
          g.stroke();
          g.restore();
          drawTomato(g, s.to.x, s.to.y, s.radius * (1 + e * 0.16), s.spin, s.tilt, e, s.rand, true);
          continue;
        }
        const st = (after - SQUASH) / 1000;
        const held = after - SQUASH - SPLAT_HOLD;
        const fade = held <= 0 ? 1 : 1 - clamp01(held / SPLAT_FADE);
        if (fade <= 0) { live.splice(i, 1); continue; }
        drawSplat(g, s.to.x, s.to.y, s, s.radius * 1.04, st, fade);
      }
    }

    if (live.length) requestAnimationFrame(frame);
    else { running = false; g.clearRect(0, 0, window.innerWidth, window.innerHeight); }
  }

  window.Tomato = { splat };
})();
