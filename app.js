'use strict';

/* =========================================================
 * Commander Turn Timer — plain JS PWA, state in localStorage
 * ========================================================= */

const LAST_TURN = 99999;           // open-ended last entry
const KEY_PROFILES = 'ctt.profiles';
const KEY_GAME = 'ctt.game';
const KEY_SETUP = 'ctt.lastSetup';
const KEY_HISTORY = 'ctt.history';
const DEFAULT_HOLD_SECONDS = 4;
const DEFAULT_LIFE = 40;
const NO_TIMER = '__none__';          // setup choice: life counter only
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 8;

/* ---------- storage helpers ---------- */
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full/blocked */ }
  },
  remove(key) {
    try { localStorage.removeItem(key); } catch { /* ignore */ }
  },
};

if (navigator.storage && navigator.storage.persist) {
  navigator.storage.persist().catch(() => {});
}

/* ---------- time formatting ---------- */
function formatMs(ms) {
  // Round up so a fresh 3:00 shows 3:00 and 0 is reached exactly at zero.
  const negative = ms < 0;
  const totalSec = negative ? Math.floor(-ms / 1000) : Math.ceil(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return (negative && totalSec > 0 ? '−' : '') + m + ':' + String(s).padStart(2, '0');
}

function formatSec(sec) {
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
}

function parseTime(str) {
  const t = String(str).trim();
  let m = /^(\d{1,3}):([0-5]?\d)$/.exec(t);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = /^(\d{1,3})$/.exec(t);           // plain number = minutes
  if (m) return Number(m[1]) * 60;
  return NaN;
}

/* ---------- profiles ---------- */
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function defaultProfile() {
  return {
    id: 'default',
    name: 'Default',
    holdSeconds: DEFAULT_HOLD_SECONDS,
    entries: [
      { untilTurn: 4, seconds: 180 },
      { untilTurn: 5, seconds: 210 },
      { untilTurn: 6, seconds: 240 },
      { untilTurn: LAST_TURN, seconds: 360 },
    ],
  };
}

function loadProfiles() {
  const list = store.get(KEY_PROFILES, null);
  if (!Array.isArray(list) || list.length === 0) {
    const initial = [defaultProfile()];
    store.set(KEY_PROFILES, initial);
    return initial;
  }
  for (const p of list) {
    if (!Number.isFinite(p.holdSeconds)) p.holdSeconds = DEFAULT_HOLD_SECONDS;
  }
  return list;
}

function saveProfiles(list) { store.set(KEY_PROFILES, list); }

function secondsForTurn(entries, turn) {
  for (const e of entries) {
    if (turn <= e.untilTurn) return e.seconds;
  }
  return entries[entries.length - 1].seconds;
}

function profileSummary(entries) {
  let from = 1;
  return entries.map((e) => {
    const range = e.untilTurn >= LAST_TURN
      ? `turn ${from}+`
      : (from === e.untilTurn ? `turn ${from}` : `turns ${from}–${e.untilTurn}`);
    from = e.untilTurn + 1;
    return `${range}: ${formatSec(e.seconds)}`;
  }).join(' · ');
}

/* ---------- DOM ---------- */
const $ = (id) => document.getElementById(id);
const screens = ['menu', 'setup', 'profiles', 'editor', 'game', 'end', 'history', 'detail'];

function show(name) {
  for (const s of screens) $('screen-' + s).classList.toggle('hidden', s !== name);
  document.body.classList.remove('overtime');
  if (name === 'game') { acquireWakeLock(); } else { releaseWakeLock(); }
  editMode = false;                  // leaving a screen always ends repositioning
  renderBars(true);                  // also hides the cards when no game is on screen
  if (name !== 'game') { const l = $('cmdlist-layer'); if (l) l.classList.add('hidden'); }
  if (name === 'menu') renderMenu();
  window.scrollTo(0, 0);
}

document.querySelectorAll('[data-back]').forEach((b) => {
  b.addEventListener('click', () => show(b.dataset.back));
});

/* ---------- MENU ---------- */
function renderMenu() {
  $('btn-resume').classList.toggle('hidden', !store.get(KEY_GAME, null));
}
$('btn-new-game').addEventListener('click', openSetup);
$('btn-profiles').addEventListener('click', openProfiles);
$('btn-history').addEventListener('click', openHistory);
$('btn-resume').addEventListener('click', () => {
  if (loadGame()) show('game');
});

/* ---------- PLAYER LOOK (color + icon) ---------- */
const PLAYER_COLORS = [
  '#4aa3ff', '#ff5c5c', '#4ade80', '#fbbf24', '#a78bfa',
  '#f472b6', '#2dd4bf', '#fb923c', '#e8e4d8', '#94a3b8',
];
const PLAYER_ICONS = [
  '🐉', '🧙', '⚔️', '🛡️', '🔥', '💧', '🌲', '💀',
  '☀️', '🌙', '⚡', '🦁', '🐺', '🦅', '👑', '🍄',
  '🐙', '🕷️', '🦄', '🤖', '👻', '🌸', '❄️', '🎲',
];

function defaultLook(i) {
  return { color: PLAYER_COLORS[i % PLAYER_COLORS.length], icon: PLAYER_ICONS[i % PLAYER_ICONS.length] };
}

// Small round badge: icon on the player's color.
function makeBadge(color, icon, size = 'md') {
  const b = document.createElement('span');
  b.className = 'badge badge-' + size;
  b.style.setProperty('--pc', color);
  b.textContent = icon;
  return b;
}

// Color/icon of player p in a game or history record (older records have none).
function lookOf(g, p) {
  const d = defaultLook(p);
  return {
    color: (g.colors && g.colors[p]) || d.color,
    icon: (g.icons && g.icons[p]) || d.icon,
  };
}

/* ---------- SETUP ---------- */
let setupCount = 4;
let setupPlayers = [];   // always MAX_PLAYERS slots: { name, color, icon }; first setupCount are in the game

function loadSetupPlayers(last) {
  const saved = last && Array.isArray(last.players) ? last.players
    : (last && Array.isArray(last.names) ? last.names.map((name) => ({ name })) : []);   // older versions
  const out = [];
  for (let i = 0; i < MAX_PLAYERS; i++) {
    const p = saved[i] || {};
    const d = defaultLook(i);
    out.push({
      name: typeof p.name === 'string' ? p.name : '',
      color: PLAYER_COLORS.includes(p.color) ? p.color : d.color,
      icon: PLAYER_ICONS.includes(p.icon) ? p.icon : d.icon,
    });
  }
  return out;
}

function openSetup() {
  const last = store.get(KEY_SETUP, null);
  setupCount = last && last.count ? last.count : 4;
  $('setup-life').value = last && Number.isInteger(last.startingLife) ? last.startingLife : DEFAULT_LIFE;
  setupPlayers = loadSetupPlayers(last);
  const profiles = loadProfiles();
  const sel = $('setup-profile');
  sel.innerHTML = '';
  for (const p of profiles) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.name;
    sel.appendChild(o);
  }
  const none = document.createElement('option');
  none.value = NO_TIMER;
  none.textContent = 'No timer (life counter only)';
  sel.appendChild(none);
  // Always propose a timed profile (the last one used, otherwise the first/default one).
  if (last && profiles.some((p) => p.id === last.profileId)) sel.value = last.profileId;
  renderSetup();
  show('setup');
}

function renderSetup() {
  $('players-count').textContent = setupCount;
  $('players-dec').disabled = setupCount <= MIN_PLAYERS;
  $('players-inc').disabled = setupCount >= MAX_PLAYERS;
  const box = $('player-names');
  box.innerHTML = '';
  for (let i = 0; i < setupCount; i++) {
    const pl = setupPlayers[i];
    const row = document.createElement('div');
    row.className = 'setup-row';
    row.style.setProperty('--pc', pl.color);

    const handle = document.createElement('div');
    handle.className = 'drag-handle';
    handle.textContent = '☰';
    handle.setAttribute('aria-label', 'Drag to reorder');
    handle.addEventListener('pointerdown', (e) => startDrag(e, row, i));

    const badgeBtn = document.createElement('button');
    badgeBtn.className = 'badge-btn';
    badgeBtn.setAttribute('aria-label', 'Choose color and icon');
    badgeBtn.appendChild(makeBadge(pl.color, pl.icon, 'lg'));
    badgeBtn.addEventListener('click', () => openLookPicker(i));

    const inp = document.createElement('input');
    inp.type = 'text';
    inp.maxLength = 30;
    inp.placeholder = `Player ${i + 1} (optional name)`;
    inp.value = pl.name;
    inp.addEventListener('input', () => { pl.name = inp.value; });

    row.append(handle, badgeBtn, inp);
    box.appendChild(row);
  }
  const choice = $('setup-profile').value;
  const p = loadProfiles().find((x) => x.id === choice);
  $('setup-profile-summary').textContent = choice === NO_TIMER
    ? 'Life counter only: no timer, no turns, nothing saved to the history.'
    : (p ? profileSummary(p.entries) : '');
}

