# Taiwanese Poker

Real-time multiplayer web app for the "Taiwanese" poker variant: 7 cards split into a 1-card, 2-card, and 4-card PLO hand, run against two 5-card boards, scored head-to-head against every other player at the table.

No external dependencies — it's built entirely on Node's built-in `http` module (no npm install required), which also makes it trivial to deploy anywhere that runs Node.

## Rules implemented

- Each player gets 7 cards and splits them into a **1-card hand**, a **2-card hand**, and a **4-card hand**, using all 7 cards.
- Two independent 5-card boards ("Board A" and "Board B") are dealt.
- Each hand combines with each board to make the best possible 5-card poker hand:
  - **1-card hand**: best 5 of your 1 card + the 5-card board (you can even "play the board" if it's already better without your card).
  - **2-card hand**: best 5 of your 2 cards + the 5-card board, hold'em style — any combination of 0, 1, or 2 of your cards.
  - **4-card hand**: standard PLO/Omaha construction — you must use **exactly 2** of your 4 cards plus **exactly 3** board cards.
- Every player is compared against every other player, per board, per hand type. Winning the 1-card comparison is worth **1 point**, the 2-card comparison **2 points**, the 4-card (PLO) comparison **3 points** — each is scored separately on both boards, so max swing per opponent per hand is 12 points.
- An exact tie is a **push** — no points change hands for that comparison.
- Scoring is zero-sum: add up your result against every other player at the table.

If your house rules differ (e.g. you use a scoop bonus, or suits break exact ties instead of pushing), the scoring logic all lives in `lib/game.js` and `lib/poker.js` — see "Customizing the rules" below.

### Homerun scoring

Homerun scoring is a permanent part of the base rules, not an option anyone picks: if you beat a given opponent in **all 6 comparisons** against them — all 3 hand categories, on **both** boards, with no ties anywhere — the entire match total against that opponent doubles: 12 points becomes 24 (or −24 if they sweep you instead). Sweeping just one board isn't enough on its own; anything short of the full 6-for-6 sweep scores normally, with no bonus. The results screen shows a banner and a badge on any player who hits one. There's no way to turn it off — it applies to every hand, in every room, and in Practice Mode (see below).

Note: `experiments/solve/` (below) was researched under an earlier, per-board version of this rule (sweep one board, double that board's 6 points). The homerun-vs-standard strategy notes there are illustrative of the general effect — reinforcing the 1-card slot instead of dumping your weakest card there — but haven't been re-run against the current full-match-sweep definition; treat those specific numbers as approximate if you want to lean on them precisely.

## Running it locally

Requires Node.js 18+ (no other dependencies).

```bash
node server.js
```

Then open `http://localhost:3000` in a browser. Open it in a couple more tabs (or have friends on the same network hit `http://<your-local-ip>:3000`) to test a multiplayer game.

Run the sanity test suite any time with:

```bash
node tests/poker.test.js          # dependency-free: evaluator + scoring engine
node tests/eval5i.test.js         # dependency-free: all 2,598,960 hands, both evaluators
node tests/bot.test.js            # dependency-free: GTO bot split quality
node tests/bots_api.test.js       # dependency-free: bot seats over real HTTP + SSE
node tests/tomato_api.test.js     # dependency-free: who may throw a tomato, at whom, how often
node tests/ready_api.test.js      # dependency-free: the ready check, who is dealt in and who sits out
node tests/table_ui.test.js       # reloading, touch, dark mode, ready check, tomato limit (Chromium)
node tests/sound.test.js          # renders every cue offline and measures it (Chromium)
node tests/duel_reveal.test.js    # slow showdown: duel maths + flourish tiers (Chromium)
node tests/ui_coherence.test.js   # design tokens, one segmented control, focus, affordances
node tests/practice_ui.test.js    # drives the practice drills in real Chromium (needs playwright)
node tests/precision_ui.test.js   # EV precision presets + delta-table equivalence (Chromium)
node tests/lobby_bots_ui.test.js  # drives the lobby bot controls in Chromium (needs playwright)
```

That's 458 assertions across the thirteen suites. The first six have no dependencies at all
(`bots_api.test.js` starts its own server and plays a full hand against bots over real HTTP).
The seven browser tests need `playwright` with a Chromium available and also start/stop their own
server; if playwright isn't installed they skip themselves rather than failing.

## How the game works

1. One player creates a room (picks a max player count, 2–4, and optionally some GTO bots to fill seats) and gets a 4-character room code plus a shareable link.
2. Others join with that code from the landing page's "Join Room" tab.
3. Once at least 2 seats are filled — humans, bots, or a mix — the host clicks **Start Game** and everyone is privately dealt 7 cards.
4. Each player clicks a card to select it, then clicks the hand box to place it there (click a placed card to send it back). On a touch screen one tap places the card; tap a hand first to choose where the next ones go. **Lock Hand** becomes available once every card is assigned.
5. Once everyone has locked, both boards are revealed automatically along with every comparison, points for the hand (homerun scoring always included), and a running scoreboard. You choose how that reveal is paced — see **Showdown pace** below.
6. With one or two people at the table, the host clicks **Deal Next Hand**. With three or more, the next hand starts on a **ready check** (below). Cumulative scores persist for the room's session.

### The ready check

With three or more people (bots don't count), everyone gets a **Ready for next hand** box on
the results page. It appears 10 seconds after the results do, so the showdown gets watched
first, and floats at the bottom of the screen so the table doesn't move when it arrives. The
first tick starts a 10-second clock for the others:

- If everyone ticks, the hand starts right away.
- If the clock runs out, it starts with whoever ticked. The rest sit out that one hand: no
  cards, no points either way, still on the scoreboard, and asked again after it.
- If only one person has ticked and there are no bots, the table waits for a second.

Someone who drops off for a moment still gets the full countdown. Someone offline longer than
that isn't waited for, and a tick from a player who has since left doesn't get dealt a hand
nobody will play.

**Auto-ready** ticks the box for you every hand, once your own showdown has finished. If
somebody else's clock runs out before that, you are dealt in anyway. It stays on for as long
as you keep the seat, reloads included; unticking Ready by hand turns it off. It never deals in
someone who is offline.

Both lengths are in `server.js`: `READY_DELAY_MS` before the option appears, `READY_MS` for the
countdown.

### Leaving and coming back

A reload returns you straight to your table, in whatever state it is in: the lobby, your hand
with the cards you had already placed, or the finished result. **Menu** in the header goes to
the front page without giving up your seat, and the front page then offers **Return to table**.
A seat is only forgotten when the server confirms the table is gone, or when you create or join
another.

Rooms and scores live in server memory only — restarting the server clears everything. That's fine for a casual game night; see below if you want persistence.

Cards render with a **4-color deck** (♠ black, ♥ red, ♦ blue, ♣ green) so all four suits are easy to tell apart at a glance — colors are defined in `public/style.css` (`--suit-spade`/`--suit-heart`/`--suit-diamond`/`--suit-club`) if you'd rather use the traditional red/black 2-color scheme.

### When something is revealed one card at a time

A reveal animates in sequence to say *this happened in sequence*. Both paces used to break
that promise: every player's locked hand arrived on screen seat by seat, what each of them
made trickled out hand by hand, and in slow mode your own arranged hand was dealt back to
you a card at a time. None of that is a sequence — those hands were committed before the
hand ended and arrive in a single payload — so the animation was dramatising something that
never happened.

Sequence is now reserved for the things that genuinely are one:

| shown one at a time | shown all at once |
|---|---|
| a board running out, card by card | every player's hole cards, which were locked in already |
| the two runouts, A then B | what each player made once a board is down — decided the instant the last card lands |
| comparisons being settled, group by group | a hand turning face up, which turns as one hand |

`tests/duel_reveal.test.js` pins the distinction: it asserts a group turns over whole — all
four cards of a PLO hand at once, where a stagger would be most visible — while the runout
in the opening sweat still deals a card at a time.

### Showdown pace: Fast or Slow

Once everyone has locked, the results screen replays the hand to you. A **Reveal: Fast /
Slow** control in the results header picks how.

This is a *local* preference, not a room setting. The full results payload is already
broadcast to everyone the moment the hand ends — nothing is hidden, and the client is only
choosing how to show what it already has — so two players at the same table can watch the
same hand at different speeds without desyncing anything. The host's **Deal Next Hand**
still moves the whole table on together, exactly as before. Your choice is remembered
(`localStorage`) across hands and sessions, and switching mid-showdown replays the hand you
are already looking at rather than waiting for the next one.

**Fast and Slow are the same showdown at different speeds** — the same felt, the same duels,
the same order, scaled by one number (`REVEAL_SPEEDS`). Fast used to be a wholly separate
board-by-board reveal, which meant two implementations of "show the player what happened":
two things to keep in step, and two chances for the game to explain itself differently to
two people at the same table. A hand runs about 13 seconds on Fast and about 34 on Slow.

**Slow** reorganizes the same information around the thing the fast reveal blurs. Scoring
in this game is pairwise: you play a separate 6-comparison match against each opponent (3
hands × 2 boards), and your score for the hand is just the sum of those matches. Slow mode
shows exactly that, as a showdown on a table rather than a page of numbers.

One duel is on screen at a time and the next one **replaces** it, so nothing scrolls and
there is only ever one thing to look at.

It opens with a sweat rather than a verdict. Your own hand is simply on the table, face up
and already arranged — it was locked in before the hand ended, so it isn't dealt to you
again. What hasn't happened yet is the runouts, and those come out a card at a time. Only
once both boards are down does it cut to the duels.

The table is laid out the way you'd sit at it: your opponent across from you, **one copy
of each runout** down the middle the way a real table has one board, and your own hand in
front. The felt is a fixed stage — every card, made-hand line and verdict has its space
reserved before it arrives, so the surface never resizes while a hand plays out.

Each hand-group is then turned over in turn, one runout at a time:

1. The **1-card hands turn over**, both players at once.
2. **Board A is compared.** The dealer pushes the **winner's** five forward — their cards
   in the board, and their own hole cards, lifted together and lit — while everything that
   didn't play dims back and the losing hand stays flat. On a board of `A♦7♥7♣K♠2♦`, if the
   winner holds `A♥Q♠`, their `A♦7♥7♣K♠` and their `A♥` rise; the queen stays put. Both
   players' hands are named underneath: `A Two Pair` against `A Pair`.
3. **Board B, half a second later** — same again on the second runout. Comparing both at
   once gave you two results in the same instant and no sense of which came from where.
4. The group settles: the winner's hand stays up and lit, the loser's **turns back over and
   dims**, and on a chop **both** turn down.
5. The tally updates, and the **2-card** hands turn over. Then the **4-card PLO** hands.
6. A verdict for the duel, a flourish if it was big, and on to the next opponent.

The five pushed forward come straight out of the results payload
(`evals[player][group][board].cards`), so the highlight is the hand the server actually
scored, not a second guess at it. Each comparison also holds a full second longer than the
cards need to turn, which is the difference between seeing that you won and seeing *why*.

The running tally is a single number — what the duel is worth to **you** so far, `+5`
rather than `7 – 2`. A scoreline makes you do the subtraction to find the thing you
actually care about.

A PLO hand always plays exactly two of its own cards and three from the board — that isn't
enforced by the reveal, it's structural: `bestPLO()` only ever builds a hand from two hole
cards and three board cards, so the pushed-up five are always 2 + 3. The test asserts it
anyway, on both boards.

You watch only the duels you're in: three of them at a four-handed table, not all six
pairings. After the last one the felt clears and the full detail and scoreboard appear —
the same end state Fast reaches, so Skip works identically from either pace. The duels you
weren't part of still land in the scoreboard and the full comparison log.

A hand-group is compared on *both* boards, so "who won the 1-card hand?" has three answers,
not two, and that is what the cards are showing you:

| group result | net | what the felt does |
|---|---|---|
| won on both boards | ±2 / ±4 / ±6 | winner stays up and lit, loser turns down |
| won one, tied the other | ±1 / ±2 / ±3 | same — there is still a winner |
| a board each, or both tied | 0 | **both** turn down — a chop pays nobody |

Four things earn a flourish, strongest first — a sweep is already dominant, so only one
banner fires per duel:

| | fires when | why it's worth stopping for |
|---|---|---|
| ⚾ **HOMERUN** | all six comparisons swept | the only one that's a scoring rule: the match total doubles, 12 → 24 |
| 🧹 **BOARD SWEEP** | all three hands on one board | pays nothing extra, but it's the near-miss that was one board from a homerun |
| 💥 **DOMINANT** | 8 or more of the 12 points | a decisive duel with no sweep anywhere |
| 🔥 **monster hand** | quads or a straight flush | about the hand itself, so it fires on the card row as it's revealed, whoever made it and whatever the duel's margin — independent of the three above |

A flourish you won plays its sound and tints green/gold; one your opponent won is shown in
red and stays quiet. You still see it either way — being swept is information you want.

`tests/duel_reveal.test.js` guards the part that would be worst to get wrong: the reveal
re-derives each pairing client-side from `r.comparisons`, so the test checks that every
player's duels sum **exactly** to the server's own `pointsThisHand`, homerun doubling
included. Otherwise you'd watch three duels that add up to a number the scoreboard then
contradicts. The flourish tiers are tested against real deals found by running `lib/game.js`
over random hands until each outcome appeared, rather than hands written by eye — the first
hand-written "homerun" turned out not to be one, because the opponent's junk PLO holding
made a straight.

### Tomatoes

Someone will take forever on a hand. After **20 seconds** of a seat sitting on its cards, a
🍅 appears on that player's chip for everyone else, and clicking it puts a tomato on their
screen. If you're playing against bots, they are more patient — but after **30 seconds**
they pile on, one after another, all aimed at whoever is holding the hand up.

It is purely cosmetic. A tomato never touches a hand, the clock or the score, so the only
things worth guarding are the ones that would turn a joke into a way to grief a table, and
the server owns all of them: you can't throw at someone who isn't actually slow, at someone
who has already locked in, at yourself, more than once every 1.2 seconds, or more than
**three times a round**. The button shows how many you have left. The threshold
goes out with room state (`arrangingMs` / `tomatoAfterMs`) so every client agrees on the
moment a seat becomes fair game, rather than each one running its own clock from whenever
it happened to render.

The throw is broadcast to the whole table — the point is that everyone is watching — but
only the target's client paints it. It carries a seed, so the splat is the same shape on
every screen that draws it.

### How the tomato is drawn

`public/tomato.js`, about 500 lines, no image files and no dependencies. A tomato is
modelled and rendered per frame rather than animated from a sprite, which is what lets it
tumble in three dimensions on the way in and burst into a different shape every time.

The fruit is built in passes, because each one is doing a specific job: a diffuse body lit
from the upper left; vertical lobes that swing with the spin, drawn only on the near side,
which is what makes it read as solid rather than as a circle; a cool rim light along the
lower-right edge; a waxy specular that drifts as it turns; and a calyx positioned by
projecting a point on the surface, so the star of leaves turns *with* the fruit and
disappears behind it instead of spinning like a sticker.

The splat is generated from the seed. The silhouette is what makes a splat recognisable, so
the outline carries two octaves of noise plus occasional thin fingers of pulp flicked past
the rim; satellite droplets are scattered with a cubed random so they cluster near the
impact and thin out with distance, with the odd far outlier; drips wait for the pulp to
settle, then run with a tapering body and a bead that grows heavier as it goes.

It took four passes to stop looking fake, and each pass fixed something specific:

| pass | what gave it away |
|---|---|
| 1 | straight triangular streaks (a starfish, not splatter); perfectly circular droplets; drips as uniform bars |
| 2 | droplets all on one ring at the same distance; filaments long enough to read as arms; the core a single solid mass |
| 3 | every droplet the same flat red — they were being filled from the *core's* gradient, so each one got its bright centre colour and read as a sticker rather than a bead |
| 4 | a glow around the whole splat from too soft a skirt; a bright centre that looked lit rather than wet |

Then it had to be fast. Three splats at once ran a worst frame of **1,370 ms**. Two things
were responsible: the motion-blur trail rendered the complete fruit — lobes, rim, specular,
calyx — six times a frame at 20% opacity, and the static pulp was being redrawn every frame
including five `ctx.filter` blurs. Ghosts became simple shaded ellipses, the settled pulp is
baked once into an offscreen canvas and blitted after (drips keep drawing live on top, since
they are still moving), only one splat bakes per frame so a volley of bots can't stall
together, and every canvas blur was replaced by stacked strokes and offset fills at falling
alpha. Worst frame for a single splat went **426 ms → 40 ms**.

It respects `prefers-reduced-motion`: no screen shake, no flight, no squash — the splat just
appears.

### Sound

Everything is synthesised at play time in `public/sound.js` — no audio files, nothing to
host. The game had three cues (a win chime, a homerun fanfare, a drill ding), each a bare
sine oscillator wired straight to the speakers. It has eleven now, and more importantly
they share a **bus**: one gain, one soft limiter and a small generated room, so cues that
land together duck instead of crackling and a dozen different sounds feel like they happen
in the same place.

Each voice is two detuned layers through a low-pass that closes as the note decays — the
top end dying first is what makes a sound read as *struck* rather than switched on. A lone
sine reads as a test tone.

What you hear, and when:

| | cue |
|---|---|
| arranging | a crisp tick per card set, a two-note close when you lock |
| the runout | a card landing per board card, pitch creeping up so ten in a row read as one deal building |
| the showdown | paper as each hand turns over; a thud as each group settles, lifting if you took it and falling if you didn't — and a level two-note chord if it chopped |
| a duel ends | one cue, shaped by who won and sized by the margin |
| the hand ends | a win scaled by how big it was, a short fall if you lost, the fanfare for a homerun |
| a tomato | a wet impact |

That is about 33 cues across a 35-second showdown — roughly one a second, which is a card
game rather than a slot machine.

### How it was tuned

I can't hear it from here, so each cue is rendered through the real bus in an
`OfflineAudioContext` and *measured* — peak, loudness, length, and brightness via zero
crossings. `tests/sound.test.js` keeps those measurements as assertions. Five passes:

| pass | what the numbers said |
|---|---|
| 1 | an 80× spread between the quietest and loudest cue; `place` came out at peak 0.004 over 0ms — literally silent |
| 2 | the card tick's brightness was 460Hz, because its low layer was drowning the tick that makes it a tick |
| 3 | noise through a band-pass sheds ~6× its gain, so every noise-based cue was still 8× under the outcome cues |
| 4 | `flip` and `place` were pure hiss at ~5kHz: a wide band-pass passes the whole top end, where a closing low-pass gives paper |
| 5 | the scenery was louder than the result — dealing a card beat a group settling, so the two were swapped |

Two more rounds came later, after playing it:

**The cards sounded like a drum.** A dealt card was a noise burst with a sine underneath,
and the measurement was blunt about it: a fifth of the cue's energy sat below 200Hz and its
single loudest component was a **145Hz tone**. Ten of those in a runout accumulated to 41%
sub-bass — a bass pulse with ticks on top. A playing card weighs two grams and has no thud
in it. It is now two events 9ms apart, the slip off the pack and the contact, with a 9ms
dark edge for the point of contact and nothing below 200Hz or above 8kHz at all:

| | before | after |
|---|---|---|
| energy below 200Hz | 20.9% | 0.3% |
| energy above 8kHz | 7.5% | 0.1% |
| loudest component | 145Hz | ~2000Hz |
| a ten-card runout, below 200Hz | 40.6% | 1.0% |

Getting there needed a second filter stage in the noise voice. A band-pass only sheds 6dB
an octave, so a burst centred at 1.8kHz still leaks plainly audible energy at 10kHz — which
is exactly the difference between a card and a hiss. There is now an explicit top cut that
closes as the burst decays.

**A chop sounded like a loss.** Both were a single low note of the same timbre — 140Hz
against 167Hz, each with 99.9% of its energy below 200Hz. Measured side by side they were
the same sound. A chop is now two notes a fifth apart struck together: level, with no slide
in them, which is the one thing neither a win nor a loss ever does. A board each rolls the
same chord 35ms apart, one per board. The same idea an octave up replaced the drawn-duel
cue, which used to be the losing cue's second note played twice.

Along the way the measurement rig had to be fixed twice, which is most of why the numbers
can be trusted. Zero-crossing brightness could not tell a crisp card from a hiss, so it
gained an FFT. Then the spectral centroid turned out to be dominated by bin count — a thin
noise tail spread over thousands of linearly-spaced bins outvoting the component that
actually carries the sound — so it gained a percentile rolloff instead. And since every cue
is built from `Math.random()` noise through a randomly generated room, a single render is a
sample rather than a measurement: everything is the median of five.

The result is a ladder where loudness tracks meaning — the sounds you hear thirty times a
hand sit under the ones you hear once:

```
place 0.031 < flip 0.052 < deal 0.072 < settle 0.100 < duel 0.137
      < splat 0.177 < win 0.272 < homerun 0.331
```

The worst pile-up the game can actually produce — a ten-card runout, three groups settling,
a duel verdict, a homerun and a tomato all at once — peaks at **0.436 with zero clipped
samples**. The test asserts that, asserts the ladder stays in order, asserts a card tick is
bright and a thud is not, and asserts that muting produces real silence rather than a
quieter sound.

### Reading your own hand during a duel

A duel puts four made-hand labels on the felt at once — yours and theirs, on two boards —
and they all used to be the same size, weight and colour. There was nothing for the eye to
follow, so you ended up reading the cards instead of the label.

Your own label is now graded by what you actually made: dull grey at a high card, brighter
and heavier the better the hand gets, up to near-white at a full house. The opponent's
stays flat and a shade dimmer, so there is one bright thing on the felt rather than four
equal ones.

The lightness values are solved, not chosen. Each grade targets a contrast ratio against
the felt's own green, sampled from a screenshot of the real thing — `rgb(11, 92, 59)`:

```
high card 3.3 : pair 3.9 : two pair 4.5 : trips 5.1
  straight 5.7 : flush 6.3 : full house 7.0 : monster 7.3
```

Two things fell out of doing it by measurement. Pure white on this felt is only **8.05:1**,
so the ramp had to be fitted inside that ceiling rather than running out of headroom at the
top. And the gold accent that used to mark quads and straight flushes was measurably *worse*
than plain bright grey — 3.8:1 against a full house's 7.0 — so the best hands in the game
were the dimmest text on the felt. Any gold bright enough to fix that washes out to white
anyway, so monsters now win on temperature instead: the only warm line on the table, and
the brightest.

Lightness carries the grade rather than opacity, because more-opaque grey on dark felt just
looks muddy, and the outcome still sets the hue, so the two signals don't fight. The felt
holds its size across every grade and at every breakpoint, including with the longest label
the game can print on all six lines at once — which it didn't, at first, on a phone.

### Sorting your cards

Above "Your Cards," a small **Sort: Dealt / Rank / Suit** control lets you reorder the cards still in your hand — **Dealt** is the original deal order, **Rank** sorts high-to-low (ties broken by suit), and **Suit** groups cards by suit and then sorts high-to-low within each group. It's one shared, persisted preference (via `localStorage`) — pick a mode once and it applies everywhere this control appears: the live game's tray and Practice Mode's tray. It only reorders cards still waiting to be placed — cards you've already dropped into a 1/2/4-card slot keep whatever order you placed them in.

## GTO bots

Rooms can be filled with **GTO bot** seats, so you can start a game without waiting for
anyone — pick how many on the Create Room form (they're capped to leave you a seat), then
add, remove or rename them in the lobby. **Click a bot's name to rename it**; the name
sticks for the session and follows the bot into the results and the scoreboard. Only the
host manages bots, and only in the lobby (renaming works any time, since it's cosmetic).

A bot can't just look its hand up: `public/opponent-pool.json` holds 5,400 specific hands,
and a freshly dealt 7-card hand essentially never appears in it. So each bot **solves its
own hand every deal** (`lib/bot.js`), scoring all 105 ways to split it against a sample of
board runouts — where the opponents it samples are drawn from the solved pool, so it's
best-responding to near-equilibrium play rather than to random splitting. Homerun scoring is
included, since it's always on.

### Why it's fast

Done naively that's ~10,000 five-card evaluations per trial and takes about 100ms *per
trial*, which made a 4-seat table genuinely painful. Almost all of it is repeated work,
because across all 105 partitions of the same seven cards there are only 7 distinct 1-card
hands, 21 distinct 2-card hands, and 21 distinct hole *pairs* — and a PLO hand is by
definition exactly 2 hole cards plus exactly 3 board cards, so the best PLO hand for a
4-card group is just the best of its 6 pairs. The 4-card groups never need evaluating at
all.

So per board the bot builds three small tables once — the board on its own, each single card
with 4 board cards, each pair with 3 board cards — and every hand any partition could hold
becomes a max over a couple of table entries. That's a few hundred evaluations per board
instead of ~5,000, and scoring a partition afterwards is array lookups and integer adds.

The second layer is the evaluator itself. `evaluate5()` in `lib/poker.js` returns a score
*array* that `compareScores()` walks lexicographically — readable, and the definition of the
rules, but it allocates a mapped rank array, a sort, a counts object, a Set and several
spread arrays on every single call. `eval5i()` returns the same ordering packed into one
integer (4 bits of category, five 4-bit tiebreakers), so a call allocates nothing and
comparing two hands is `a - b`. That alone is **~15× faster**, and
`tests/eval5i.test.js` proves the two agree by evaluating **all 2,598,960 five-card hands**
and checking the orderings are identical, down to which hands tie — including that both
evaluators distinguish exactly 7,462 hand classes.

Together, with the bots now solving **300** trials each rather than 60:

| | before (60 trials) | after (300 trials) |
|---|---|---|
| one bot | 1,694 ms | **22–51 ms** |
| three bots (a full table) | 6,347 ms | **66 ms** |
| worst event-loop stall | 696 ms | **22 ms** |

The bots got five times deeper *and* roughly eight times faster, so the extra depth is free.

That last row is the one that made the game feel buggy rather than merely slow: the server
is a single-threaded Node process holding every player's SSE stream, so a bot that blocks
for 696ms freezes *everyone* — clicks ignored, updates stuck. The solve is now time-sliced,
yielding back to the event loop every few milliseconds, so the table stays responsive even
with three bots solving at once. `tests/bot.test.js` cross-checks the fast path against a
naive evaluation partition by partition: it's the same answers, just without the repeated
work.

While a bot is solving, the arranging screen shows a **seat strip** across the top — one
chip per seat, with pulsing dots next to any bot that's thinking, a checkmark once a seat
has locked, and "arranging…" for humans still deciding. Without it a solving bot looks
exactly like a human who wandered off, which is precisely when a game feels hung.

Two things worth knowing about how they play. A bot only knows its own seven cards — it
samples hypothetical opponents from the pool rather than peeking at what anyone actually
holds, so it isn't cheating with hidden information. And it's best-responding to the
*equilibrium field*, which means against that field it hovers around break-even rather than
printing money; `tests/bot.test.js` checks it beats a random split by a clear margin on
boards it never solved against, which is the honest version of "is it actually solving?"

## Practice (solo, no room needed)

The landing page's **Practice** tab drops you straight into a single-player training screen —
no room, no other players. You're dealt one random 7-card hand and try different ways to
split it; each split is scored against a batch of independent board runouts, every one
against an opponent hand pulled from a pool that was pre-solved offline via the iterative
best-response bootstrap in `experiments/solve/` (see below) — a strong, empirically
near-equilibrium opponent, not a random one.

Rearranging your cards and re-running is instant: the same evaluator that scores live games
(`lib/poker.js`) is served straight to the browser at `/lib/poker.js` and runs entirely
client-side, so there's no server round-trip per attempt. Critically, every split you try
during a session is scored against the exact same board set, so the EV numbers are directly
comparable to each other; the difference between two splits' EV isn't muddied by fresh Monte
Carlo noise each time. Save a split to build up a leaderboard of your attempts on that hand,
sorted by EV, with one-click reload to keep tweaking a promising one.

### EV precision: Standard, Deep, Max

There used to be two logarithmic sliders here — "boards per split" and a separate "ideal
split search boards" — plus the opponent sampling they implied. Sliders were the wrong
control, because the number you actually care about isn't a board count, it's **how wrong
the EV number might be**. The same 500 boards is plenty on one hand and badly noisy on
another, since how swingy a hand is varies a lot.

So the sliders are gone, replaced by three presets that name an accuracy target and then
spend whatever boards that hand needs to hit it:

| preset | target standard error, per individual hand | typical boards | typical wait |
|---|---|---|---|
| **Standard** (default) | ±0.05 pts | ~16,000 | ~1.5 s |
| **Deep** | ±0.03 pts | ~43,000 | ~4 s |
| **Max** | ±0.02 pts | ~75,000–100,000 | ~8 s |

The board counts are *outcomes*, not settings. The practice screen deals a hand, seeds 400
boards for an immediate reading, then keeps adding boards in the background until the
reported standard error reaches the target (or a hard cap stops a pathological hand running
forever). The EV panel shows a live number from the first moment with a `+` next to the board
count while it's still tightening, and the variance line says which it is:

```
SD ±6.44 pts/hand · this estimate is accurate to ±0.050 over 16,900 boards
                   · at the Standard target of ±0.05
```

One preset drives everything — the EV panel, the ideal-split search and all three drills — so
nothing on the screen is ever measured against a different sample than anything else. The
choice is remembered between sessions.

### What made ±0.05 affordable

±0.05 per individual hand is a tight promise. With a per-hand outcome SD around 6.4 points,
`SE = SD/√n` means roughly **16,000 boards per hand** — and under the old scorer, which took
about 700µs per board, that was 11.8 seconds of frozen tab per hand, with the 105-partition
ideal search costing a further 24 seconds. Not usable.

Candidate optimizations, and why each did or didn't make the cut:

| # | idea | verdict |
|---|---|---|
| 1 | **Per-trial delta tables** — store each board's *point deltas* vs that trial's opponent (`Int8Array`, 126 bytes/trial) instead of re-evaluating hands | **shipped** — re-scoring stops costing anything per board |
| 2 | **Integer-packed evaluator** (`eval5i`) — one int per hand instead of a score array, no allocation, compare by subtraction | **shipped** — ~15× on the dominant cost |
| 3 | Balanced opponent cycling — reshuffle and cycle the qualifying pool so every opponent is used equally | shipped earlier; 44% tighter at 14,000 boards, but it tightens the *true* error below the reported `SD/√n`, so it makes the promise conservative rather than cheaper |
| 4 | Web Worker (or several) to move the work off the main thread | not needed once 1+2 landed — 16,000 boards is now under a second of work, and 12ms time slices keep the tab fully responsive |
| 5 | Antithetic / stratified board sampling | rejected — board runouts are already shared across every split you compare, which is where the variance reduction that matters comes from |
| 6 | Server-side precompute of common hands | rejected — 2.3 billion hand/opponent pairs, and it moves work to the one place that's shared between all players |
| 7 | WASM evaluator | rejected — a real speedup, but a build step and a second implementation of the rules to keep in sync, for a cost that's no longer the bottleneck |
| 8 | Cache tables across hands | rejected — tables are per-hand by construction; nothing to reuse |

**The two that shipped**, measured on the same hand at 16,800 boards:

| | before | after |
|---|---|---|
| per board | 702 µs | **48 µs** (14.7× faster) |
| build 16,800 boards | 11,800 ms | **801 ms** |
| re-score one arrangement | 5,955 ms | **0.4 ms** |
| rank all 105 splits | ~24,000 ms | **40 ms** |
| arranging 7 cards (felt latency) | 15,300 ms | **1,175 ms** |
| deal a graded drill | 7,939 ms | **103 ms** |

Both are pure optimizations, and both are tested as such rather than trusted:
`tests/eval5i.test.js` checks the integer evaluator against the reference one over all
2,598,960 five-card hands, and `tests/precision_ui.test.js` checks the delta tables
reproduce the plain per-trial scorer **exactly** — EV, per-hand cells, SD and homerun counts,
on all 105 splits of several hands, worst absolute difference 0.

### How accurate is the EV number?

The panel tells you directly: alongside the average it prints the standard deviation of the
per-hand outcome and the **standard error of the estimate itself**, plus whether that has
reached the preset's target yet. Error falls with the square root of the board count, which
is exactly what the presets are budgeting against.

The absolute EV is the noisy part. What you usually want to know — *is this split better
than that one?* — is measured much more sharply, because every split you try is scored
against the **same** boards. That makes two splits a paired sample, so most of the board
luck cancels and what matters is the spread of their per-board difference. The Saved Splits
list uses exactly that: each split below the leader shows its gap and that gap's own
standard error (`#1 by 1.37 ± 0.28`), and when the gap doesn't clear two standard errors it
says **too close to call** instead, because at that point the boards you've run genuinely
cannot separate them. In practice the paired comparison is about twice as precise as
comparing the two averages independently.

A note on opponent diversity. The pre-solved pool has **15,000 hands**, of which roughly a
third qualify (don't share a card with yours) for any given practice hand — about **5,100
distinct opponents**. Past that, opponents necessarily repeat across boards (always with
fresh boards, never a duplicate card within a single trial), so Standard's ~16,000 boards
cycles each qualifying opponent about three times. Rather than sampling with replacement and
letting some opponents land five times while others land once, the trial builder reshuffles
the whole qualifying list and walks it, repeatedly — so every opponent is used an equal
number of times. At 14,000 boards that balanced cycling measures **44% tighter** than
independent sampling. It isn't claimed on screen: the reported standard error is the plain
`SD/√n`, which ignores the gain, so the real error is a little better than advertised rather
than worse.

Stuck, or just want to check your work? **Show Ideal Split** scores all 105 ways to split
your 7 cards and shows you the best one, with a "Load Ideal Split" button to drop it straight
into your slots. It no longer has a slider of its own, and no longer needs one: because every
split reads off the same delta tables the EV panel already built, ranking all 105 takes
**40–290ms** at any preset, against exactly the boards your own arrangement was scored on.
The panel says which board count that was, so the ideal split's EV and yours are never
silently compared across different-sized samples.

Under the hood this is an exhaustive search: all 105 partitions, every board, no shortcuts.
It used to be a successive-halving race (score everything for 200 boards, keep the top 10,
then the top 3) because a flat search was far too slow — which made it a heuristic that could
in principle eliminate a split that got unlucky early. The honest version is now cheaper than
the heuristic was.

Underneath "Load Ideal Split," a collapsed **"Show next 2 runner-up splits"** section (open it
to expand) reveals the 2nd- and 3rd-best partitions from that same search, each with its own
EV and a "Load This Split" button — useful for seeing whether the top split is a clear
standout or basically tied with a couple of close alternatives.

The opponent pool itself ships as `public/opponent-pool.json`, built by
`experiments/solve/build_opponent_pool_hr.js` from `round14600_hr.json` + `round5_hr.json`
(15,000 pre-solved hands total, all solved under homerun scoring). It's about 1.1MB of
repetitive card strings, so the server gzips it on the way out — roughly 195KB over the wire.

Homerun scoring is always included here too, the same as in live games — there's no toggle
for it. Every EV number on the practice screen already factors in the sweep bonus (sweep all
6 comparisons against this opponent, both boards, no ties, and the match total doubles 12→24),
and a "swept X/N boards" line shows how often a given split actually connects for it. **Show
Ideal Split** is homerun-aware too: the search itself optimizes for homerun-inclusive EV, not
just raw comparison points, since a split that sets up more sweeps can beat a higher-raw-EV
split once the bonus is in play.

The opponent itself is homerun-aware too, not just the scoring: `public/opponent-pool.json`
is solved by `experiments/solve/solve_round_hr.js` + `solve_fixed_hr.js` under the exact same
full-match-sweep homerun rule the live game uses, so the opponent you're practicing against
has actually adapted its splits to the sweep bonus, not just a standard-optimal opponent with
the bonus tacked onto the scoring. See "Strategy research" below for how that pool was solved.

### Every mode uses the same boards

Free play and all three drills run on the **same preset**, so they reach the same accuracy on
the same kind of opponents. That matters because the modes used to disagree: the drills ran
120 boards as a speed compromise, where the standard error on a single split is around ±0.6 —
so the same split could read 0.0 in one place and −0.5 in another purely from board luck,
with nothing wrong anywhere. Measured over 40 repeats of one fixed split, 120 boards produced
readings spanning 2.85 points; 500 boards cut that spread to 1.14 and 2,000 to 0.58. At
Standard's ±0.05 the question doesn't arise.

The compromise is gone because the scorer is no longer slow — see "What made ±0.05
affordable" above.

### Choosing which hands you get

Every pool entry carries the EV of the solver's own split for that hand, measured offline
over 300 boards (`experiments/solve/measure_pool_ev.js`). That turns "only deal me hands GTO
can't win with" into a lookup instead of something that would have to be solved for at deal
time, and it powers the **hand filter** at the top of the practice screen.

Pick a preset — a rough spot (bottom 20%), a losing hand (below 0), around average, a
premium hand (top 20%) — or set a custom range, e.g. max `-1.5` to drill only hands where
even perfect play is losing ground. The percentile cut points are computed from the pool
itself rather than hardcoded, so they stay honest if the pool is regenerated. The filter
applies to every mode, free play and drills alike, and the line beside it says how many hands
match; if a range matches too few to practise with, it falls back to the whole pool and says
so rather than silently failing to deal.

Two honest caveats. The number is the EV of the *stored* split, not a proof of the true
optimum — it's measured rather than re-solved, which is deliberate, because taking the best
of 105 noisy estimates biases the figure upward while measuring one fixed split does not. And
at 300 boards it carries a standard error around ±0.4, so hands sitting within roughly half a
point of your threshold are classified with some noise; the bulk of a filtered set is firmly
inside the range you asked for.

### The drills

The same screen holds four modes plus a shared Mistakes list. **Explore** is the free-play
mode described above — arrange, price it, hunt the ideal split, save and compare. The other
three are graded drills on the same decision, scored against the same opponents, and they
were previously a separate "Rapid Fire" menu entry. They're modes here because they are
genuinely the same activity: the same pool, the same scoring, the same hand filter.

### Arrange

You're dealt 7 cards and build the 1/2/4 split yourself — the same click-a-card-then-click-a-hand
interaction as Practice Mode, plus number keys to drop the next card into the first open
slot and Backspace to undo, which is what makes it fast. Submit and it's graded against
**all 105 ways to split that hand**, so you get a true rank (`#12 of 105`) rather than a
comparison against a handful of alternatives. The full 105-partition solve runs in the
background from the moment the hand is dealt, so by the time anyone has placed seven cards
the answer is already waiting.

### Estimate EV

You build a split exactly as in Arrange, then **price each hand separately**: what is the
1-card hand worth per hand played, what is the 2-card hand worth, what is the PLO hand
worth? This is the drill that builds a repeatable read, because it forces the question of
*where* a split's points actually come from rather than just whether it feels right.

The reveal grades each hand against its real EV and names your biggest miss, so you find out
you're systematically overrating your PLO hand or underrating a lone ace. One wrinkle is
made explicit rather than hidden: the homerun bonus can't be attributed to any single hand —
it only exists when all six comparisons sweep — so it's reported on its own line, and the
whole split's EV is your three hands *plus* that bonus. You're graded on how well the three
estimates price the hand as a whole, with the average per-hand error tracked separately,
since three estimates that are each wrong but cancel out is a different problem from being
wrong about the total. It also tracks **bias** — whether you're systematically optimistic or
pessimistic — which is usually more fixable than being noisy.

### Live EV assist

A **Show live EV** tick box prices each hand as you build it — the 1-card, 2-card and PLO
hands plus the homerun bonus and total — updating on every card you place. A hand shows a
dash until it's actually full, rather than a misleading partial number, and the homerun line
only appears once the whole split exists. It works in every drill: in Arrange and Estimate
it prices your split as you go, and in Locked NLH it prices all five completions up front.

It's a training wheel, so hands played with it on are deliberately **not scored** and don't
enter the mistakes list — the averages are only meaningful if they measure unaided
judgement. Turn it on to calibrate, off to test yourself. Switching it on mid-hand marks that
hand assisted, since you can't un-see the answer.

### Locked NLH

The 2-card NLH hand is fixed for you (the solver's own choice for that holding), and you pick
which of the five remaining cards plays alone, with the other four becoming the PLO hand. It
isolates the back-end decision: given a reasonable NLH hand, can you maximize what's left?
Five completions means it grades exhaustively and instantly.

### Grading

**Close counts.** Anything within 0.15 pts/hand of the best counts as correct. This used to
be a concession to noise — at 120 boards the standard error was around ±0.6, so demanding the
exact argmax would have been grading Monte Carlo noise rather than your decision. At
Standard's ±0.05 that's no longer the reason: 0.15 is now about three standard errors, so a
split inside the window is genuinely close and not merely indistinguishable. The threshold
stays because a 0.1-point concession is not a poker mistake worth flagging. Everything else
is graded by the EV it cost, chess-style:

| | Arrange / Locked NLH — EV lost | Estimate EV — total error |
|---|---|---|
| **Best** / **Sharp** (`!`) | ≤ 0.15 | ≤ 0.75 |
| **Inaccuracy** / **Close** (`?!`) | 0.15 – 0.75 | 0.75 – 2.0 |
| **Mistake** / **Off** (`?`) | 0.75 – 2.0 | 2.0 – 4.0 |
| **Blunder** / **Way off** (`??`) | > 2.0 | > 4.0 |

A correct answer chimes. In Arrange and Locked NLH it then deals the next hand by itself,
since there's nothing left to look at; a miss waits, so you can study the better split before
it disappears. **Estimate EV never auto-advances** — its reveal is the whole lesson, so every
hand waits for you to click Next (or press Enter) whether you nailed it or not. The header tracks a **running average EV loss per
hand** — the number worth watching, since it's the rate you'd actually bleed chips at — plus
how often you found the best, your streak, and a count of each tier. Stats are kept per drill,
since "average EV lost" and "average estimate error" aren't the same measurement.

### Mistakes tab

Misses from Arrange and Locked NLH collect in a **Mistakes tab**, each showing the hand with
what you played next to what was best. **Retry this hand** replays that exact hand and the
exact same boards, graded against the same solve, with your arrangement cleared so you have to
rebuild it rather than recognize a position. Retries deliberately do **not** move the session
average — otherwise you could grind it down by redrilling hands you've already memorized —
they just mark the mistake fixed. Estimate EV is intentionally not retryable: once you've been
told the answer, re-guessing the same hand tests memory, not calibration.

## Interface

The app is one visual system rather than a pile of separately-styled screens, and a few
things are enforced by `tests/ui_coherence.test.js` so they stay that way.

### Design tokens

`public/style.css` opens with a `:root` block that owns the palette, shape and spacing.
Before it existed the stylesheet carried **63 distinct hard-coded hex values against 14
tokens**, including four near-identical border greys — `#e5e7eb`, `#eef0f2`, `#f0f1f3` and
`#d9dce1` — all doing the same job in different places. 79 of those values now resolve
through tokens:

| group | tokens |
|---|---|
| surfaces | `--surface`, `--surface-2`, `--surface-3` |
| lines | `--line`, `--line-soft`, `--line-strong` |
| outcome | `--win`, `--win-bg`, `--loss`, `--loss-bg`, `--even-bg` |
| shape & depth | `--r-sm/md/lg/pill`, `--shadow-sm/md/lg/card` |
| spacing | `--s1`…`--s6` |
| interaction | `--focus`, `--ease` |

The outcome tokens matter most: the same green now means "you won this" on a results cell,
a duel row, a drill verdict and a practice EV figure, because they all read `--win`. The
test asserts those four old greys appear nowhere outside `:root`.

### One segmented control

The interface asks "which one of these?" in five places — the landing tabs, the practice
mode row, the EV precision presets, the showdown pace, and the card sort. Each had been
written from scratch, so they disagreed on padding (`7px 16px` vs `5px 13px` vs `4px 10px`),
on type size (`.85` / `.85` / `.8` / `.75rem`), and two of them weren't even the same idea —
filled grey rectangles next to outlined pills.

They are one control, so they now share one definition and differ only by a size variable.
The test reads the computed border, radius, fill and weight of all four on-screen variants
and asserts they are byte-identical; styling a sixth control by hand fails it.

### Interaction states

43 buttons, 10 inputs, 3 selects and 3 disclosure summaries previously shared a **single**
`:focus-visible` rule, so a keyboard user had almost nothing to follow. There is now one
ring, drawn with `box-shadow` so it follows the border radius of a pill and a card alike.
The test tabs through the page like a keyboard user and asserts every control it lands on
shows a ring — calling `.focus()` from script would not trigger `:focus-visible` and would
quietly pass, so it presses Tab for real.

Disabled primaries changed material rather than just fading. `opacity: .45` on a green
button still reads as a green button, just dimmer, and people click it; a disabled **Lock
Hand** or **Save This Split** is now grey. Because the fill is transitioned, the button
visibly turns on at the moment your seventh card lands.

Every button also gained hover and `:active` feedback, inputs and selects became one field
material instead of white-bordered-vs-browser-grey, and `prefers-reduced-motion` went from
covering one animation to covering all nine.

### Dark mode

The button in the header switches theme; until it is used, the page follows the device. The
whole theme is one `:root[data-theme="dark"]` block of token values, set before first paint so
a dark page never flashes white. Playing cards keep a pale face, because all four suit colours
have to read on it. `tests/table_ui.test.js` checks the contrast of every piece of text on
every screen in the dark.

### Card styles

The 🎴 button in the header offers three, previewed side by side. It is a personal setting,
kept in the browser, so everyone at a table can use their own.

| style | |
|---|---|
| **Classic** | pale card, suit-coloured rank and symbol |
| **Solid** | the whole card filled with its suit colour and printed in white, so suits read at a glance |
| **Large** | pale card, with a rank nearly twice the size |

A style is one attribute on `<html>` and a handful of CSS variables (`[data-cards]` in
`public/style.css`), so it applies to every card on every screen at once. To add another, give
it a `[data-cards="…"]` block and a line in `CARD_STYLES` in `public/client.js`.

### On a phone

One tap places a card, in the hand marked green. The 1- and 2-card hands sit side by side so
that the hands and your cards fit on one screen, and the card tray keeps its height so nothing
moves under your finger as it empties.

### Restraint

Three things the interface stopped doing, because the best version of each was less of it:

The **full comparison log** on the results page opened by default — every pairing at the
table as raw text, the longest thing on the page and, now the duels walk you through the
hand, the least needed. It is closed, one click from anyone checking the arithmetic.

The **arranging hint** ("click a card, then a hand above — or ⌘/Ctrl-click to auto-place")
was a permanent two-line parenthetical that wrapped and shoved the sort control onto its
own row. It is one short line now, and it fades once you have placed a card, because at
that point it is instruction you have already followed. Clearing the hand brings it back.

**Short screens sit in the middle of the table** rather than pinned to the top with half a
screen of empty felt underneath. This is done with `margin-block: auto` rather than
`align-items: center`, deliberately: centring a flex item taller than its container clips
the overflow and puts the top out of reach, whereas auto margins simply stop applying. The
test checks both halves of that — a short screen centred, and a tall one still starting on
screen.

### Saying things once

Three places the interface repeated itself, each fixed by removing rather than rearranging:

**An opponent's hole cards** took 199px of a 387px results box, because the three hand
groups stacked in a narrow column. That is most of why the main column sat in 600px of
nothing. On the side they are one row now, with the captions dropped — a run of one, two
and four cards needs no label to say which is which. The two columns end within ~150px of
each other, down from 604.

**The room code** appeared twice in the lobby: as a title-sized heading and again in the
header chip six inches away. The chip now waits until play starts, when the heading is gone
and it is the only thing carrying the code.

**A bot seat** said it three ways at once — the name "GTO Bot", a 🤖, and a "GTO BOT" pill.
The marker exists for a *renamed* bot, so it only has to mark the seat, not label it again;
and since it sits beside a real ✕ button it has no chip behind it, so it doesn't read as one
either.

### Captions

Small uppercase labels had accumulated independently all over the app — "REVEAL:", "EV
PRECISION", "Sort:", the seat names, the board letters, the group captions — at four sizes
(.6 / .68 / .72 / .78rem), two weights and five different letter-spacings. They're one
thing, so they share one treatment, and only the scale varies where the space genuinely
differs.

### The felt on a narrow screen

The duel table is the densest thing in the app: two hand rows, both runouts and a verdict
row. It can't shrink by reflowing — a board that wraps mid-runout stops reading as a board —
so below 560px the cards scale down and the two runouts **stack** instead, each staying a
readable run of five. The felt keeps one fixed height per breakpoint, verified by sampling
it right through a reveal at 1180 / 760 / 560 / 390px.

A related fix, further up: `#app` centres its child, so every screen used to be a
shrink-to-fit flex item and each panel tracked whatever was inside it — which is why the
results panel visibly resized as the reveal filled it in. A screen takes the full width now,
and the panel's own `max-width` decides how wide it is.

### What the reveal says out loud

The showdown already narrates itself on screen ("Running Board A…", "You vs Alice — duel 1
of 3"), but that text reached nobody using a screen reader. It's a live region now, so the
narration is announced as it changes. Cards carry a real label too: a card used to read out
as its two glyphs, with a suit symbol a screen reader may skip entirely, which makes a hand
unreadable — each one now announces itself as "Ace of spades".

Three things were considered and left out for making the table busier rather than clearer:
a pause/resume control (another button beside Skip), a per-duel progress dotted indicator
(the header already says "Duel 1 of 3"), and showing both players' best five on a single
shared board (the reason there are two board strips in the first place).

### Arranger affordances

An empty slot used to be a large dashed box, so "how many cards go here?" lived only in the
heading. Each slot now shows **ghost card outlines for its remaining capacity** — one, two
and four gaps you can count without reading — and they disappear as you fill it.

Picking a card up lifts it off the felt with a shadow instead of only gaining a flat
outline, and while a card is held, **every slot with room highlights itself**; a full slot
switches from a dashed "drop here" edge to a solid settled one. Previously the only feedback
was `:hover`, which tells you something is a slot but not whether it has room. All three
arrangers — the live game, Practice's Explore, and the drills — share the two helpers that
do this, so they cannot drift apart.

## Deploying so friends can join over the internet

Because there's nothing to `npm install`, deployment is about as simple as it gets. A few good free/cheap options:

### Option A: Render.com (free tier, easiest)

1. Push this project to a GitHub repo.
2. On [render.com](https://render.com), click **New > Web Service**, connect the repo.
3. Build command: leave blank (or `echo "no build needed"`).
4. Start command: `node server.js`.
5. Render sets `PORT` automatically — the server already reads `process.env.PORT`, so no config needed.
6. Deploy; you'll get a public URL like `https://your-app.onrender.com` to share.

(Free-tier Render services spin down after inactivity and take ~30s to wake back up on the next request — fine for a casual game, just give it a moment after sharing the link.)

### Option B: Fly.io / Railway

Both work the same way — point them at this repo, set the start command to `node server.js`, and they handle the rest. No Dockerfile is required for Railway; Fly.io can use its Node buildpack (`fly launch` will detect it automatically).

### Option C: Your own VPS

```bash
git clone <your-repo-url>
cd taiwanese-poker
PORT=3000 node server.js
# or keep it running with: nohup node server.js &   (or use pm2/systemd)
```

Put it behind nginx/Caddy for HTTPS and a real domain if you want, or just share `http://<server-ip>:3000` directly for casual use.

### Option D: Quick temporary link from your own laptop

If you just want to host a single game night without deploying anywhere:

```bash
node server.js
```

then use a tunneling tool like `ngrok http 3000` (or `cloudflared tunnel --url http://localhost:3000`) to get a temporary public URL to share with friends.

## Customizing the rules

- **Point values / category rules**: `lib/game.js` — `POINTS = { one: 1, two: 2, four: 3 }` and the `evaluatePlayer` function (which construction rule each hand type uses).
- **Hand ranking / ties**: `lib/poker.js` — `evaluate5` computes standard poker hand rankings; `compareScores` does lexicographic comparison. Exact ties currently push (see `computeResults` in `lib/game.js` — a `cmp === 0` from `compareScores` results in no point change).
- **Homerun bonus size / definition**: `computeResults` in `lib/game.js` — currently a clean sweep doubles the board (`STANDARD_BOARD_TOTAL` bonus); change the multiplier or the sweep condition there.
- **Scoop bonuses, different point values, suit-based tiebreaks, more players**: all straightforward to add in those two files; the rest of the app (server + client) just consumes whatever `computeResults` returns.

## Strategy research (experiments/solve/)

This folder has a set of standalone Node scripts (no dependencies beyond `lib/poker.js`) that try to answer "what's the optimal way to split your 7 cards?" via iterative best-response simulation — build a pool of hands, solve each hand's best split against a field playing randomly, then use that as the new field and resolve, repeating until it stabilizes. See the scripts' comments for details; `analyze.js` compares rounds for convergence. This isn't needed to run the game — it's the research behind the strategy notes in this README, the Practice Mode opponent (see below), and the chat that produced this project.

There are two parallel tracks here: a **standard-rules** solve (`solve_round.js`/`solve_fixed.js`, scored with `pointsFromEvals`) and a **homerun-rules** solve (`solve_round_hr.js`/`solve_fixed_hr.js`, scored with `pointsHomerun`) — since homerun scoring changes the best split for a meaningful chunk of hands (a split that sets up more clean sweeps can beat a higher-raw-EV split once the bonus is live), these aren't the same equilibrium and are kept as separate pipelines/files throughout. `public/opponent-pool.json` — the pool Practice Mode actually plays against — is built exclusively from the **homerun-rules** solve (`round5000_hr.json` + `round5_hr.json`, merged by `build_opponent_pool_hr.js`), since homerun scoring is always on in the live game now.

The homerun-rules pipeline went through one correction worth knowing about: `round1_hr_legacy_perboard.json` through `round3_hr_legacy_perboard.json` were solved under an earlier, incorrect per-board reading of the rule (doubling whichever single board you swept 3-for-3, rather than requiring a sweep of all 6 comparisons across both boards before doubling the whole 12-point match total). `common.js`'s `pointsHomerun` has since been fixed to match `lib/game.js`'s actual `computeResults` logic exactly, and `round1_hr.json` through `round5_hr.json` are a full 5-round re-solve under the corrected rule, on a dedicated **400-hand** pool (`pool400_hr.json`) at `M=60` trials/round — a bigger field than the standard track's 120-hand `pool.json`, so the round-5 population that the scale-up below best-responds to is better sampled. `analyze_hr.js` reports the same convergence metrics as `analyze.js` for this corrected run: mean EV per round settles out around 0.60–0.73 (rounds 3–5), broadly the same shape and magnitude as the standard solve's 0.52–0.63 — the homerun modifier doesn't make the game converge any less cleanly than standard scoring does, it just lands on a different (and, for a meaningful fraction of hands, different-looking) equilibrium split. From there, `round5000_hr.json` scales that converged round-5 field out to **5000** fresh example hands (via `solve_fixed_hr.js`, chunked into 200-hand pieces — see `chunk_hr_*.json`), drawn from a 10,000-hand focal pool (`pool10000_hr.json`) so the set can be extended further later without re-solving any of it. An earlier, smaller corrected-rule run — 120-hand pool with a 1000-hand scale-up — is kept alongside as the `*_pool120.json` files for comparison.

## Project structure

```
server.js               HTTP server: static file hosting + room/game API + SSE push
lib/poker.js             5-card hand evaluator, deck/shuffle, hand-construction rules
                         (UMD-wrapped — also served directly to the browser for Practice Mode).
                         evaluate5() is the readable reference; eval5i() is the integer-packed
                         hot path that Practice Mode and the bots actually run.
lib/game.js              Dealing, assignment validation, scoring across all players
lib/bot.js               GTO bot seats: solves its own 1/2/4 split each hand, chunked
public/index.html        App shell (landing / lobby / arranging / results / practice screens)
public/style.css         Styling
public/sound.js          Every cue, synthesised at play time through one bus
public/tomato.js         The tomato: a modelled fruit and a generated splat, on one canvas
public/client.js         Client logic: fetch() for actions, EventSource for live updates,
                         plus Practice Mode's client-side EV engine
public/opponent-pool.json Pre-solved (hand, split) pairs powering every Practice mode
tests/poker.test.js      Dependency-free sanity tests (run with `node tests/poker.test.js`)
tests/bot.test.js        Dependency-free bot split-quality tests
tests/bots_api.test.js   Dependency-free bot-seat tests over real HTTP + SSE
tests/tomato_api.test.js Tomato gating over real HTTP + SSE (dependency-free)
tests/ready_api.test.js  Ready-check rules over real HTTP + SSE (dependency-free)
tests/table_ui.test.js   Reload, touch, dark mode, ready check, tomatoes (real Chromium)
tests/sound.test.js      Every cue rendered offline and measured (real Chromium)
tests/eval5i.test.js     Exhaustive proof that eval5i matches evaluate5 over all 2,598,960
                         five-card hands (dependency-free, ~20s)
tests/duel_reveal.test.js    Slow showdown reveal: duel/scoreboard reconciliation (Chromium)
tests/ui_coherence.test.js   Design-token layer, segmented-control unity, focus + affordances
tests/practice_ui.test.js    Practice drills end-to-end UI test (real Chromium via playwright)
tests/precision_ui.test.js   EV precision presets + delta-table equivalence (real Chromium)
tests/lobby_bots_ui.test.js  Lobby bot controls UI test (real Chromium via playwright)
```