/* Drag to reorder (pointer events, so it works with touch). */
function startDrag(e, row, fromIndex) {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  e.preventDefault();
  const box = $('player-names');
  const rows = [...box.children];
  const rects = rows.map((r) => r.getBoundingClientRect());
  const startY = e.clientY;
  let target = fromIndex;
  row.classList.add('dragging');
  e.target.setPointerCapture(e.pointerId);

  const onMove = (ev) => {
    const dy = ev.clientY - startY;
    row.style.transform = `translateY(${dy}px)`;
    const center = rects[fromIndex].top + rects[fromIndex].height / 2 + dy;
    target = rects.findIndex((r) => center < r.top + r.height / 2);
    if (target === -1) target = rows.length - 1;
    else if (target > fromIndex) target -= 1;
    // Shift the other rows to preview the drop position.
    const h = rects[fromIndex].height + 8;
    rows.forEach((r, j) => {
      if (j === fromIndex) return;
      let shift = 0;
      if (fromIndex < target && j > fromIndex && j <= target) shift = -h;
      if (fromIndex > target && j >= target && j < fromIndex) shift = h;
      r.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  };
  const onUp = () => {
    e.target.removeEventListener('pointermove', onMove);
    e.target.removeEventListener('pointerup', onUp);
    e.target.removeEventListener('pointercancel', onUp);
    if (target !== fromIndex) {
      const [moved] = setupPlayers.splice(fromIndex, 1);
      setupPlayers.splice(target, 0, moved);
    }
    renderSetup();
  };
  e.target.addEventListener('pointermove', onMove);
  e.target.addEventListener('pointerup', onUp);
  e.target.addEventListener('pointercancel', onUp);
}

/* Color + icon picker (bottom sheet). */
let pickerIndex = null;

function openLookPicker(i) {
  pickerIndex = i;
  renderLookPicker();
  $('look-sheet').classList.remove('hidden');
}

function renderLookPicker() {
  const pl = setupPlayers[pickerIndex];
  $('look-preview').innerHTML = '';
  $('look-preview').appendChild(makeBadge(pl.color, pl.icon, 'xl'));
  $('look-name').textContent = pl.name.trim() || `Player ${pickerIndex + 1}`;
  const colors = $('look-colors');
  colors.innerHTML = '';
  for (const c of PLAYER_COLORS) {
    const b = document.createElement('button');
    b.className = 'swatch' + (c === pl.color ? ' selected' : '');
    b.style.background = c;
    b.setAttribute('aria-label', 'Color ' + c);
    b.addEventListener('click', () => { pl.color = c; renderLookPicker(); });
    colors.appendChild(b);
  }
  const icons = $('look-icons');
  icons.innerHTML = '';
  for (const ic of PLAYER_ICONS) {
    const b = document.createElement('button');
    b.className = 'icon-opt' + (ic === pl.icon ? ' selected' : '');
    b.textContent = ic;
    b.addEventListener('click', () => { pl.icon = ic; renderLookPicker(); });
    icons.appendChild(b);
  }
}

function closeLookPicker() {
  $('look-sheet').classList.add('hidden');
  pickerIndex = null;
  renderSetup();
}
$('look-done').addEventListener('click', closeLookPicker);
$('look-sheet').addEventListener('click', (e) => { if (e.target.id === 'look-sheet') closeLookPicker(); });

$('players-dec').addEventListener('click', () => { if (setupCount > MIN_PLAYERS) { setupCount--; renderSetup(); } });
$('players-inc').addEventListener('click', () => { if (setupCount < MAX_PLAYERS) { setupCount++; renderSetup(); } });
$('setup-profile').addEventListener('change', renderSetup);

$('btn-start').addEventListener('click', () => {
  const choice = $('setup-profile').value;
  const profile = choice === NO_TIMER ? null : loadProfiles().find((x) => x.id === choice);
  if (choice !== NO_TIMER && !profile) return;
  const startingLife = Number($('setup-life').value);
  if (!Number.isInteger(startingLife) || startingLife < 1 || startingLife > 999) {
    $('setup-life').focus();
    $('setup-life').classList.add('invalid');
    return;
  }
  $('setup-life').classList.remove('invalid');
  const players = setupPlayers.slice(0, setupCount).map((pl, i) => ({
    name: pl.name.trim() || `Player ${i + 1}`,
    color: pl.color,
    icon: pl.icon,
  }));
  // Remember all slots (also the ones beyond the current count) for the next game.
  const prev = store.get(KEY_SETUP, null);
  store.set(KEY_SETUP, {
    count: setupCount,
    players: setupPlayers.map((pl) => ({ ...pl })),
    // "No timer" is never remembered as the proposed choice.
    profileId: profile ? profile.id : (prev && prev.profileId),
    startingLife,
  });
  startGame(players, profile, startingLife);
});

/* ---------- PROFILES LIST ---------- */
function openProfiles() {
  const list = $('profile-list');
  list.innerHTML = '';
  for (const p of loadProfiles()) {
    const li = document.createElement('li');
    const t = document.createElement('div');
    t.className = 'title';
    t.textContent = p.name;
    const s = document.createElement('div');
    s.className = 'muted small';
    s.textContent = profileSummary(p.entries) + ` · hold ${p.holdSeconds} s to reset`;
    li.append(t, s);
    li.addEventListener('click', () => openEditor(p.id));
    list.appendChild(li);
  }
  show('profiles');
}

$('btn-add-profile').addEventListener('click', () => openEditor(null));

/* ---------- PROFILE EDITOR ---------- */
let editingId = null;

function openEditor(id) {
  const profiles = loadProfiles();
  const p = id ? profiles.find((x) => x.id === id) : null;
  editingId = p ? p.id : null;
  const base = p || { name: 'New profile', holdSeconds: DEFAULT_HOLD_SECONDS, entries: defaultProfile().entries };
  $('editor-name').value = base.name;
  $('editor-hold').value = base.holdSeconds;
  $('editor-rows').innerHTML = '';
  for (const e of base.entries) addEditorRow(e.untilTurn, e.seconds);
  refreshEditorRows();
  $('editor-error').classList.add('hidden');
  $('editor-delete').classList.toggle('hidden', !p || profiles.length <= 1);
  show('editor');
}

function addEditorRow(untilTurn, seconds) {
  const row = document.createElement('div');
  row.className = 'row';

  const turnCell = document.createElement('div');
  const turnInput = document.createElement('input');
  turnInput.type = 'number';
  turnInput.inputMode = 'numeric';
  turnInput.min = '1';
  turnInput.className = 'turn-input';
  turnInput.value = untilTurn >= LAST_TURN ? '' : untilTurn;
  const fixed = document.createElement('div');
  fixed.className = 'fixed';
  fixed.textContent = 'rest of game';
  turnCell.append(turnInput, fixed);

  const timeInput = document.createElement('input');
  timeInput.type = 'text';
  timeInput.inputMode = 'numeric';
  timeInput.placeholder = 'm:ss';
  timeInput.className = 'time-input';
  timeInput.value = formatSec(seconds);

  const del = document.createElement('button');
  del.className = 'btn del';
  del.textContent = '✕';
  del.setAttribute('aria-label', 'Delete row');
  del.addEventListener('click', () => { row.remove(); refreshEditorRows(); });

  row.append(turnCell, timeInput, del);
  $('editor-rows').appendChild(row);
}

// The last row is always "rest of game"; only it hides the turn input.
function refreshEditorRows() {
  const rows = [...$('editor-rows').children];
  rows.forEach((row, i) => {
    const isLast = i === rows.length - 1;
    const inp = row.querySelector('.turn-input');
    row.querySelector('.fixed').classList.toggle('hidden', !isLast);
    inp.classList.toggle('hidden', isLast);
    row.querySelector('.del').style.visibility = rows.length > 1 ? 'visible' : 'hidden';
    if (!isLast && !inp.value) {
      const prev = i > 0 ? Number(rows[i - 1].querySelector('.turn-input').value) || 0 : 0;
      inp.value = prev + 1;
    }
  });
}

$('editor-add-row').addEventListener('click', () => {
  const rows = [...$('editor-rows').children];
  // Insert a new row before the "rest of game" row.
  const last = rows[rows.length - 1];
  const prevTurn = rows.length > 1 ? Number(rows[rows.length - 2].querySelector('.turn-input').value) || 0 : 0;
  const lastTime = last ? parseTime(last.querySelector('.time-input').value) : 180;
  addEditorRow(prevTurn + 1, Number.isFinite(lastTime) ? lastTime : 180);
  const newRow = $('editor-rows').lastElementChild;
  if (last) $('editor-rows').insertBefore(newRow, last);
  refreshEditorRows();
});

function readEditor() {
  const name = $('editor-name').value.trim();
  if (!name) return { error: 'Please enter a profile name.' };
  const rows = [...$('editor-rows').children];
  if (rows.length === 0) return { error: 'Add at least one row.' };
  const entries = [];
  let prev = 0;
  for (let i = 0; i < rows.length; i++) {
    const isLast = i === rows.length - 1;
    const seconds = parseTime(rows[i].querySelector('.time-input').value);
    if (!Number.isFinite(seconds) || seconds <= 0) return { error: `Row ${i + 1}: enter a time like 3:00.` };
    let untilTurn = LAST_TURN;
    if (!isLast) {
      untilTurn = Number(rows[i].querySelector('.turn-input').value);
      if (!Number.isInteger(untilTurn) || untilTurn < 1) return { error: `Row ${i + 1}: “Until turn” must be a whole number.` };
      if (untilTurn <= prev) return { error: `Row ${i + 1}: turns must increase from row to row.` };
    }
    entries.push({ untilTurn, seconds });
    prev = untilTurn;
  }
  const holdSeconds = Number($('editor-hold').value);
  if (!Number.isInteger(holdSeconds) || holdSeconds < 1 || holdSeconds > 30) {
    return { error: 'Hold to reset: enter whole seconds between 1 and 30.' };
  }
  return { name, entries, holdSeconds };
}

$('editor-save').addEventListener('click', () => {
  const res = readEditor();
  if (res.error) {
    $('editor-error').textContent = res.error;
    $('editor-error').classList.remove('hidden');
    return;
  }
  const profiles = loadProfiles();
  if (editingId) {
    const p = profiles.find((x) => x.id === editingId);
    p.name = res.name;
    p.entries = res.entries;
    p.holdSeconds = res.holdSeconds;
  } else {
    profiles.push({ id: uid(), name: res.name, holdSeconds: res.holdSeconds, entries: res.entries });
  }
  saveProfiles(profiles);
  openProfiles();
});

$('editor-cancel').addEventListener('click', openProfiles);

armConfirm($('editor-delete'), 'Tap again to delete', () => {
  const profiles = loadProfiles().filter((x) => x.id !== editingId);
  if (profiles.length === 0) return;
  saveProfiles(profiles);
  openProfiles();
});

/* Two-tap confirmation (avoids blocking browser dialogs). */
function armConfirm(btn, confirmText, action) {
  let timer = null;
  const original = btn.textContent;
  btn.addEventListener('click', () => {
    if (btn.classList.contains('confirm')) {
      clearTimeout(timer);
      btn.classList.remove('confirm');
      btn.textContent = original;
      action();
      return;
    }
    btn.classList.add('confirm');
    btn.textContent = confirmText;
    timer = setTimeout(() => {
      btn.classList.remove('confirm');
      btn.textContent = original;
    }, 3000);
  });
}


/* ---------- GAME ---------- */
/*
 * game = {
 *   id, startedAt,
 *   players: [names], profileName, entries: [...], holdSeconds,   (profile snapshot)
 *   turn, player,                     (1-based turn, 0-based player)
 *   remainingMs, runningSince,        (countdown; runningSince = epoch ms | null)
 *   usedMs,                           (real running time of the current player's turn, pauses excluded)
 *   alerted,                          (vibration done for this countdown)
 *   startingLife, life: [n per player], out: [turn eliminated | null per player],
 *   log: [{ turn, player, ms, life: [...] }],   (completed player-turns; life snapshot at Next)
 *   history: [{ turn, player, remainingMs, usedMs, alerted }]   (undo stack)
 * }
 */
let game = null;
let rafId = null;

function now() { return Date.now(); }

function elapsedSinceStart() {
  return game.runningSince == null ? 0 : now() - game.runningSince;
}
function currentRemaining() {
  return game ? game.remainingMs - elapsedSinceStart() : 0;
}
function currentUsed() {
  return game ? game.usedMs + elapsedSinceStart() : 0;
}

// Fold the running segment into remainingMs/usedMs and pause.
function settle() {
  const e = elapsedSinceStart();
  game.remainingMs -= e;
  game.usedMs += e;
  game.runningSince = null;
}

function saveGame() { if (game) store.set(KEY_GAME, game); }

function loadGame() {
  const g = store.get(KEY_GAME, null);
  if (!g || !Array.isArray(g.players) || !Array.isArray(g.entries)) return false;
  // Fill fields missing from games saved by older versions.
  g.id = g.id || uid();
  g.startedAt = g.startedAt || now();
  g.holdSeconds = Number.isFinite(g.holdSeconds) ? g.holdSeconds : DEFAULT_HOLD_SECONDS;
  g.usedMs = g.usedMs || 0;
  g.log = Array.isArray(g.log) ? g.log : [];
  g.history = (g.history || []).map((h) => ({ usedMs: 0, ...h }));
  g.startingLife = Number.isInteger(g.startingLife) ? g.startingLife : DEFAULT_LIFE;
  if (!Array.isArray(g.life) || g.life.length !== g.players.length) g.life = g.players.map(() => g.startingLife);
  if (!Array.isArray(g.out) || g.out.length !== g.players.length) g.out = g.players.map(() => null);
  if (!Array.isArray(g.colors) || g.colors.length !== g.players.length) g.colors = g.players.map((_, i) => defaultLook(i).color);
  if (!Array.isArray(g.icons) || g.icons.length !== g.players.length) g.icons = g.players.map((_, i) => defaultLook(i).icon);
  if (!Array.isArray(g.cmd) || g.cmd.length !== g.players.length) g.cmd = g.players.map(() => g.players.map(() => 0));
  game = g;
  renderGame();
  startTicking();
  return true;
}

function startGame(players, profile, startingLife = DEFAULT_LIFE) {
  const names = players.map((pl) => pl.name);
  const noTimer = !profile;
  game = {
    noTimer,
    id: uid(),
    startedAt: now(),
    players: names,
    colors: players.map((pl) => pl.color),
    icons: players.map((pl) => pl.icon),
    profileName: noTimer ? 'Life counter' : profile.name,
    entries: noTimer ? [{ untilTurn: LAST_TURN, seconds: 0 }] : profile.entries.map((e) => ({ ...e })),
    holdSeconds: noTimer ? DEFAULT_HOLD_SECONDS : (profile.holdSeconds || DEFAULT_HOLD_SECONDS),
    turn: 1,
    player: 0,
    remainingMs: noTimer ? 0 : secondsForTurn(profile.entries, 1) * 1000,
    runningSince: null,
    usedMs: 0,
    alerted: false,
    startingLife,
    life: names.map(() => startingLife),
    out: names.map(() => null),
    cmd: names.map(() => names.map(() => 0)),   // cmd[target][source] = commander damage taken
    log: [],
    history: [],
  };
  saveGame();
  renderGame();
  startTicking();
  show('game');
}

function toggleRunning() {
  if (!game) return;
  if (game.noTimer) return;
  if (game.runningSince == null) {
    game.runningSince = now();
  } else {
    settle();
  }
  saveGame();
  renderGame();
}

function nextPlayer() {
  if (!game) return;
  if (game.noTimer) return;
  settle();
  game.log.push({ turn: game.turn, player: game.player, ms: game.usedMs, life: game.life.slice() });
  game.history.push({
    turn: game.turn,
    player: game.player,
    remainingMs: game.remainingMs,
    usedMs: game.usedMs,
    alerted: game.alerted,
  });

  // Advance to the next player still in the game; passing the last seat starts a new turn.
  const n = game.players.length;
  const anyActive = game.out.some((o) => o == null);
  let steps = 0;
  do {
    game.player += 1;
    if (game.player >= n) {
      game.player = 0;
      game.turn += 1;
    }
    steps += 1;
  } while (anyActive && game.out[game.player] != null && steps <= n);
  game.remainingMs = secondsForTurn(game.entries, game.turn) * 1000;
  game.usedMs = 0;
  game.runningSince = now();
  game.alerted = false;
  saveGame();
  renderGame();
}

function undo() {
  if (!game || game.history.length === 0) return;
  if (game.noTimer) return;
  const prev = game.history.pop();
  game.log.pop();
  game.turn = prev.turn;
  game.player = prev.player;
  game.remainingMs = prev.remainingMs;
  game.usedMs = prev.usedMs;
  game.runningSince = null;          // restored paused
  game.alerted = prev.alerted || prev.remainingMs <= 0;
  saveGame();
  renderGame();
}

/* Reset the current player's countdown to this turn's time (paused).
 * Time already spent in this turn stays counted in usedMs. */
function resetTimer() {
  if (!game) return;
  if (game.noTimer) return;
  settle();
  game.remainingMs = secondsForTurn(game.entries, game.turn) * 1000;
  game.alerted = false;
  saveGame();
  renderGame();
  if (navigator.vibrate) navigator.vibrate(150);
}

function renderGame() {
  if (!game) return;
  $('screen-game').classList.toggle('no-timer', !!game.noTimer);
  $('game-turn').textContent = game.turn;
  const look = lookOf(game, game.player);
  const gp = $('game-player');
  gp.innerHTML = '';
  gp.append(makeBadge(look.color, look.icon, 'lg'), Object.assign(document.createElement('span'), { textContent: game.players[game.player] }));
  gp.style.color = look.color;
  $('screen-game').style.setProperty('--pc', look.color);
  $('game-profile').textContent = game.profileName;
  $('btn-layout-game').classList.toggle('hidden', editMode);
  renderLifeStrip(false);
  $('btn-undo').classList.toggle('invisible', game.history.length === 0);
  const running = game.runningSince != null;
  $('game-timer').classList.toggle('paused', !running);
  $('game-hint').textContent = (running ? 'Tap the timer to pause' : 'Tap the timer to start')
    + ` · hold ${game.holdSeconds} s to reset`;
  $('hold-bar').style.transitionDuration = game.holdSeconds + 's';
  renderTimer();
}

function renderTimer() {
  if (!game || game.noTimer) return;
  const ms = currentRemaining();
  const text = formatMs(ms);
  const el = $('game-timer');
  if (el.textContent !== text) {
    el.textContent = text;
    el.classList.toggle('long', text.length >= 6);
    el.classList.toggle('mid', text.length === 5);   // e.g. 10:00 or −0:05
  }
  const over = ms <= 0;
  if (!$('screen-game').classList.contains('hidden')) {
    document.body.classList.toggle('overtime', over);
  }
  renderRing(ms, over);
  if (over && game.runningSince != null && !game.alerted) {
    game.alerted = true;
    saveGame();
    if (navigator.vibrate) navigator.vibrate([400, 200, 400]);
  }
}

/* Countdown ring round the Next player button: full at the start of the turn, empties as the
 * time runs out; full and red in overtime. */
const RING_C = 2 * Math.PI * 36;   // circumference of the r=36 ring
function renderRing(ms, over) {
  const ring = $('ring-prog');
  const total = secondsForTurn(game.entries, game.turn) * 1000;
  const frac = over ? 1 : Math.max(0, Math.min(1, ms / total));
  ring.style.strokeDasharray = `${RING_C}`;
  ring.style.strokeDashoffset = `${RING_C * (1 - frac)}`;
  const btn = $('btn-next');
  btn.classList.toggle('over', over);
  btn.classList.toggle('paused', game.runningSince == null);
}

function tick() {
  renderTimer();
  rafId = requestAnimationFrame(tick);
}
function startTicking() { if (rafId == null) rafId = requestAnimationFrame(tick); }
function stopTicking() { if (rafId != null) cancelAnimationFrame(rafId); rafId = null; }

/* Tap = start/pause, hold N s (profile setting) = reset. */
let holdTimer = null;
let holdFired = false;
let holdStartedAt = 0;

function holdStart(e) {
  if (!game || game.noTimer || (e.pointerType === 'mouse' && e.button !== 0)) return;
  holdFired = false;
  holdStartedAt = now();
  clearTimeout(holdTimer);
  const track = $('hold-bar').parentElement;
  track.classList.remove('holding');
  void track.offsetWidth;            // restart the CSS transition
  track.classList.add('holding');
  holdTimer = setTimeout(() => {
    holdTimer = null;
    holdFired = true;
    track.classList.remove('holding');
    resetTimer();
  }, game.holdSeconds * 1000);
}

function holdEnd() {
  if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
  $('hold-bar').parentElement.classList.remove('holding');
}

const timerEl = $('game-timer');
timerEl.addEventListener('pointerdown', holdStart);
timerEl.addEventListener('pointerup', holdEnd);
timerEl.addEventListener('pointercancel', holdEnd);
timerEl.addEventListener('pointerleave', holdEnd);
timerEl.addEventListener('contextmenu', (e) => e.preventDefault());
timerEl.addEventListener('click', () => {
  if (holdFired) { holdFired = false; return; }   // the long press already acted
  // A press longer than a tap that was released early is an aborted reset: do nothing.
  if (holdStartedAt && now() - holdStartedAt > 600) return;
  toggleRunning();
});

$('btn-next').addEventListener('click', nextPlayer);
$('btn-undo').addEventListener('click', undo);
armConfirm($('btn-end'), 'Tap again to end', () => {
  if (game && game.noTimer) finishGame(false);   // life counter only: nothing to save
  else openEndScreen();
});

/* ---------- LIFE ---------- */

let editMode = false;
let topZ = 1;                      // bar being moved/rotated comes to the front

function changeLife(p, delta) {
  if (!game) return;
  trackLifeChange(p);
  game.life[p] += delta;
  saveGame();
  refreshLife();
}

/* Running total popup: every −/+ press joins the current "change" of that player; the popup shows
 * the total since the first press (e.g. −7) with an undo button, and closes CHANGE_WINDOW_MS after
 * the last press. */
const CHANGE_WINDOW_MS = 3000;
const lifeChanges = {};   // per player: { start, timer }

function trackLifeChange(p) {
  let ch = lifeChanges[p];
  if (!ch) ch = lifeChanges[p] = { start: game.life[p], timer: null };
  clearTimeout(ch.timer);
  ch.timer = setTimeout(() => { delete lifeChanges[p]; refreshLife(); }, CHANGE_WINDOW_MS);
}

function undoLifeChange(p) {
  const ch = lifeChanges[p];
  if (!game || !ch) return;
  clearTimeout(ch.timer);
  game.life[p] = ch.start;
  delete lifeChanges[p];
  saveGame();
  refreshLife();
}

function updateChangePopup(row, p) {
  const pop = row.querySelector('.delta-pop');
  if (!pop) return;
  const ch = lifeChanges[p];
  pop.classList.toggle('show', !!ch);
  if (!ch) return;
  const d = game.life[p] - ch.start;
  pop.querySelector('.delta-val').textContent = d > 0 ? `+${d}` : d < 0 ? `−${-d}` : '±0';
  pop.classList.toggle('pos', d > 0);
  pop.classList.toggle('neg', d < 0);
  pop.querySelector('.delta-undo').disabled = d === 0;
}

function toggleOut(p) {
  if (!game) return;
  game.out[p] = game.out[p] == null ? game.turn : null;
  saveGame();
  refreshLife();
}

/* +/− buttons: press = ±1, keep pressed = repeat faster. */
function attachPm(btn, p, delta) {
  let delay = null;
  let interval = null;
  const stop = () => {
    clearTimeout(delay); clearInterval(interval);
    delay = interval = null;
  };
  btn.addEventListener('pointerdown', (e) => {
    if (editMode || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    stop();
    changeLife(p, delta);
    delay = setTimeout(() => { interval = setInterval(() => changeLife(p, delta), 90); }, 450);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => btn.addEventListener(ev, stop));
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}

/* One player's life row (used by the list and by the free bars).
 * Tapping the player's icon/name opens a small menu (remove from / put back in the turn order). */
function createLifeRow(p) {
  const name = game.players[p];
  const row = document.createElement('div');
  row.className = 'life-row';
  row.dataset.p = p;
  const look = lookOf(game, p);
  row.style.setProperty('--pc', look.color);
  const nm = document.createElement('button');
  nm.className = 'name';
  nm.setAttribute('aria-label', `${name}: player options`);
  nm.append(makeBadge(look.color, look.icon, 'sm'), Object.assign(document.createElement('span'), { textContent: name }));
  nm.addEventListener('click', () => {
    if (editMode || nm.dataset.dragged) { delete nm.dataset.dragged; return; }
    openPlayerMenu(p);
  });
  nm.addEventListener('pointerdown', (e) => startCmdDrag(e, nm, p));
  const minus = document.createElement('button');
  minus.className = 'btn pm minus';
  minus.textContent = '−';
  minus.setAttribute('aria-label', `Decrease ${name}'s life`);
  const val = document.createElement('div');
  val.className = 'life-val';
  const plus = document.createElement('button');
  plus.className = 'btn pm plus';
  plus.textContent = '+';
  plus.setAttribute('aria-label', `Increase ${name}'s life`);
  attachPm(minus, p, -1);
  attachPm(plus, p, +1);
  // Shield: shown when the player has taken commander damage; opens the list.
  const shield = document.createElement('button');
  shield.className = 'cmd-icon hidden';
  shield.innerHTML = SHIELD_SVG;
  shield.setAttribute('aria-label', `${name}: commander damage taken`);
  shield.addEventListener('pointerdown', (e) => e.stopPropagation());
  shield.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!editMode) openCmdList(p, row);
  });
  // The content sits in an inner body, so a corner card can turn it 45° inside its square.
  const body = document.createElement('div');
  body.className = 'card-body';
  // Running life-change popup (total since the first −/+ press, with undo); inside the body,
  // so it turns with the content of corner cards.
  const pop = document.createElement('div');
  pop.className = 'delta-pop';
  const pv = document.createElement('span');
  pv.className = 'delta-val';
  const undoBtn = document.createElement('button');
  undoBtn.className = 'delta-undo';
  undoBtn.textContent = '↶';
  undoBtn.setAttribute('aria-label', `Undo this change to ${name}'s life`);
  undoBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  undoBtn.addEventListener('click', (e) => { e.stopPropagation(); undoLifeChange(p); });
  pop.append(pv, undoBtn);
  body.append(nm, minus, val, plus, shield, pop);
  row.append(body);
  return row;
}

const SHIELD_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">'
  + '<path fill="currentColor" d="M12 2 4 5v6c0 5.2 3.4 9.9 8 11 4.6-1.1 8-5.8 8-11V5l-8-3z"/></svg>';

function updateLifeRow(row, p) {
  row.classList.toggle('current', !game.noTimer && p === game.player);
  row.classList.toggle('out', game.out[p] != null);
  const val = row.querySelector('.life-val');
  val.textContent = game.life[p];
  val.classList.toggle('low', game.life[p] <= 0);
  updateChangePopup(row, p);
  const taken = game.cmd[p];
  const shield = row.querySelector('.cmd-icon');
  shield.classList.toggle('hidden', !taken.some((d) => d > 0));
  row.classList.toggle('has-cmd', taken.some((d) => d > 0));   // name leaves room for the shield
  shield.classList.toggle('lethal', taken.some((d) => d >= CMD_LETHAL));
}

/* Commander damage list: a small popup next to the card, turned the same way as the card. */
let cmdListPlayer = null;

function openCmdList(p, row) {
  cmdListPlayer = p;
  const box = $('cmdlist');
  const list = $('cmdlist-rows');
  list.innerHTML = '';
  const look = lookOf(game, p);
  $('cmdlist-title').textContent = game.players[p];
  $('cmdlist-title').style.color = look.color;
  // One editable row per attacker. Rows stay while the popup is open, even at 0, so a mistake
  // can be fixed in both directions.
  game.cmd[p].forEach((dmg, src) => {
    if (dmg <= 0) return;
    const sl = lookOf(game, src);
    const line = document.createElement('div');
    line.className = 'cmd-line';
    line.dataset.src = src;
    const minus = Object.assign(document.createElement('button'), { className: 'btn cmd-step', textContent: '−' });
    const plus = Object.assign(document.createElement('button'), { className: 'btn cmd-step', textContent: '+' });
    minus.setAttribute('aria-label', `Less commander damage from ${game.players[src]}`);
    plus.setAttribute('aria-label', `More commander damage from ${game.players[src]}`);
    attachRepeatPress(minus, () => editCmd(p, src, -1));
    attachRepeatPress(plus, () => editCmd(p, src, +1));
    line.append(
      makeBadge(sl.color, sl.icon, 'xs'),
      Object.assign(document.createElement('span'), { className: 'cmd-name', textContent: game.players[src] }),
      minus,
      Object.assign(document.createElement('span'), { className: 'cmd-val' }),
      plus,
    );
    list.appendChild(line);
  });
  updateCmdListValues();
  $('cmdlist-layer').classList.remove('hidden');
  // Same orientation as the card's content; placed beside the card, towards the centre.
  const rot = cardContentRotation(row, p);
  const rad = (rot * Math.PI) / 180;
  const up = { x: Math.sin(rad), y: -Math.cos(rad) };          // the card's "up", in screen space
  const r = row.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  box.style.transform = 'none';
  const bw = box.offsetWidth;
  const bh = box.offsetHeight;
  const reachCard = (Math.abs(up.x) * r.width + Math.abs(up.y) * r.height) / 2;
  const c = Math.abs(Math.cos(rad));
  const sn = Math.abs(Math.sin(rad));
  const hw = (bw * c + bh * sn) / 2;
  const hh = (bw * sn + bh * c) / 2;
  const onScreen = (px, py) => ({
    x: Math.min(window.innerWidth - hw - 4, Math.max(hw + 4, px)),
    y: Math.min(window.innerHeight - hh - 4, Math.max(hh + 4, py)),
  });
  // Move out along the card's "up" to the nearest spot that covers no card; when the screen is too
  // crowded for that, use the spot that covers the fewest cards (nearest first).
  const cards = visibleCardPolygons().filter((q) => !polygonsOverlap(q, rectPolygon(cx, cy, 2, 2, 0)));
  // Candidates: further out along "up" and sideways along the card; score = cards covered first,
  // then distance from the preferred spot right in front of the card.
  const side = { x: Math.cos(rad), y: Math.sin(rad) };
  const d0 = reachCard + bh / 2 + 8;
  let best = null;
  let bestScore = Infinity;
  for (let d = d0; d < d0 + 320; d += 12) {
    for (let k = 0; k <= 32; k++) {
      const off = (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 12;          // 0, -12, 12, -24, 24 …
      const pt = onScreen(cx + up.x * d + side.x * off, cy + up.y * d + side.y * off);
      const poly = rectPolygon(pt.x, pt.y, bw, bh, rot);
      const hits = cards.filter((q) => polygonsOverlap(poly, q)).length;
      const score = hits * 10000 + (d - d0) + Math.abs(off);
      if (score < bestScore) { best = pt; bestScore = score; }
    }
  }
  const x = best.x;
  const y = best.y;
  box.style.left = x + 'px';
  box.style.top = y + 'px';
  box.style.transform = `translate(-50%, -50%) rotate(${rot}deg)`;
}

/* Edit a commander damage total from the list: + adds damage and takes the same life,
 * − removes damage and gives the life back (never below 0). */
function editCmd(dst, src, delta) {
  if (!game) return;
  const old = game.cmd[dst][src];
  const total = Math.max(0, old + delta);
  if (total === old) return;
  game.cmd[dst][src] = total;
  game.life[dst] -= total - old;
  saveGame();
  updateCmdListValues();
  refreshLife();
}

function updateCmdListValues() {
  if (cmdListPlayer == null || !game) return;
  $('cmdlist-rows').querySelectorAll('.cmd-line').forEach((line) => {
    const dmg = game.cmd[cmdListPlayer][Number(line.dataset.src)];
    line.querySelector('.cmd-val').textContent = dmg;
    line.classList.toggle('lethal', dmg >= CMD_LETHAL);
    line.classList.toggle('zero', dmg === 0);
  });
}

/* Press = one step, keep pressed = repeat. */
function attachRepeatPress(btn, fn) {
  let delay = null;
  let interval = null;
  const stop = () => { clearTimeout(delay); clearInterval(interval); delay = interval = null; };
  btn.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    stop();
    fn();
    delay = setTimeout(() => { interval = setInterval(fn, 110); }, 450);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => btn.addEventListener(ev, stop));
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}

/* Geometry helpers: the 4 corners of a rotated rectangle, and an overlap test (separating axes). */
function rectPolygon(cx, cy, w, h, deg) {
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]]
    .map(([x, y]) => [cx + x * c - y * s, cy + x * s + y * c]);
}

function polygonsOverlap(P, Q) {
  for (const poly of [P, Q]) {
    for (let i = 0; i < 4; i++) {
      const [x1, y1] = poly[i];
      const [x2, y2] = poly[(i + 1) % 4];
      const nx = y2 - y1;
      const ny = x1 - x2;
      const pa = P.map(([x, y]) => nx * x + ny * y);
      const qa = Q.map(([x, y]) => nx * x + ny * y);
      if (Math.max(...pa) <= Math.min(...qa) + 1 || Math.max(...qa) <= Math.min(...pa) + 1) return false;
    }
  }
  return true;
}

// Every player card on screen (default grid or docked), as a polygon.
function visibleCardPolygons() {
  const rows = [...document.querySelectorAll('#bars-layer .life-row, #life-strip .life-row')];
  return rows.filter((el) => el.offsetParent !== null || el.classList.contains('free-bar')).map((el) => {
    const m = new DOMMatrix(getComputedStyle(el).transform);
    const deg = (Math.atan2(m.b, m.a) * 180) / Math.PI;
    const sc = Math.hypot(m.a, m.b) || 1;
    const r = el.getBoundingClientRect();
    return rectPolygon(r.left + r.width / 2, r.top + r.height / 2, el.offsetWidth * sc, el.offsetHeight * sc, deg);
  }).filter((q) => q.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)));
}

function closeCmdList() {
  $('cmdlist-layer').classList.add('hidden');
  cmdListPlayer = null;
}
$('cmdlist-close').addEventListener('click', closeCmdList);
$('cmdlist-layer').addEventListener('click', (e) => { if (e.target.id === 'cmdlist-layer') closeCmdList(); });

/* Player menu popup */
let menuPlayer = null;

function openPlayerMenu(p) {
  menuPlayer = p;
  const look = lookOf(game, p);
  const head = $('pmenu-head');
  head.innerHTML = '';
  head.append(makeBadge(look.color, look.icon, 'lg'), Object.assign(document.createElement('strong'), { textContent: game.players[p] }));
  const isOut = game.out[p] != null;
  $('pmenu-status').textContent = isOut
    ? (game.noTimer ? 'Marked as lost' : `Out since turn ${game.out[p]}`)
    : `Life ${game.life[p]}`;
  const btn = $('pmenu-out');
  btn.textContent = isOut ? 'Put back in the game'
    : (game.noTimer ? 'Mark as lost' : 'Remove from turn order (lost)');
  btn.className = 'btn btn-wide ' + (isOut ? 'btn-primary' : 'btn-danger-solid');
  $('player-menu').classList.remove('hidden');
}

function closePlayerMenu() {
  $('player-menu').classList.add('hidden');
  menuPlayer = null;
}

$('pmenu-out').addEventListener('click', () => {
  if (menuPlayer != null) toggleOut(menuPlayer);
  closePlayerMenu();
});
$('pmenu-cancel').addEventListener('click', closePlayerMenu);
$('player-menu').addEventListener('click', (e) => { if (e.target.id === 'player-menu') closePlayerMenu(); });

function refreshLife() {
  if (game) renderLifeStrip(false);
}

/* Timer screen without a custom layout: full player widgets in their default position
 * (a grid above the Undo / Next buttons). */
function renderLifeStrip(rebuild) {
  if (!game) return;
  const strip = $('life-strip');
  if (rebuild || strip.children.length !== game.players.length) {
    strip.innerHTML = '';
    game.players.forEach((_, p) => {
      const w = createLifeRow(p);
      w.classList.add('mini-bar');
      strip.appendChild(w);
    });
  }
  [...strip.children].forEach((w, p) => updateLifeRow(w, p));
  renderBars(rebuild);
}

/* ---------- COMMANDER DAMAGE ---------- */
const CMD_LETHAL = 21;

/* Drag from a player's name to another player's widget to deal commander damage. */
function startCmdDrag(e, nameBtn, src) {
  if (editMode || (e.pointerType === 'mouse' && e.button !== 0)) return;
  const sx = e.clientX;
  const sy = e.clientY;
  const look = lookOf(game, src);
  const svg = $('cmd-line-layer');
  const line = $('cmd-line');
  const dot = $('cmd-dot');
  let dragging = false;
  let target = null;
  const origin = nameBtn.querySelector('.badge').getBoundingClientRect();
  const ox = origin.left + origin.width / 2;
  const oy = origin.top + origin.height / 2;

  const setTarget = (t) => {
    if (target === t) return;
    document.querySelectorAll('.life-row.drop-target').forEach((r) => r.classList.remove('drop-target'));
    target = t;
    if (t) t.classList.add('drop-target');
  };
  const move = (ev) => {
    if (!dragging) {
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 10) return;
      dragging = true;
      nameBtn.dataset.dragged = '1';
      svg.classList.remove('hidden');
      line.setAttribute('stroke', look.color);
      dot.setAttribute('fill', look.color);
      line.setAttribute('x1', ox);
      line.setAttribute('y1', oy);
    }
    line.setAttribute('x2', ev.clientX);
    line.setAttribute('y2', ev.clientY);
    dot.setAttribute('cx', ev.clientX);
    dot.setAttribute('cy', ev.clientY);
    const el = document.elementFromPoint(ev.clientX, ev.clientY);
    const row = el && el.closest('.life-row');
    setTarget(row && Number(row.dataset.p) !== src ? row : null);
  };
  const up = () => {
    nameBtn.removeEventListener('pointermove', move);
    nameBtn.removeEventListener('pointerup', up);
    nameBtn.removeEventListener('pointercancel', cancel);
    svg.classList.add('hidden');
    const t = target;
    setTarget(null);
    if (dragging && t) openCmdPopup(src, Number(t.dataset.p));
    // A real drag must not also count as a tap on the name.
    if (dragging) setTimeout(() => { delete nameBtn.dataset.dragged; }, 400);
  };
  const cancel = () => { target = null; up(); };
  nameBtn.setPointerCapture(e.pointerId);
  nameBtn.addEventListener('pointermove', move);
  nameBtn.addEventListener('pointerup', up);
  nameBtn.addEventListener('pointercancel', cancel);
}

/* Popup: amount of this hit (−/+), preview of the new total and life. */
let cmdSrc = null;
let cmdDst = null;
let cmdAmount = 0;

function openCmdPopup(src, dst) {
  cmdSrc = src;
  cmdDst = dst;
  cmdAmount = 0;
  const ls = lookOf(game, src);
  const ld = lookOf(game, dst);
  const head = $('cmd-head');
  head.innerHTML = '';
  head.append(
    makeBadge(ls.color, ls.icon, 'md'),
    Object.assign(document.createElement('strong'), { textContent: game.players[src] }),
    Object.assign(document.createElement('span'), { className: 'muted', textContent: '→' }),
    makeBadge(ld.color, ld.icon, 'md'),
    Object.assign(document.createElement('strong'), { textContent: game.players[dst] }),
  );
  renderCmdPopup();
  $('cmd-popup').classList.remove('hidden');
}

function cmdPreview() {
  const old = game.cmd[cmdDst][cmdSrc];
  const total = Math.max(0, old + cmdAmount);
  const delta = total - old;                 // what actually changes (never below 0 total)
  return { old, total, delta, life: game.life[cmdDst] - delta };
}

function renderCmdPopup() {
  const pv = cmdPreview();
  $('cmd-amount').textContent = (cmdAmount > 0 ? '+' : '') + cmdAmount;
  $('cmd-total').textContent = `Commander damage: ${pv.old} → ${pv.total}`;
  $('cmd-life').textContent = `${game.players[cmdDst]}'s life: ${game.life[cmdDst]} → ${pv.life}`;
  const lethal = pv.total >= CMD_LETHAL;
  $('cmd-warning').classList.toggle('hidden', !lethal);
  $('cmd-warning').textContent = `${CMD_LETHAL}+ commander damage: ${game.players[cmdDst]} loses.`;
  const canRemove = lethal && game.out[cmdDst] == null;
  $('cmd-save-out').classList.toggle('hidden', !canRemove);
  $('cmd-save-out').textContent = game.noTimer
    ? `Save and mark ${game.players[cmdDst]} as lost`
    : `Save and remove ${game.players[cmdDst]}`;
  $('cmd-save').disabled = pv.delta === 0;
}

function applyCmd(removeTarget) {
  const pv = cmdPreview();
  if (pv.delta !== 0) {
    game.cmd[cmdDst][cmdSrc] = pv.total;
    game.life[cmdDst] -= pv.delta;
  }
  if (removeTarget && game.out[cmdDst] == null) game.out[cmdDst] = game.turn;
  saveGame();
  closeCmdPopup();
  refreshLife();
}

function closeCmdPopup() {
  $('cmd-popup').classList.add('hidden');
  cmdSrc = cmdDst = null;
}

function attachStepper(btn, delta) {
  let delay = null;
  let interval = null;
  const step = () => { cmdAmount += delta; renderCmdPopup(); };
  const stop = () => { clearTimeout(delay); clearInterval(interval); delay = interval = null; };
  btn.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    stop();
    step();
    delay = setTimeout(() => { interval = setInterval(step, 90); }, 450);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => btn.addEventListener(ev, stop));
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}
attachStepper($('cmd-minus'), -1);
attachStepper($('cmd-plus'), +1);
$('cmd-save').addEventListener('click', () => applyCmd(false));
$('cmd-save-out').addEventListener('click', () => applyCmd(true));
$('cmd-cancel').addEventListener('click', closeCmdPopup);
$('cmd-popup').addEventListener('click', (e) => { if (e.target.id === 'cmd-popup') closeCmdPopup(); });

/* ---------- DOCKED PLAYER CARDS (custom layout) ----------
 * Cards are attached to the sides of the play area (between the header and the Undo/Next buttons):
 * no gap, square corners and the player's colour band on the attached side, content facing the
 * player sitting on that side: bottom 0°, left 90°, top 180°, right 270°.
 * Near a corner a card becomes a square corner card attached to both sides, with its content
 * turned 45° towards the corner.
 * Stored per card as { edge, t, scale }: edge = bottom/left/top/right or bl/tl/tr/br (corners);
 * t = 0…1 along a side, left→right (top/bottom) or top→bottom (left/right). */
const KEY_SIDE_LAYOUT = 'ctt.sideLayout';   // separate from the free layout of earlier versions
// Rotation of the card itself. Locally the attached side is always the card's bottom
// (corner cards: bottom + left), so one set of styles works on every side.
const EDGE_ROT = { bottom: 0, left: 90, top: 180, right: 270, bl: 0, tl: 90, tr: 180, br: 270 };
const CORNERS = ['bl', 'tl', 'tr', 'br'];
const isCorner = (edge) => CORNERS.includes(edge);
const EDGE_GAP = 0;                         // cards touch the side they are attached to

function getLayout() {
  if (!game) return null;
  const l = store.get(KEY_SIDE_LAYOUT, {})[game.players.length];
  return Array.isArray(l) && l.length === game.players.length && l.every((c) => c && EDGE_ROT[c.edge] != null)
    ? l : null;
}

function setLayout(layout) {
  const all = store.get(KEY_SIDE_LAYOUT, {});
  if (layout) all[game.players.length] = layout; else delete all[game.players.length];
  store.set(KEY_SIDE_LAYOUT, all);
}

function visibleGameScreen() {
  if (!$('screen-game').classList.contains('hidden')) return 'game';
  return null;
}

// The play area the cards are attached to: below the header, down to the bottom of the screen.
function playArea() {
  const header = $('screen-game').querySelector('.game-bar').getBoundingClientRect();
  const bottom = window.innerHeight;   // Undo/Next sit in the middle now, so cards reach the bottom edge
  return {
    left: EDGE_GAP,
    right: window.innerWidth - EDGE_GAP,
    top: header.bottom + EDGE_GAP,
    bottom: bottom - EDGE_GAP,
  };
}

// Side length of a corner card at 100%: the square that holds the 45°-turned content.
function cornerSide(bar) {
  const body = bar.querySelector('.card-body');
  return Math.ceil((body.offsetWidth + body.offsetHeight) / Math.SQRT2) + 6;
}

let cornerCache = null;   // corner size at 100% (for keeping side cards out of the corners)
function cornerSize() {
  if (cornerCache) return cornerCache;
  const probe = createLifeRow(0);
  probe.classList.add('free-bar', 'mini-bar', 'corner');
  probe.style.visibility = 'hidden';
  $('bars-layer').classList.remove('hidden');
  $('bars-layer').appendChild(probe);
  cornerCache = cornerSide(probe);
  probe.remove();
  return cornerCache;
}

// Card size before rotation (w = along its side, h = thickness); corners are squares.
function cardSize(bar, pos) {
  const sc = pos.scale || 1;
  return { w: bar.offsetWidth * sc, h: bar.offsetHeight * sc };
}

/* Centre of a card. Left/right cards keep out of the corners, so they don't overlap the
 * top/bottom cards or the corner cards. */
function cardCenter(bar, pos) {
  const A = playArea();
  const { w, h } = cardSize(bar, pos);
  if (isCorner(pos.edge)) {
    return {
      x: pos.edge === 'bl' || pos.edge === 'tl' ? A.left + w / 2 : A.right - w / 2,
      y: pos.edge === 'tl' || pos.edge === 'tr' ? A.top + h / 2 : A.bottom - h / 2,
    };
  }
  const t = Math.min(1, Math.max(0, pos.t));
  if (pos.edge === 'bottom' || pos.edge === 'top') {
    const span = Math.max(0, A.right - A.left - w);
    const x = A.left + w / 2 + t * span;
    return { x, y: pos.edge === 'bottom' ? A.bottom - h / 2 : A.top + h / 2 };
  }
  const clear = Math.max(h, cornerSize());
  const from = A.top + clear;
  const span = Math.max(0, A.bottom - clear - from - w);
  const y = from + w / 2 + t * span;
  return { x: pos.edge === 'left' ? A.left + h / 2 : A.right - h / 2, y };
}

// Where a card goes for a finger at (px, py): a corner if the finger is in one, else the nearest side.
function snapToSide(bar, pos, px, py) {
  const A = playArea();
  const zone = cornerSize() * (pos.scale || 1);
  const nearL = px - A.left < zone;
  const nearR = A.right - px < zone;
  const nearT = py - A.top < zone;
  const nearB = A.bottom - py < zone;
  if ((nearL || nearR) && (nearT || nearB)) {
    return { edge: (nearT ? 't' : 'b') + (nearL ? 'l' : 'r'), t: 0 };
  }
  setCardShape(bar, 'bottom');                  // measure as a side card
  const { w, h } = cardSize(bar, pos);
  const d = { left: px - A.left, right: A.right - px, top: py - A.top, bottom: A.bottom - py };
  const edge = Object.keys(d).reduce((a, b) => (d[b] < d[a] ? b : a));
  let t;
  if (edge === 'bottom' || edge === 'top') {
    const span = A.right - A.left - w;
    t = span > 0 ? (px - A.left - w / 2) / span : 0.5;
  } else {
    const clear = Math.max(h, cornerSize());
    const from = A.top + clear;
    const span = A.bottom - clear - from - w;
    t = span > 0 ? (py - from - w / 2) / span : 0.5;
  }
  return { edge, t: Math.round(Math.min(1, Math.max(0, t)) * 1000) / 1000 };
}

// Side card vs square corner card.
function setCardShape(bar, edge) {
  const corner = isCorner(edge);
  bar.classList.toggle('corner', corner);
  if (corner) {
    bar.style.width = '';
    bar.style.height = '';
    const side = cornerSide(bar) + 'px';
    bar.style.width = side;
    bar.style.height = side;
  } else {
    bar.style.width = '';
    bar.style.height = '';
  }
}

// Screen rotation of a card's content (used to turn its commander damage popup the same way).
function cardContentRotation(row, p) {
  if (!row.classList.contains('free-bar')) return 0;
  const lay = getLayout();
  const pos = lay && lay[p];
  if (!pos) return 0;
  return EDGE_ROT[pos.edge] + (isCorner(pos.edge) ? 45 : 0);
}

function placeBar(bar, pos) {
  setCardShape(bar, pos.edge);
  const c = cardCenter(bar, pos);
  bar.style.left = c.x + 'px';
  bar.style.top = c.y + 'px';
  bar.style.transform = `translate(-50%, -50%) rotate(${EDGE_ROT[pos.edge]}deg) scale(${pos.scale || 1})`;
}

function renderBars(rebuild) {
  const layer = $('bars-layer');
  const scr = visibleGameScreen();
  // Default: no saved layout yet → cards spread round the sides (instead of a pile under the timer).
  let autoFit = false;
  if (game && scr && !getLayout()) {
    setLayout(defaultSideLayout());
    autoFit = true;
    rebuild = true;
  }
  const layout = getLayout();
  const active = !!(game && scr && (layout || editMode));
  layer.classList.toggle('hidden', !active);
  $('screen-game').classList.toggle('docked', active);
  $('life-strip').classList.toggle('hidden', active && scr === 'game');
  $('edit-bar').classList.toggle('hidden', !(editMode && scr));
  $('screen-game').classList.toggle('layout-editing', !!(editMode && scr));
  $('btn-layout-game').classList.toggle('hidden', editMode);
  if (!active) { layer.innerHTML = ''; return; }

  if (rebuild || layer.children.length !== game.players.length) {
    layer.innerHTML = '';
    game.players.forEach((_, p) => {
      const bar = createLifeRow(p);
      bar.classList.add('free-bar', 'mini-bar');
      const size = document.createElement('button');
      size.className = 'size-btn';
      size.textContent = '⤡';
      size.setAttribute('aria-label', 'Drag to resize, tap for 100%');
      size.addEventListener('pointerdown', (e) => startResize(e, bar, p));
      bar.append(size);
      bar.addEventListener('pointerdown', (e) => startBarDrag(e, bar, p));
      layer.appendChild(bar);
    });
  }
  const lay = getLayout();
  [...layer.children].forEach((bar, p) => {
    bar.classList.toggle('editing', editMode);
    updateLifeRow(bar, p);
    if (lay) placeBar(bar, lay[p]);
  });
  if (autoFit) fitDefaultLayout(layer);
}

/* A new default layout shrinks all cards together (down to 70%) until none overlap,
 * e.g. 8 players on a small phone. */
function fitDefaultLayout(layer) {
  const lay = getLayout();
  const bars = [...layer.children];
  const overlapping = () => {
    const polys = visibleCardPolygons();
    return polys.some((a, i) => polys.some((b, j) => j > i && polygonsOverlap(a, b)));
  };
  for (let sc = 1; sc >= MIN_SCALE - 0.001; sc -= 0.05) {
    lay.forEach((pos) => { pos.scale = Math.round(sc * 100) / 100; });
    bars.forEach((bar, p) => placeBar(bar, lay[p]));
    if (!overlapping()) break;
  }
  setLayout(lay);
}

/* First layout: cards spread evenly round the sides, clockwise in turn order,
 * starting from the middle of the bottom side. */
function defaultSideLayout() {
  const A = playArea();
  const W = A.right - A.left;
  const H = A.bottom - A.top;
  const P = 2 * (W + H);
  const n = game.players.length;
  // Probe a real card for its size (snapToSide needs it).
  $('bars-layer').classList.remove('hidden');
  const probe = createLifeRow(0);
  probe.classList.add('free-bar', 'mini-bar');
  probe.style.visibility = 'hidden';
  $('bars-layer').appendChild(probe);
  const pos = { scale: 1 };
  const layout = game.players.map((_, i) => {
    // Walk the perimeter clockwise from the bottom centre: bottom → left → top → right → bottom.
    let s = (i * P) / n;
    let px;
    let py;
    const legs = [
      [W / 2, (d) => [A.left + W / 2 - d, A.bottom]],
      [H, (d) => [A.left, A.bottom - d]],
      [W, (d) => [A.left + d, A.top]],
      [H, (d) => [A.right, A.top + d]],
      [W / 2, (d) => [A.right - d, A.bottom]],
    ];
    for (const [len, at] of legs) {
      if (s <= len) { [px, py] = at(s); break; }
      s -= len;
    }
    return { ...snapToSide(probe, pos, px, py), scale: 1 };
  });
  probe.remove();
  return layout;
}

function enterEditMode() {
  if (!game) return;
  if (!getLayout()) setLayout(defaultSideLayout());
  editMode = true;
  renderLifeStrip(true);
}

function exitEditMode() {
  editMode = false;
  renderLifeStrip(true);
}

/* Resize handle: drag away from the card's centre to grow it, towards it to shrink (70%–200%);
 * tap = back to 100%. The card stays attached to its side. */
const MIN_SCALE = 0.7;
const MAX_SCALE = 2;

function startResize(e, bar, p) {
  if (!editMode || (e.pointerType === 'mouse' && e.button !== 0)) return;
  e.preventDefault();
  e.stopPropagation();
  const layout = getLayout();
  const pos = layout[p];
  const handle = e.currentTarget;
  bar.style.zIndex = ++topZ;
  const box = bar.getBoundingClientRect();
  const cx = box.left + box.width / 2;
  const cy = box.top + box.height / 2;
  const d0 = Math.max(20, Math.hypot(e.clientX - cx, e.clientY - cy));
  const s0 = pos.scale || 1;
  const sx = e.clientX;
  const sy = e.clientY;
  let moved = false;
  handle.setPointerCapture(e.pointerId);
  const move = (ev) => {
    if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
    moved = true;
    const d = Math.hypot(ev.clientX - cx, ev.clientY - cy);
    pos.scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, s0 * (d / d0)));
    placeBar(bar, pos);
  };
  const up = () => {
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', up);
    handle.removeEventListener('pointercancel', up);
    if (!moved) pos.scale = 1;
    pos.scale = Math.round(pos.scale * 100) / 100;
    placeBar(bar, pos);
    setLayout(layout);
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', up);
  handle.addEventListener('pointercancel', up);
}

/* Drag: the card follows the finger along the nearest side (and turns to face that side). */
function startBarDrag(e, bar, p) {
  if (!editMode || (e.pointerType === 'mouse' && e.button !== 0)) return;
  e.preventDefault();
  const layout = getLayout();
  const pos = layout[p];
  bar.setPointerCapture(e.pointerId);
  bar.style.zIndex = ++topZ;
  bar.classList.add('dragging');
  const move = (ev) => {
    Object.assign(pos, snapToSide(bar, pos, ev.clientX, ev.clientY));
    placeBar(bar, pos);
  };
  const up = () => {
    bar.removeEventListener('pointermove', move);
    bar.removeEventListener('pointerup', up);
    bar.removeEventListener('pointercancel', up);
    bar.classList.remove('dragging');
    setLayout(layout);
  };
  bar.addEventListener('pointermove', move);
  bar.addEventListener('pointerup', up);
  bar.addEventListener('pointercancel', up);
}

$('btn-layout-game').addEventListener('click', enterEditMode);
$('edit-done').addEventListener('click', exitEditMode);
armConfirm($('edit-reset'), 'Tap again to reset', () => {
  setLayout(null);
  exitEditMode();
});
window.addEventListener('resize', () => { cornerCache = null; if (game) renderBars(false); });

/* ---------- END OF GAME ---------- */
let pendingRecord = null;
let chosenWinner = null;

function openEndScreen() {
  if (!game) return;
  settle();
  const log = game.log.slice();
  // Include the turn in progress if any time was spent on it.
  if (game.usedMs > 0) log.push({ turn: game.turn, player: game.player, ms: game.usedMs, life: game.life.slice() });
  pendingRecord = {
    id: game.id,
    startedAt: game.startedAt,
    endedAt: now(),
    profileName: game.profileName,
    players: game.players.slice(),
    colors: game.colors.slice(),
    icons: game.icons.slice(),
    turns: log.length ? log[log.length - 1].turn : game.turn,
    winner: null,
    startingLife: game.startingLife,
    finalLife: game.life.slice(),
    cmd: game.cmd.map((r) => r.slice()),
    out: game.out.slice(),
    log,
  };
  saveGame();
  // Preselect the winner when exactly one player is still in the game.
  const left = game.out.map((o, i) => (o == null ? i : -1)).filter((i) => i >= 0);
  chosenWinner = left.length === 1 ? left[0] : null;
  renderWinnerChoices();
  $('end-summary').textContent =
    `${pendingRecord.turns} turn${pendingRecord.turns === 1 ? '' : 's'} · ` +
    `${formatDuration(sum(log.map((l) => l.ms)))} of turn time`;
  show('end');
}

function renderWinnerChoices() {
  const box = $('winner-list');
  box.innerHTML = '';
  const options = [{ idx: null, label: 'No winner / skip' }]
    .concat(pendingRecord.players.map((name, idx) => ({ idx, label: `${lookOf(pendingRecord, idx).icon} ${name}` })));
  for (const o of options) {
    const b = document.createElement('button');
    b.className = 'btn choice' + (chosenWinner === o.idx ? ' selected' : '');
    b.textContent = (chosenWinner === o.idx ? '✓ ' : '') + o.label;
    b.addEventListener('click', () => { chosenWinner = o.idx; renderWinnerChoices(); });
    box.appendChild(b);
  }
}

function finishGame(saveIt) {
  if (saveIt && pendingRecord) {
    pendingRecord.winner = chosenWinner;
    const hist = store.get(KEY_HISTORY, []);
    hist.unshift(pendingRecord);
    store.set(KEY_HISTORY, hist);
  }
  pendingRecord = null;
  game = null;
  stopTicking();
  store.remove(KEY_GAME);
  if (saveIt) openHistory(); else show('menu');
}

$('end-save').addEventListener('click', () => finishGame(true));
$('end-back').addEventListener('click', () => { pendingRecord = null; show('game'); renderGame(); });
armConfirm($('end-discard'), 'Tap again to discard', () => finishGame(false));

/* ---------- HISTORY ---------- */
function sum(arr) { return arr.reduce((a, b) => a + b, 0); }

function formatDuration(ms) {
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function formatDate(ts) {
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' })
    + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function openHistory() {
  const hist = store.get(KEY_HISTORY, []);
  const list = $('history-list');
  list.innerHTML = '';
  $('history-empty').classList.toggle('hidden', hist.length > 0);
  for (const g of hist) {
    const li = document.createElement('li');
    const t = document.createElement('div');
    t.className = 'title';
    t.textContent = formatDate(g.startedAt);
    const s1 = document.createElement('div');
    s1.className = 'small';
    s1.textContent = g.players.map((n, i) => `${i === g.winner ? '🏆 ' : ''}${lookOf(g, i).icon} ${n}`).join(', ');
    const s2 = document.createElement('div');
    s2.className = 'muted small';
    s2.textContent = `${g.turns} turns · ${formatDuration(sum(g.log.map((l) => l.ms)))} · ${g.profileName}`;
    li.append(t, s1, s2);
    li.addEventListener('click', () => openDetail(g.id));
    list.appendChild(li);
  }
  show('history');
}

let detailId = null;

function openDetail(id) {
  const g = store.get(KEY_HISTORY, []).find((x) => x.id === id);
  if (!g) return openHistory();
  detailId = id;
  $('detail-title').textContent = formatDate(g.startedAt);
  $('detail-meta').textContent =
    `${g.profileName} · ${g.turns} turns · winner: ${g.winner == null ? '—' : g.players[g.winner]}`;

  renderDetailView(g);
  show('detail');
}

let detailView = 'times';

function renderDetailView(g) {
  $('seg-times').classList.toggle('selected', detailView === 'times');
  $('seg-life').classList.toggle('selected', detailView === 'life');
  $('seg-cmd').classList.toggle('selected', detailView === 'cmd');
  const box = $('detail-table');
  box.innerHTML = '';
  const build = { life: buildLifeTable, cmd: buildCmdTable }[detailView] || buildTimesTable;
  box.appendChild(build(g));
}

function playerHeader(table, g, firstLabel) {
  const thead = table.createTHead().insertRow();
  thead.insertCell().textContent = firstLabel;
  g.players.forEach((name, i) => {
    const th = document.createElement('th');
    const out = g.out && g.out[i] != null ? ` (out T${g.out[i]})` : '';
    th.textContent = (i === g.winner ? '🏆 ' : '') + lookOf(g, i).icon + ' ' + name + out;
    th.style.color = lookOf(g, i).color;
    thead.appendChild(th);
  });
}

function buildLifeTable(g) {
  const table = document.createElement('table');
  table.className = 'times';
  playerHeader(table, g, 'After');
  const tbody = table.createTBody();
  const withLife = g.log.filter((l) => Array.isArray(l.life));
  if (!withLife.length && !g.finalLife) {
    const r = tbody.insertRow();
    const c = r.insertCell();
    c.colSpan = g.players.length + 1;
    c.textContent = 'No life data for this game.';
    return table;
  }
  const addRow = (label, life) => {
    const r = tbody.insertRow();
    r.insertCell().textContent = label;
    life.forEach((v) => {
      const c = r.insertCell();
      c.textContent = v;
      if (v <= 0) c.className = 'out-cell';
    });
  };
  if (Number.isInteger(g.startingLife)) addRow('Start', g.players.map(() => g.startingLife));
  for (const l of withLife) addRow(`T${l.turn} · ${g.players[l.player]}`, l.life);
  if (g.finalLife) {
    const tfoot = table.createTFoot();
    const r = tfoot.insertRow();
    r.insertCell().textContent = 'End';
    g.finalLife.forEach((v) => { r.insertCell().textContent = v; });
  }
  return table;
}

function buildTimesTable(g) {
  const n = g.players.length;
  const grid = {};                       // grid[turn][player] = ms
  for (const l of g.log) {
    (grid[l.turn] = grid[l.turn] || {})[l.player] = (grid[l.turn][l.player] || 0) + l.ms;
  }
  const turns = Object.keys(grid).map(Number).sort((a, b) => a - b);

  const table = document.createElement('table');
  table.className = 'times';
  playerHeader(table, g, 'Turn');
  const tbody = table.createTBody();
  for (const t of turns) {
    const r = tbody.insertRow();
    r.insertCell().textContent = t;
    for (let p = 0; p < n; p++) {
      const ms = grid[t][p];
      r.insertCell().textContent = ms == null ? '—' : formatDuration(ms);
    }
  }
  const tfoot = table.createTFoot();
  const per = g.players.map((_, p) => g.log.filter((l) => l.player === p).map((l) => l.ms));
  const addFoot = (label, fn) => {
    const r = tfoot.insertRow();
    r.insertCell().textContent = label;
    per.forEach((arr) => { r.insertCell().textContent = arr.length ? formatDuration(fn(arr)) : '—'; });
  };
  addFoot('Total', sum);
  addFoot('Avg', (a) => sum(a) / a.length);
  addFoot('Max', (a) => Math.max(...a));
  return table;
}

function currentDetail() { return store.get(KEY_HISTORY, []).find((x) => x.id === detailId); }
$('seg-times').addEventListener('click', () => { detailView = 'times'; const g = currentDetail(); if (g) renderDetailView(g); });
$('seg-life').addEventListener('click', () => { detailView = 'life'; const g = currentDetail(); if (g) renderDetailView(g); });
$('seg-cmd').addEventListener('click', () => { detailView = 'cmd'; const g = currentDetail(); if (g) renderDetailView(g); });

/* Commander damage: one row per player who took damage, one column per attacker. */
function buildCmdTable(g) {
  const table = document.createElement('table');
  table.className = 'times';
  playerHeader(table, g, 'Taken ↓ / from →');
  const tbody = table.createTBody();
  const m = Array.isArray(g.cmd) ? g.cmd : null;
  const any = m && m.some((row) => row.some((v) => v > 0));
  if (!any) {
    const c = tbody.insertRow().insertCell();
    c.colSpan = g.players.length + 1;
    c.textContent = 'No commander damage in this game.';
    return table;
  }
  m.forEach((row, dst) => {
    if (!row.some((v) => v > 0)) return;
    const r = tbody.insertRow();
    const h = r.insertCell();
    h.textContent = `${lookOf(g, dst).icon} ${g.players[dst]}`;
    h.style.color = lookOf(g, dst).color;
    row.forEach((v) => {
      const c = r.insertCell();
      c.textContent = v > 0 ? v : '—';
      if (v >= CMD_LETHAL) c.className = 'out-cell';
    });
  });
  return table;
}

$('detail-back').addEventListener('click', openHistory);
armConfirm($('detail-delete'), 'Tap again to delete', () => {
  store.set(KEY_HISTORY, store.get(KEY_HISTORY, []).filter((x) => x.id !== detailId));
  openHistory();
});

/* ---------- screen wake lock ---------- */
let wakeLock = null;
async function acquireWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch { wakeLock = null; }
}
function releaseWakeLock() {
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible'
      && !$('screen-game').classList.contains('hidden')) {
    acquireWakeLock();
  }
});

/* ---------- boot ---------- */
loadProfiles();
if (loadGame()) {
  show('game');
} else {
  show('menu');
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}
