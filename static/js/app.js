/* 六发德州 — client logic: WebSocket session, rendering, shot overlay, animations. */
(function () {
  'use strict';

  // Standalone build (dist/六发德州.html): guest-only page talking to the host
  // over the public EMQX MQTT broker instead of a local WebSocket server.
  const STANDALONE = !!window.BH_STANDALONE;

  /* ======================================================================
   * Small helpers
   * ==================================================================== */

  function $(id) { return document.getElementById(id); }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function storeGet(store, key) {
    try {
      const s = store === 'local' ? window.localStorage : window.sessionStorage;
      return s.getItem(key);
    } catch (e) { return null; }
  }
  function storeSet(store, key, value) {
    try {
      const s = store === 'local' ? window.localStorage : window.sessionStorage;
      s.setItem(key, value);
    } catch (e) { /* private mode etc. */ }
  }
  function storeRemove(store, key) {
    try {
      const s = store === 'local' ? window.localStorage : window.sessionStorage;
      s.removeItem(key);
    } catch (e) { /* ignore */ }
  }

  // Standalone guests keep their seat locally (localStorage) so closing and
  // reopening the html file still lands back at the table.
  const SESSION_STORE = STANDALONE ? 'local' : 'session';
  function sessionGet(key) { return storeGet(SESSION_STORE, key); }
  function sessionSet(key, value) { storeSet(SESSION_STORE, key, value); }
  function sessionRemove(key) { storeRemove(SESSION_STORE, key); }

  function fmtPct(n) {
    const map = { 1: '16.7%', 2: '33.3%', 3: '50%', 4: '66.7%', 5: '83.3%', 6: '100%' };
    if (map[n]) return map[n];
    return Math.round((n / 6) * 1000) / 10 + '%';
  }

  /* ======================================================================
   * Constants
   * ==================================================================== */

  const SUITS = {
    s: { sym: '♠', color: 'black', name: '黑桃' },
    h: { sym: '♥', color: 'red', name: '红桃' },
    d: { sym: '♦', color: 'red', name: '方块' },
    c: { sym: '♣', color: 'black', name: '梅花' }
  };
  const RANK_LABELS = { T: '10', J: 'J', Q: 'Q', K: 'K', A: 'A' };
  const RANK_ORDER = 'AKQJT98765432';
  const STREET_NAMES = ['翻牌前', '翻牌', '转牌', '河牌'];
  const STREET_SHORT = { 1: '翻牌', 2: '转牌', 3: '河牌' };
  const POT_HINTS = {
    1: '你弃牌或落败时开枪',
    2: '风险在上升 · 2/6',
    3: '半点风险 · 3/6',
    4: '已装大半 · 4/6',
    5: '只差一发满膛',
    6: '满膛 · 开枪必死'
  };
  const SHOT_REASON = {
    fold: '弃牌代价 · FOLD',
    showdown: '摊牌落败 · SHOWDOWN',
    tie: '最佳牌型并列 · 各自开枪'
  };

  function gunOf(st, seat) {
    const guns = (st && st.hand && st.hand.guns) || [];
    for (let i = 0; i < guns.length; i++) {
      if (guns[i].seat === seat) return guns[i];
    }
    return null;
  }

  // Same unambiguous alphabet as the server's room codes (no I/O/0/1).
  const ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function randomPlayerId() {
    const buf = new Uint32Array(7);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(buf);
    else for (let i = 0; i < buf.length; i++) buf[i] = Math.floor(Math.random() * 0x100000000);
    let out = '';
    for (let i = 0; i < buf.length; i++) out += ID_ALPHABET.charAt(buf[i] % ID_ALPHABET.length);
    return out;
  }
  const BACK_EMBLEM = '<svg viewBox="0 0 40 40" aria-hidden="true">' +
    '<circle cx="20" cy="20" r="17" fill="none" stroke="currentColor" stroke-width="1.6"/>' +
    '<circle cx="20" cy="20" r="12.5" fill="none" stroke="currentColor" stroke-width=".9" opacity=".7"/>' +
    '<circle cx="20" cy="20" r="3" fill="currentColor"/>' +
    '<circle cx="20" cy="9.6" r="2.8" fill="currentColor"/>' +
    '<circle cx="29" cy="14.8" r="2" fill="none" stroke="currentColor" stroke-width="1.4"/>' +
    '<circle cx="29" cy="25.2" r="2" fill="none" stroke="currentColor" stroke-width="1.4"/>' +
    '<circle cx="20" cy="30.4" r="2" fill="none" stroke="currentColor" stroke-width="1.4"/>' +
    '<circle cx="11" cy="25.2" r="2" fill="none" stroke="currentColor" stroke-width="1.4"/>' +
    '<circle cx="11" cy="14.8" r="2" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
  const EMPTY_GLYPH = '<svg viewBox="0 0 40 40" aria-hidden="true">' +
    '<circle cx="20" cy="20" r="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-dasharray="2.5 3"/>' +
    '<circle cx="20" cy="20" r="2.6" fill="currentColor"/></svg>';

  /* ======================================================================
   * Cards
   * ==================================================================== */

  function parseCard(code) {
    if (!code || typeof code !== 'string' || code.length < 2) return null;
    const raw = code[0];
    const suitKey = code[code.length - 1];
    const suit = SUITS[suitKey] || SUITS.s;
    return {
      raw: raw,
      rank: RANK_LABELS[raw] || raw,
      suit: suitKey,
      sym: suit.sym,
      color: suit.color,
      name: suit.name
    };
  }

  function preflopDescriptor(codes) {
    if (!Array.isArray(codes) || codes.length < 2) return '';
    const a = parseCard(codes[0]), b = parseCard(codes[1]);
    if (!a || !b) return '';
    if (a.raw === b.raw) return '口袋对 ' + a.rank;
    const ia = RANK_ORDER.indexOf(a.raw), ib = RANK_ORDER.indexOf(b.raw);
    const hi = ia <= ib ? a : b;
    const lo = ia <= ib ? b : a;
    return hi.rank + ' ' + lo.rank + ' ' + (a.suit === b.suit ? '同花' : '不同花');
  }

  function buildFront(code) {
    const c = parseCard(code);
    const front = el('div', 'card-face card-front ' + (c.color === 'red' ? 'suit-red' : 'suit-black'));
    front.dataset.rank = c.rank;
    front.dataset.suit = c.suit;
    const tl = el('div', 'card-corner card-corner--tl');
    tl.appendChild(el('span', 'card-rank', c.rank));
    tl.appendChild(el('span', 'card-suit', c.sym));
    const br = el('div', 'card-corner card-corner--br');
    br.appendChild(el('span', 'card-rank', c.rank));
    br.appendChild(el('span', 'card-suit', c.sym));
    const center = el('div', 'card-center');
    center.appendChild(el('span', 'card-suit-big', c.sym));
    front.appendChild(tl);
    front.appendChild(br);
    front.appendChild(center);
    return front;
  }

  function setCardAria(node, code) {
    const c = parseCard(code);
    if (c) node.setAttribute('aria-label', c.name + c.rank);
  }

  function fillCardFront(node, code) {
    const old = node.querySelector('.card-front');
    const front = buildFront(code);
    if (old) old.replaceWith(front);
    else node.querySelector('.card-inner').appendChild(front);
    node.dataset.code = code;
    setCardAria(node, code);
  }

  function makeCardNode(code, opts) {
    opts = opts || {};
    let cls = 'card' + (opts.down ? ' is-down' : '');
    if (opts.deal === 'up') cls += ' deal-in';
    else if (opts.deal === 'down') cls += ' deal-in-down';
    const node = el('div', cls);
    if (opts.delay) node.style.setProperty('--deal-delay', opts.delay + 'ms');
    const inner = el('div', 'card-inner');
    // Face-down cards get no front node until reveal: animating a 3D flip in
    // Chromium briefly culls the back and paints the raw front face.
    if (!opts.down) inner.appendChild(code ? buildFront(code) : el('div', 'card-face card-front'));
    const back = el('div', 'card-face card-back');
    back.innerHTML = '<div class="back-frame">' + BACK_EMBLEM + '</div>';
    inner.appendChild(back);
    node.appendChild(inner);
    if (code) {
      node.dataset.code = code;
      setCardAria(node, code);
    }
    return node;
  }

  function makeEmptyCard() {
    const node = el('div', 'card card--empty');
    node.innerHTML = EMPTY_GLYPH;
    return node;
  }

  function blankCards() {
    return {
      handKey: null,
      board: [],
      boardCount: 0,
      myHole: [],
      oppHoles: {},
      oppRevealed: {}
    };
  }

  /* ======================================================================
   * Cylinder SVG
   * ==================================================================== */

  function cylinderMarkup(bullets, opts) {
    opts = opts || {};
    const uid = opts.uid || 'cyl';
    const justLoaded = opts.justLoaded || [];
    const loaded = {};
    (bullets || []).forEach(function (n) {
      if (Number.isInteger(n) && n >= 0 && n < 6) loaded[n] = true;
    });
    const count = Object.keys(loaded).length;
    const g = function (id) { return 'url(#' + uid + '-' + id + ')'; };
    const parts = [];
    parts.push('<svg class="cylinder-svg" viewBox="0 0 200 200" role="img" aria-label="左轮 ' + count + '/6 发">');
    parts.push(
      '<defs>' +
      '<radialGradient id="' + uid + '-body" cx="38%" cy="30%" r="82%"><stop offset="0" stop-color="#5d656d"/><stop offset="0.42" stop-color="#30353a"/><stop offset="0.8" stop-color="#15171a"/><stop offset="1" stop-color="#07080a"/></radialGradient>' +
      '<radialGradient id="' + uid + '-face" cx="42%" cy="34%" r="78%"><stop offset="0" stop-color="#4a5158"/><stop offset="0.45" stop-color="#262a2e"/><stop offset="1" stop-color="#0c0e10"/></radialGradient>' +
      '<linearGradient id="' + uid + '-rim" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#aab3bb"/><stop offset="0.35" stop-color="#4a5057"/><stop offset="0.7" stop-color="#22262a"/><stop offset="1" stop-color="#070809"/></linearGradient>' +
      '<radialGradient id="' + uid + '-hole" cx="50%" cy="40%" r="62%"><stop offset="0" stop-color="#000"/><stop offset="0.55" stop-color="#040506"/><stop offset="0.86" stop-color="#0d1012"/><stop offset="1" stop-color="#272c30"/></radialGradient>' +
      '<radialGradient id="' + uid + '-brass" cx="36%" cy="30%" r="78%"><stop offset="0" stop-color="#fff3c4"/><stop offset="0.3" stop-color="#f0c877"/><stop offset="0.62" stop-color="#c18f3f"/><stop offset="0.88" stop-color="#84561b"/><stop offset="1" stop-color="#5a370d"/></radialGradient>' +
      '<radialGradient id="' + uid + '-primer" cx="40%" cy="35%" r="75%"><stop offset="0" stop-color="#f0d79a"/><stop offset="0.55" stop-color="#b98b44"/><stop offset="1" stop-color="#694514"/></radialGradient>' +
      '<radialGradient id="' + uid + '-hub" cx="38%" cy="30%" r="80%"><stop offset="0" stop-color="#7b848c"/><stop offset="0.45" stop-color="#33383d"/><stop offset="1" stop-color="#0b0c0e"/></radialGradient>' +
      '<linearGradient id="' + uid + '-pin" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff7a70"/><stop offset="0.5" stop-color="#d9353e"/><stop offset="1" stop-color="#7d121a"/></linearGradient>' +
      '</defs>'
    );
    parts.push('<g class="cyl-rotor">');
    parts.push('<circle cx="100" cy="100" r="95" fill="' + g('body') + '" stroke="#040506" stroke-width="2"/>');
    parts.push('<circle cx="100" cy="100" r="91" fill="none" stroke="' + g('rim') + '" stroke-width="2.4"/>');
    parts.push('<circle cx="100" cy="100" r="85.5" fill="none" stroke="#050608" stroke-width="2" opacity=".85"/>');
    parts.push('<circle cx="100" cy="100" r="82" fill="' + g('face') + '" stroke="#0a0b0d" stroke-width="1.5"/>');
    for (let i = 0; i < 6; i++) {
      const a = (-60 + i * 60) * Math.PI / 180;
      const fx = (100 + Math.cos(a) * 74).toFixed(2);
      const fy = (100 + Math.sin(a) * 74).toFixed(2);
      parts.push('<circle cx="' + fx + '" cy="' + fy + '" r="1.9" fill="#050607" stroke="rgba(255,255,255,.1)" stroke-width=".6"/>');
    }
    for (let i = 0; i < 6; i++) {
      const a = (-90 + i * 60) * Math.PI / 180;
      const cx = +(100 + Math.cos(a) * 47).toFixed(2);
      const cy = +(100 + Math.sin(a) * 47).toFixed(2);
      if (loaded[i]) {
        const isNew = justLoaded.indexOf(i) !== -1;
        parts.push('<g class="cyl-chamber is-loaded' + (isNew ? ' is-new' : '') + '">');
        parts.push('<circle cx="' + cx + '" cy="' + cy + '" r="18.6" fill="' + g('hole') + '" stroke="#030405" stroke-width="1.6"/>');
        parts.push('<circle class="cyl-bullet" cx="' + cx + '" cy="' + cy + '" r="16.6" fill="' + g('brass') + '" stroke="#3a2508" stroke-width="1.3"/>');
        parts.push('<circle cx="' + cx + '" cy="' + cy + '" r="12.4" fill="none" stroke="rgba(62,38,8,.55)" stroke-width="1"/>');
        parts.push('<circle class="cyl-bullet" cx="' + cx + '" cy="' + cy + '" r="5.4" fill="' + g('primer') + '" stroke="#5e3d11" stroke-width="1"/>');
        parts.push('<circle cx="' + (cx - 1.7) + '" cy="' + (cy - 1.9) + '" r="1.5" fill="#fff" opacity=".65"/>');
        parts.push('</g>');
      } else {
        parts.push('<g class="cyl-chamber is-empty">');
        parts.push('<circle cx="' + cx + '" cy="' + cy + '" r="18.6" fill="' + g('hole') + '" stroke="#2e3439" stroke-width="1.4"/>');
        parts.push('<circle cx="' + cx + '" cy="' + cy + '" r="12.5" fill="#030405" stroke="rgba(255,255,255,.05)" stroke-width="1"/>');
        parts.push('<path d="M ' + (cx - 8) + ' ' + (cy - 9) + ' A 12 12 0 0 1 ' + (cx + 5) + ' ' + (cy - 11.2) + '" fill="none" stroke="rgba(255,255,255,.1)" stroke-width="1.4" stroke-linecap="round"/>');
        parts.push('</g>');
      }
    }
    // center hub
    parts.push('<circle cx="100" cy="100" r="16" fill="' + g('hub') + '" stroke="#060708" stroke-width="2"/>');
    for (let i = 0; i < 6; i++) {
      const a = (i * 60) * Math.PI / 180;
      parts.push('<circle cx="' + (100 + Math.cos(a) * 12.6).toFixed(2) + '" cy="' + (100 + Math.sin(a) * 12.6).toFixed(2) + '" r="1" fill="#050607"/>');
    }
    parts.push('<circle cx="100" cy="100" r="10" fill="#14171a" stroke="rgba(255,255,255,.14)" stroke-width="1"/>');
    parts.push('<circle cx="100" cy="100" r="4.4" fill="#07080a" stroke="rgba(255,255,255,.1)" stroke-width="1"/>');
    parts.push('</g>');
    // static firing pin marker at 12 o'clock
    parts.push('<g class="cyl-pin">' +
      '<path d="M100 2 L111 21 L89 21 Z" fill="' + g('pin') + '" stroke="#25070a" stroke-width="1.4" stroke-linejoin="round"/>' +
      '<path d="M100 6 L104 14 L96 14 Z" fill="rgba(255,255,255,.22)"/>' +
      '</g>');
    parts.push('</svg>');
    return parts.join('');
  }

  /* ======================================================================
   * App
   * ==================================================================== */

  const App = {
    screen: 'lobby',
    ws: null,
    wantSocket: false,
    reconnectTimer: null,
    reconnectAttempts: 0,
    pingTimer: null,

    room: null,
    token: null,
    seat: null,
    name: '',
    state: null,
    prev: null,
    clockOffset: 0,
    connected: false,
    lanOrigin: null,
    mqttKey: null,
    inviteCode: null,
    inviteBase: null,
    maxPlayers: 2,
    opponentUi: {},
    opponentUiKey: null,
    pingMs: 20000,
    handshakeSeq: 0,

    pendingEntry: false,
    pendingEntryKind: null,
    pendingRoomCode: null,
    autoResuming: false,
    lobbyLoading: null,

    pendingAction: false,
    pendingStart: false,
    pendingRematch: false,

    confirmKind: null,
    leaving: false,
    leaveTimer: null,
    logOpen: false,

    soundOn: true,
    toastTimer: null,

    cards: blankCards(),
    hud: { key: null, level: 1, bullets: [], opponents: {} },
    logFirst: '',
    logCount: 0,

    shotKey: null,
    shotRunId: 0,
    shotRotor: null,
    shotAngle: 0,
    shotWaits: [],

    /* ------------------------------ init ------------------------------ */

    init: function () {
      this.bind();
      this.restoreSound();
      if (STANDALONE) {
        this.pingMs = 4000;
        this.applyGuestOnlyUi();
      } else {
        this.fetchServerInfo();
      }
      this.screen = 'lobby';
      document.body.dataset.screen = 'lobby';

      let savedName = storeGet('local', 'bh.name') || '';
      if (savedName === '无名赌徒') savedName = '';
      $('name-input').value = savedName || randomPlayerId();

      const params = new URLSearchParams(window.location.search);
      const savedRoom = sessionGet('bh.room') || '';
      if (STANDALONE) {
        // Invite link (...?c=123456): join that table straight away.
        let linkCode = (params.get('c') || '').replace(/\D/g, '').slice(0, 6);
        if (linkCode.length !== 6) linkCode = '';
        if (linkCode) $('code-input').value = linkCode;
        if (savedRoom && linkCode && savedRoom !== linkCode) {
          sessionRemove('bh.room');
          sessionRemove('bh.token.' + savedRoom);
        }
        const token = savedRoom ? sessionGet('bh.token.' + savedRoom) : '';
        if (savedRoom && token && (!linkCode || linkCode === savedRoom)) {
          this.mqttKey = savedRoom;
          this.autoResuming = true;
          this.pendingEntry = true;
          this.pendingEntryKind = 'resume';
          this.pendingRoomCode = savedRoom;
          this.lobbyLoading = 'resume';
          this.setLobbyLoading('resume');
          this.setLobbyNote('正在回到牌桌…', 'info');
          this.connect({ type: 'hello', action: 'resume', room: savedRoom, token: token });
        } else if (linkCode) {
          this.joinRoom();
          if (this.pendingEntry) this.setLobbyNote('正在进入牌局…', 'info');
        }
      } else {
        const urlRoom = (params.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
        if (urlRoom) $('code-input').value = urlRoom;
        const canResume = !!(urlRoom && savedRoom === urlRoom);
        if (canResume) {
          const token = sessionGet('bh.token.' + urlRoom);
          if (token) {
            this.autoResuming = true;
            this.pendingEntry = true;
            this.pendingEntryKind = 'resume';
            this.pendingRoomCode = urlRoom;
            this.lobbyLoading = 'resume';
            this.setLobbyLoading('resume');
            this.setLobbyNote('正在回到牌桌…', 'info');
            this.connect({ type: 'hello', action: 'resume', room: urlRoom, token: token });
          }
        } else if (savedRoom) {
          sessionRemove('bh.room');
        }
      }

      const self = this;
      window.setInterval(function () { self.tickTimers(); }, 500);
    },

    applyGuestOnlyUi: function () {
      $('btn-create').hidden = true;
      $('max-players-field').hidden = true;
      const divider = document.querySelector('#screen-lobby .or-divider span');
      if (divider) divider.textContent = '输入房主发给你的邀请码加入';
      const input = $('code-input');
      input.maxLength = 6;
      input.placeholder = '6 位数字邀请码';
      input.setAttribute('aria-label', '6 位数字邀请码');
      input.setAttribute('inputmode', 'numeric');
    },

    bind: function () {
      const self = this;

      // Unlock audio on first user gesture
      document.addEventListener('pointerdown', function () {
        if (self.soundOn) Sound.unlock();
      }, { capture: true });

      // Lobby
      $('btn-create').addEventListener('click', function () { self.createRoom(); });
      $('btn-join').addEventListener('click', function () { self.joinRoom(); });

      $('name-input').addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          if (STANDALONE) self.joinRoom();
          else self.createRoom();
        }
      });
      $('code-input').addEventListener('input', function () {
        if (STANDALONE) {
          const digits = this.value.replace(/\D/g, '').slice(0, 6);
          if (this.value !== digits) this.value = digits;
          return;
        }
        const code = this.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
        if (this.value !== code) this.value = code;
      });
      $('code-input').addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          self.joinRoom();
        }
      });

      $('lobby-sound-btn').addEventListener('click', function () { self.toggleSound(); });
      $('game-sound-btn').addEventListener('click', function () { self.toggleSound(); });
      $('lobby-voice-btn').addEventListener('click', function () { self.openVoiceSettings(); });
      $('game-voice-btn').addEventListener('click', function () { self.openVoiceSettings(); });
      $('voice-close-btn').addEventListener('click', function () { self.closeVoiceSettings(); });
      $('voice-done-btn').addEventListener('click', function () { self.closeVoiceSettings(); });
      Array.prototype.forEach.call(document.querySelectorAll('[data-voice-setting]'), function (input) {
        input.addEventListener('change', function () {
          const kind = input.getAttribute('data-voice-setting');
          Sound.setVoiceEnabled(kind, input.checked);
          self.syncVoiceControls();
          if (input.checked) Sound.announce(kind);
        });
      });

      $('lobby-rules-btn').addEventListener('click', function () { self.openRules(); });
      $('lobby-rules-more').addEventListener('click', function () { self.openRules(); });
      $('game-rules-btn').addEventListener('click', function () { self.openRules(); });
      $('rules-close-btn').addEventListener('click', function () { self.closeRules(); });
      $('rules-ok-btn').addEventListener('click', function () { self.closeRules(); });

      // Static backdrop / close hooks
      const closeHooks = document.querySelectorAll('[data-close]');
      Array.prototype.forEach.call(closeHooks, function (node) {
        node.addEventListener('click', function () {
          const which = node.getAttribute('data-close');
          if (which === 'rules') self.closeRules();
          else if (which === 'confirm') self.cancelConfirm();
          else if (which === 'voice') self.closeVoiceSettings();
        });
      });

      // Confirm modal
      $('confirm-cancel').addEventListener('click', function () { self.cancelConfirm(); });
      $('confirm-ok').addEventListener('click', function () { self.confirmOk(); });

      // Game header
      $('room-chip').addEventListener('click', function () { self.copyInvite(); });
      $('waiting-code-btn').addEventListener('click', function () { self.copyInvite(); });
      $('btn-leave').addEventListener('click', function () { self.askLeave(); });

      // Mobile log drawer
      $('log-toggle-btn').addEventListener('click', function () { self.setLogOpen(true); });
      $('log-close-btn').addEventListener('click', function () { self.setLogOpen(false); });
      $('log-backdrop').addEventListener('click', function () { self.setLogOpen(false); });

      // Action bar
      $('btn-start').addEventListener('click', function () { self.sendStart(); });
      $('btn-fold').addEventListener('click', function () { self.openConfirm('fold'); });
      $('btn-check').addEventListener('click', function () { self.triggerCheckButton(); });
      $('btn-raise').addEventListener('click', function () { self.sendAction('raise'); });
      $('btn-allin').addEventListener('click', function () { self.openConfirm('allin'); });

      // Gameover overlay
      $('btn-rematch').addEventListener('click', function () { self.sendRematch(); });
      $('btn-go-lobby').addEventListener('click', function () { self.leaveRoom(); });

      window.addEventListener('keydown', function (e) { self.onKeyDown(e); });
    },

    serverNow: function () {
      return Date.now() + (this.clockOffset || 0);
    },

    /* ------------------------------ sound ------------------------------ */

    restoreSound: function () {
      let on = true;
      try { on = window.localStorage.getItem('bh.sound') !== '0'; } catch (e) { on = true; }
      this.soundOn = on;
      Sound.setEnabled(on);
      this.syncSoundButtons();
    },

    toggleSound: function () {
      this.soundOn = !this.soundOn;
      if (this.soundOn) Sound.unlock();
      Sound.setEnabled(this.soundOn);
      storeSet('local', 'bh.sound', this.soundOn ? '1' : '0');
      this.syncSoundButtons();
      this.syncVoiceControls();
      if (this.soundOn) Sound.ui();
    },

    syncSoundButtons: function () {
      const muted = !this.soundOn;
      const buttons = document.querySelectorAll('.sound-btn');
      Array.prototype.forEach.call(buttons, function (b) {
        b.classList.toggle('is-muted', muted);
        b.setAttribute('aria-pressed', muted ? 'false' : 'true');
        b.title = muted ? '音效：关' : '音效：开';
      });
    },

    syncVoiceControls: function () {
      const prefs = Sound.getVoiceSettings();
      const inputs = document.querySelectorAll('[data-voice-setting]');
      Array.prototype.forEach.call(inputs, function (input) {
        input.checked = prefs[input.getAttribute('data-voice-setting')] !== false;
      });
      const note = $('voice-note');
      if (note) {
        note.textContent = this.soundOn
          ? '关闭某一项后，该动作只显示文字，不再语音播报。'
          : '总音效当前已关闭；开启顶栏喇叭后，已勾选的播报才会发声。';
        note.classList.toggle('is-warn', !this.soundOn);
      }
    },

    /* ------------------------------ lobby UI ------------------------------ */

    setLobbyNote: function (text, kind) {
      const n = $('lobby-error');
      if (!text) {
        n.hidden = true;
        n.textContent = '';
        return;
      }
      n.textContent = text;
      n.dataset.kind = kind || 'error';
      n.hidden = false;
    },

    clearLobbyNote: function () {
      this.setLobbyNote('', 'error');
    },

    setLobbyLoading: function (kind) {
      const btnC = $('btn-create'), btnJ = $('btn-join');
      const lc = btnC.querySelector('.btn-label'), lj = btnJ.querySelector('.btn-label');
      if (kind === 'create') {
        btnC.disabled = true; btnJ.disabled = true; lc.textContent = '创建中…';
      } else if (kind === 'join') {
        btnC.disabled = true; btnJ.disabled = true; lj.textContent = '加入中…';
      } else if (kind === 'resume') {
        btnC.disabled = true; btnJ.disabled = true;
      } else {
        btnC.disabled = false; btnJ.disabled = false;
        lc.textContent = '创建牌局'; lj.textContent = '加入';
      }
    },

    createRoom: function () {
      if (this.pendingEntry) return;
      const name = $('name-input').value.trim();
      if (name.length > 12) { this.setLobbyNote('昵称最多 12 个字符', 'error'); return; }
      this.clearLobbyNote();
      this.pendingEntry = true;
      this.pendingEntryKind = 'create';
      this.pendingRoomCode = null;
      this.autoResuming = false;
      this.lobbyLoading = 'create';
      this.setLobbyLoading('create');
      this.maxPlayers = Number($('max-players-input').value) || 2;
      this.connect({ type: 'hello', action: 'create', name: name, max_players: this.maxPlayers });
    },

    joinRoom: function () {
      if (this.pendingEntry) return;
      const name = $('name-input').value.trim();
      if (STANDALONE) {
        const code = ($('code-input').value || '').replace(/\D/g, '').slice(0, 6);
        if (code.length !== 6) {
          this.setLobbyNote('请输入 6 位数字邀请码', 'error');
          $('code-input').focus();
          return;
        }
        if (name.length > 12) { this.setLobbyNote('昵称最多 12 个字符', 'error'); return; }
        $('code-input').value = code;
        this.clearLobbyNote();
        this.pendingEntry = true;
        this.pendingEntryKind = 'join';
        this.pendingRoomCode = code;
        this.autoResuming = false;
        this.lobbyLoading = 'join';
        this.setLobbyLoading('join');
        this.mqttKey = code;
        this.connect({ type: 'hello', action: 'join', name: name, room: code });
        return;
      }
      const code = ($('code-input').value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
      if (code.length !== 4) {
        this.setLobbyNote('请输入 4 位房间号', 'error');
        $('code-input').focus();
        return;
      }
      if (name.length > 12) { this.setLobbyNote('昵称最多 12 个字符', 'error'); return; }
      $('code-input').value = code;
      this.clearLobbyNote();
      this.pendingEntry = true;
      this.pendingEntryKind = 'join';
      this.pendingRoomCode = code;
      this.autoResuming = false;
      this.lobbyLoading = 'join';
      this.setLobbyLoading('join');
      this.connect({ type: 'hello', action: 'join', name: name, room: code });
    },

    /* ------------------------------ websocket ------------------------------ */

    wsUrl: function () {
      const proto = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
      return proto + window.location.host + '/ws';
    },

    connect: function (hello) {
      this.reconnectAttempts = 0;
      this.openSocket(hello);
    },

    openSocket: function (hello) {
      this.stopPing();
      this.closeSocket();
      this.wantSocket = true;
      let ws;
      try {
        if (STANDALONE) {
          if (!window.BhMqttGuest || !this.mqttKey) throw new Error('mqtt transport missing');
          ws = window.BhMqttGuest.create(this.mqttKey);
        } else {
          ws = new WebSocket(this.wsUrl());
        }
      } catch (e) {
        this.ws = null;
        this.onSocketClose();
        return;
      }
      const self = this;
      const seq = this.handshakeSeq;
      this.ws = ws;
      ws.onopen = function () {
        if (self.ws !== ws) return;
        try { ws.send(JSON.stringify(hello)); } catch (e) { /* close will follow */ }
        if (STANDALONE) self.armHandshakeTimeout(ws, seq);
      };
      ws.onmessage = function (ev) {
        if (self.ws !== ws) return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg && typeof msg === 'object') self.handleMessage(msg);
      };
      ws.onclose = function () {
        if (self.ws !== ws) return;
        self.ws = null;
        self.onSocketClose();
      };
      ws.onerror = function () { /* onclose handles it */ };
    },

    // MQTT has no "connection refused": once a handshake was sent, give the
    // host a few seconds to answer before treating it as lost.
    armHandshakeTimeout: function (ws, seq) {
      const self = this;
      window.setTimeout(function () {
        if (self.ws !== ws || self.handshakeSeq !== seq) return;
        if (self.pendingEntry) {
          self.giveUpPendingEntry('房主不在线或牌局已结束，请确认邀请码后重试');
          return;
        }
        if (self.wantSocket && self.room && self.token) {
          self.ws = null;
          try {
            ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
            ws.close();
          } catch (e) { /* ignore */ }
          self.onSocketClose();
        }
      }, 9000);
    },

    giveUpPendingEntry: function (notice) {
      if (!this.pendingEntry) return;
      const kind = this.pendingEntryKind;
      const attempted = this.pendingRoomCode;
      this.pendingEntry = false;
      this.pendingEntryKind = null;
      this.autoResuming = false;
      this.wantSocket = false;
      this.lobbyLoading = null;
      this.setLobbyLoading(null);
      this.closeSocket();
      if (kind === 'resume') {
        if (attempted) {
          sessionRemove('bh.room');
          sessionRemove('bh.token.' + attempted);
        }
        this.resetToLobby(notice, 'error');
        return;
      }
      this.mqttKey = null;
      this.pendingRoomCode = null;
      this.setLobbyNote(notice, 'error');
    },

    closeSocket: function () {
      const ws = this.ws;
      this.ws = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        try { ws.close(); } catch (e) { /* ignore */ }
      }
    },

    stopPing: function () {
      if (this.pingTimer) {
        window.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
    },

    startPing: function () {
      this.stopPing();
      const self = this;
      this.pingTimer = window.setInterval(function () {
        if (self.ws && self.ws.readyState === WebSocket.OPEN) {
          try { self.ws.send(JSON.stringify({ type: 'ping' })); } catch (e) { /* ignore */ }
        }
      }, this.pingMs || 20000);
    },

    onSocketClose: function () {
      this.stopPing();
      if (this.pendingEntry && !this.state) {
        if (STANDALONE) {
          this.giveUpPendingEntry('无法连接联机中转，请检查网络后重试');
          return;
        }
        this.pendingEntry = false;
        this.pendingEntryKind = null;
        this.autoResuming = false;
        this.wantSocket = false;
        this.lobbyLoading = null;
        this.setLobbyLoading(null);
        this.setLobbyNote('无法连接服务器，请确认服务已启动后重试', 'error');
        return;
      }
      if (this.wantSocket && this.room && this.token) {
        this.scheduleReconnect();
        return;
      }
      this.hideConnectionBanner();
    },

    scheduleReconnect: function () {
      if (this.reconnectTimer) return;
      this.reconnectAttempts += 1;
      const attempt = this.reconnectAttempts;
      const delay = Math.min(1000 * attempt, 5000);
      this.showConnectionBanner('连接已断开，正在重连（第 ' + attempt + ' 次）…');
      const self = this;
      this.reconnectTimer = window.setTimeout(function () {
        self.reconnectTimer = null;
        if (!self.wantSocket || !self.room || !self.token) return;
        const hello = { type: 'hello', action: 'resume', room: self.room, token: self.token };
        self.openSocket(hello);
      }, delay);
    },

    showConnectionBanner: function (text) {
      $('connection-banner-text').textContent = text;
      $('connection-banner').hidden = false;
      $('disconnect-banner').hidden = true;
    },

    hideConnectionBanner: function () {
      $('connection-banner').hidden = true;
    },

    /* ------------------------------ messages ------------------------------ */

    handleMessage: function (msg) {
      switch (msg.type) {
        case 'welcome':
          this.handleWelcome(msg);
          break;
        case 'state':
          this.handleState(msg);
          break;
        case 'error':
          this.handleError(msg);
          break;
        case 'room_closed':
          this.wantSocket = false;
          this.stopPing();
          this.closeSocket();
          this.resetToLobby(msg.message || '房间已关闭', 'info');
          break;
        case 'replaced':
          this.wantSocket = false;
          this.stopPing();
          this.closeSocket();
          this.resetToLobby(msg.message || '你的座位已在其他页面打开', 'error');
          break;
        case 'left':
          // server confirmed our leave: now it is safe to tear down locally
          if (this.leaving) {
            this.leaving = false;
            if (this.leaveTimer) {
              window.clearTimeout(this.leaveTimer);
              this.leaveTimer = null;
            }
            this.resetToLobby(null, 'info');
          }
          break;
        case 'pong':
          break;
        default:
          break;
      }
    },

    handleWelcome: function (msg) {
      const wasInRoom = !!(this.room && this.room === msg.room && this.screen === 'game' && this.state);
      this.room = msg.room;
      this.token = msg.token;
      this.seat = msg.seat;
      this.name = msg.name || this.name || randomPlayerId();
      this.connected = true;
      this.inviteCode = msg.invite || null;
      this.inviteBase = msg.invite_base || null;
      this.pendingEntry = false;
      this.pendingEntryKind = null;
      this.pendingRoomCode = null;
      this.autoResuming = false;
      this.lobbyLoading = null;
      this.reconnectAttempts = 0;
      this.handshakeSeq += 1;
      if (this.reconnectTimer) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }

      storeSet('local', 'bh.name', this.name);
      this.saveSession();
      if (STANDALONE) {
        this.stripInviteParam();
      } else {
        try { window.history.replaceState(null, '', window.location.pathname + '?room=' + this.room); } catch (e) { /* ignore */ }
      }

      $('name-input').value = this.name;
      this.hideConnectionBanner();
      this.setLobbyLoading(null);
      this.clearLobbyNote();
      this.startPing();

      if (!wasInRoom) {
        this.resetRoomUi();
        this.showScreen('game');
      }
    },

    stripInviteParam: function () {
      try {
        const url = new URL(window.location.href);
        if (!url.searchParams.has('c')) return;
        url.searchParams.delete('c');
        window.history.replaceState(null, '', url.pathname + url.search + url.hash);
      } catch (e) { /* ignore */ }
    },

    saveSession: function () {
      if (!this.room || !this.token) return;
      sessionSet('bh.room', this.room);
      sessionSet('bh.token.' + this.room, this.token);
    },

    clearSession: function () {
      const room = this.room || this.pendingRoomCode;
      sessionRemove('bh.room');
      if (room) sessionRemove('bh.token.' + room);
      if (!STANDALONE) {
        try { window.history.replaceState(null, '', window.location.pathname); } catch (e) { /* ignore */ }
      }
    },

    handleError: function (msg) {
      const message = (msg && msg.message) || '操作失败';
      const code = msg && msg.code;

      if (this.pendingEntry && !this.state) {
        const kind = this.pendingEntryKind;
        const attempted = this.pendingRoomCode;
        this.pendingEntry = false;
        this.pendingEntryKind = null;
        this.wantSocket = false;
        this.lobbyLoading = null;
        this.setLobbyLoading(null);
        if (kind === 'resume' || this.autoResuming) {
          this.autoResuming = false;
          sessionRemove('bh.room');
          if (attempted) {
            sessionRemove('bh.token.' + attempted);
          }
          if (!STANDALONE) {
            try { window.history.replaceState(null, '', window.location.pathname); } catch (e) { /* ignore */ }
          }
        }
        this.pendingRoomCode = null;
        this.mqttKey = null;
        this.setLobbyNote(message, 'error');
        this.closeSocket();
        return;
      }

      if (code === 'seat_expired') {
        this.wantSocket = false;
        this.closeSocket();
        this.resetToLobby(message, 'error');
        return;
      }

      this.toast(message, 'error');
      this.pendingAction = false;
      this.pendingStart = false;
      this.pendingRematch = false;
      this.refreshPendingUi();
    },

    handleState: function (st) {
      const prev = this.state;
      this.state = st;
      this.prev = prev;
      if (st.invite_base) this.inviteBase = st.invite_base;
      this.seat = st.you;
      this.clockOffset = st.server_now - Date.now();
      this.pendingAction = false;
      this.pendingStart = false;
      this.pendingRematch = false;
      this.pendingEntry = false;
      this.connected = true;

      if (st.phase !== 'shot' && this.shotKey !== null) this.endShotOverlay();

      if (this.screen !== 'game') {
        this.resetRoomUi();
        this.showScreen('game');
      }

      // Close a stale confirm if the turn is no longer ours
      if (this.confirmKind === 'fold' || this.confirmKind === 'allin') {
        const mine = st.phase === 'betting' && st.hand && st.hand.turn === st.you;
        if (!mine) this.closeConfirm();
      }

      this.render(prev, st);
      this.announceAction(prev, st);

      if (st.phase === 'shot' && st.shot && st.phase_ends_at !== this.shotKey) {
        this.startShot(st);
      }
    },

    /* ------------------------------ screens ------------------------------ */

    showScreen: function (name) {
      this.screen = name;
      document.body.dataset.screen = name;
      $('screen-lobby').hidden = name !== 'lobby';
      $('screen-game').hidden = name !== 'game';
      window.scrollTo(0, 0);
    },

    resetRoomUi: function () {
      this.state = null;
      this.prev = null;
      this.pendingAction = false;
      this.pendingStart = false;
      this.pendingRematch = false;
      this.closeConfirm();
      this.closeRules();
      this.setLogOpen(false);

      this.cancelShotWaits();
      this.shotKey = null;
      this.shotRunId = (this.shotRunId || 0) + 1;
      this.shotRotor = null;
      this.shotAngle = 0;
      const shot = $('shot-overlay');
      shot.hidden = true;
      shot.className = 'overlay shot-overlay';

      const go = $('gameover-overlay');
      go.hidden = true;
      go.className = 'overlay gameover-overlay';

      this.cards = blankCards();
      this.hud = { key: null, level: 1, bullets: [], opponents: {} };
      this.opponentUi = {};
      this.opponentUiKey = null;
      this.logFirst = '';
      this.logCount = 0;
      $('log-list').innerHTML = '';

      $('waiting-view').hidden = true;
      $('table-wrap').hidden = true;
      $('board-cards').innerHTML = '';
      $('my-hole').innerHTML = '';
      $('opponent-seats').innerHTML = '';
      $('opponent-guns').innerHTML = '';
      $('waiting-seats').innerHTML = '';
      $('go-score').innerHTML = '';
      $('showdown-banner').hidden = true;
      $('showdown-banner').className = 'showdown-banner';
      $('my-hand-badge').hidden = true;
      $('my-turn').hidden = true;
      $('action-buttons').hidden = true;
      $('btn-start').hidden = true;
      $('action-wait').hidden = true;
      $('action-wait').className = 'action-wait';
      $('action-buttons').classList.remove('is-pending');
      $('hud-cylinder').innerHTML = '';
      $('pot-pips').innerHTML = '';
      $('disconnect-banner').hidden = true;
      $('connection-banner').hidden = true;
      $('table-stage').dataset.phase = 'waiting';
      $('action-bar').dataset.mode = 'waiting';

      const code = this.room || '----';
      $('room-code-text').textContent = code;
      $('waiting-code').textContent = code;
      $('game-phase-label').textContent = '等待入座';
      $('game-score-label').textContent = '胜场 0 : 0';
      document.title = "六发德州 · Buckshot Hold'em";

      if (!$('waiting-cylinder').dataset.ready) {
        $('waiting-cylinder').innerHTML = cylinderMarkup([0], { uid: 'wait' });
        $('waiting-cylinder').dataset.ready = '1';
      }
    },

    resetToLobby: function (notice, kind) {
      this.wantSocket = false;
      this.leaving = false;
      if (this.leaveTimer) {
        window.clearTimeout(this.leaveTimer);
        this.leaveTimer = null;
      }
      if (this.reconnectTimer) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.stopPing();
      this.closeSocket();
      this.cancelShotWaits();
      this.shotRunId = (this.shotRunId || 0) + 1;
      this.shotKey = null;
      this.shotRotor = null;
      $('shot-overlay').hidden = true;
      $('shot-overlay').className = 'overlay shot-overlay';
      $('gameover-overlay').hidden = true;
      $('connection-banner').hidden = true;
      $('disconnect-banner').hidden = true;

      this.closeConfirm();
      this.closeRules();
      this.setLogOpen(false);
      this.clearSession();

      const keepName = this.name || $('name-input').value || randomPlayerId();
      this.room = null;
      this.token = null;
      this.seat = null;
      this.state = null;
      this.prev = null;
      this.pendingEntry = false;
      this.pendingEntryKind = null;
      this.pendingRoomCode = null;
      this.autoResuming = false;
      this.connected = false;
      this.mqttKey = null;
      this.inviteCode = null;
      this.inviteBase = null;
      this.pendingAction = false;
      this.pendingStart = false;
      this.pendingRematch = false;
      this.lobbyLoading = null;
      this.reconnectAttempts = 0;

      this.showScreen('lobby');
      $('name-input').value = keepName;
      $('code-input').value = '';
      this.setLobbyLoading(null);
      this.syncSoundButtons();
      if (notice) this.setLobbyNote(notice, kind || 'info');
      else this.clearLobbyNote();
      document.title = "六发德州 · Buckshot Hold'em";
    },

    leaveRoom: function () {
      const self = this;
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        this.resetToLobby(null, 'info');
        return;
      }
      if (this.leaving) return;
      this.leaving = true;
      try { ws.send(JSON.stringify({ type: 'leave' })); } catch (e) { /* ignore */ }
      // The relay retries the message until the host confirms with "left".
      this.showConnectionBanner('正在离开牌桌…');
      this.leaveTimer = window.setTimeout(function () {
        self.leaveTimer = null;
        if (self.leaving) {
          self.leaving = false;
          self.resetToLobby(null, 'info');
        }
      }, 2500);
    },

    /* ------------------------------ modals ------------------------------ */

    syncModalClass: function () {
      const open = !$('rules-modal').hidden || !$('confirm-modal').hidden || !$('voice-modal').hidden;
      document.body.classList.toggle('modal-open', open);
    },

    openRules: function () {
      $('rules-modal').hidden = false;
      this.syncModalClass();
      Sound.ui();
      $('rules-ok-btn').focus();
    },

    closeRules: function () {
      $('rules-modal').hidden = true;
      this.syncModalClass();
    },

    openVoiceSettings: function () {
      this.syncVoiceControls();
      $('voice-modal').hidden = false;
      this.syncModalClass();
      Sound.ui();
      $('voice-done-btn').focus();
    },

    closeVoiceSettings: function () {
      $('voice-modal').hidden = true;
      this.syncModalClass();
    },

    openConfirm: function (kind) {
      const st = this.state;
      if (!st) return;
      if (kind !== 'leave') {
        if (st.phase !== 'betting' || !st.hand || st.hand.turn !== st.you || !st.hand.legal) return;
      }
      this.confirmKind = kind;
      const cyl = $('confirm-cylinder');
      const kicker = $('confirm-kicker');
      const title = $('confirm-title');
      const text = $('confirm-text');
      const odds = $('confirm-odds');
      const ok = $('confirm-ok');
      ok.className = 'btn btn-danger';

      if (kind === 'fold') {
        const myGun = gunOf(st, st.you);
        const own = myGun ? myGun.bullets : 1;
        cyl.hidden = false;
        cyl.innerHTML = cylinderMarkup(myGun ? myGun.chambers : [], { uid: 'confirm' });
        kicker.textContent = 'FOLD = SHOOT';
        title.textContent = '弃牌，并对自己开枪？';
        text.textContent = own >= 6
          ? '你的左轮里已经装满 6 发子弹。弃牌意味着你立刻对自己开枪——必死无疑。'
          : '弃牌意味着你立刻对自己的左轮扣动扳机。你的左轮里现在有 ' + own + ' 发子弹：空膛概率 ' + fmtPct(6 - own) + '，出局概率 ' + fmtPct(own) + '。';
        odds.textContent = '你的左轮 ' + own + '/6 · 出局概率 ' + fmtPct(own);
        ok.textContent = '确认弃牌 · 扣动扳机';
      } else if (kind === 'allin') {
        cyl.hidden = false;
        cyl.innerHTML = cylinderMarkup([0, 1, 2, 3, 4, 5], { uid: 'confirm', justLoaded: [0, 1, 2, 3, 4, 5] });
        kicker.textContent = 'ALL IN = 6 BULLETS';
        title.textContent = '全下，把自己的左轮装满？';
        text.textContent = '全下会把自己的左轮填满到 6 发。其他玩家分别跟注或弃牌：弃牌者只打自己的枪；跟注者也装到 6 发，所有人行动结束后摊牌，落败者开枪必中。';
        odds.textContent = '你的左轮 6/6 · 开枪必死';
        ok.textContent = '确认全下 · 装满左轮';
      } else {
        let t = '', txt = '', okLabel = '离开牌桌';
        if (st.phase === 'waiting') {
          const seated = st.players.filter(Boolean).length;
          if (st.you === st.host_seat) {
            t = '解散牌桌？';
            txt = seated > 1
              ? '你是房主。离开后房间会解散，其他玩家也会被请出牌桌。'
              : '离开后房间会解散，邀请链接会失效。';
            okLabel = '解散并离开';
          } else {
            t = '离开牌桌？';
            txt = '离开后你的座位会空出来，房主可以邀请其他人入座。';
            okLabel = '离开牌桌';
          }
        } else if (st.phase === 'gameover') {
          t = '返回大厅？';
          txt = '牌桌会为对手关闭，本场结果将无法再来一局。';
          okLabel = '返回大厅';
        } else {
          t = '认输并离开？';
          txt = '对局仍在进行。现在离开会被判负，对手直接赢下本场。';
          okLabel = '认输并离开';
        }
        cyl.hidden = true;
        cyl.innerHTML = '';
        kicker.textContent = 'LEAVE TABLE';
        title.textContent = t;
        text.textContent = txt;
        odds.textContent = '';
        ok.textContent = okLabel;
      }

      $('confirm-modal').hidden = false;
      this.syncModalClass();
      Sound.ui();
      const cancel = $('confirm-cancel');
      window.setTimeout(function () { if (cancel) cancel.focus(); }, 30);
    },

    cancelConfirm: function () {
      this.closeConfirm();
      Sound.ui();
    },

    closeConfirm: function () {
      this.confirmKind = null;
      if ($('confirm-modal')) $('confirm-modal').hidden = true;
      this.syncModalClass();
    },

    confirmOk: function () {
      const kind = this.confirmKind;
      if (!kind) return;
      this.closeConfirm();
      if (kind === 'leave') this.leaveRoom();
      else this.sendAction(kind);
    },

    askLeave: function () {
      if (!this.state) return;
      this.openConfirm('leave');
    },

    /* ------------------------------ actions ------------------------------ */

    triggerCheckButton: function () {
      const btn = $('btn-check');
      if (btn.hidden || btn.disabled) return;
      const a = btn.dataset.action || 'check';
      if (a === 'fold' || a === 'allin') this.openConfirm(a);
      else this.sendAction(a);
    },

    sendAction: function (action) {
      if (this.pendingAction) return;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.toast('连接已断开，正在重连…', 'error');
        return;
      }
      this.pendingAction = true;
      if (this.state) this.renderActionBar(this.state);
      try {
        this.ws.send(JSON.stringify({ type: 'action', action: action }));
        Sound.ui();
      } catch (e) {
        this.pendingAction = false;
        this.toast('发送失败，请重试', 'error');
        if (this.state) this.renderActionBar(this.state);
      }
    },

    sendStart: function () {
      if (this.pendingStart) return;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.toast('连接已断开，正在重连…', 'error');
        return;
      }
      this.pendingStart = true;
      if (this.state) this.renderActionBar(this.state);
      try {
        this.ws.send(JSON.stringify({ type: 'start' }));
        Sound.ui();
      } catch (e) {
        this.pendingStart = false;
        if (this.state) this.renderActionBar(this.state);
        this.toast('发送失败，请重试', 'error');
      }
    },

    sendRematch: function () {
      if (this.pendingRematch) return;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.toast('连接已断开，正在重连…', 'error');
        return;
      }
      this.pendingRematch = true;
      this.updateRematchUi();
      try {
        this.ws.send(JSON.stringify({ type: 'rematch' }));
        Sound.ui();
      } catch (e) {
        this.pendingRematch = false;
        this.updateRematchUi();
        this.toast('发送失败，请重试', 'error');
      }
    },

    refreshPendingUi: function () {
      if (!this.state) return;
      this.renderActionBar(this.state);
      this.updateRematchUi();
    },

    fetchServerInfo: function () {
      const self = this;
      if (!window.fetch) return;
      window.fetch('/api/server-info', { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (info) {
          if (info && typeof info.lan_ip === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(info.lan_ip)) {
            self.lanOrigin = 'http://' + info.lan_ip + (window.location.port ? ':' + window.location.port : '');
          }
        })
        .catch(function () { /* offline or non-http */ });
    },

    inviteOrigin: function () {
      const host = window.location.hostname;
      const local = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
      return local && this.lanOrigin ? this.lanOrigin : window.location.origin;
    },

    inviteLink: function () {
      if (!this.inviteCode || !this.inviteBase) return null;
      const sep = this.inviteBase.indexOf('?') >= 0 ? '&' : '?';
      return this.inviteBase + sep + 'c=' + this.inviteCode;
    },

    copyInvite: function () {
      if (!this.room) return;
      const self = this;
      if (STANDALONE && !this.inviteCode) {
        this.toast('邀请码由房主分享', 'info');
        return;
      }
      let text, okMsg, failMsg;
      if (this.inviteCode) {
        const link = this.inviteLink();
        if (link) {
          text = '来一局六发德州！点开链接直接入座：\n' + link + '\n（邀请码 ' + this.inviteCode + '）';
          okMsg = '邀请链接已复制';
          failMsg = '复制失败，请手动发送链接 ' + link;
        } else {
          text = '六发德州邀请码：' + this.inviteCode + '\n打开我发你的「六发德州.html」，输入邀请码即可入座。';
          okMsg = '邀请码已复制 · ' + this.inviteCode;
          failMsg = '复制失败，请手动告诉对方邀请码 ' + this.inviteCode;
        }
      } else {
        text = this.inviteOrigin() + window.location.pathname + '?room=' + this.room;
        okMsg = '邀请链接已复制 · 房间 ' + this.room;
        failMsg = '复制失败，请手动分享房间号 ' + this.room;
      }
      const done = function (success) {
        if (success) {
          self.toast(okMsg, 'success');
          Sound.ui();
        } else {
          self.toast(failMsg, 'error');
        }
      };
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(self.fallbackCopy(text)); });
      } else {
        done(this.fallbackCopy(text));
      }
    },

    fallbackCopy: function (text) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      let ok = false;
      try {
        ta.select();
        ok = document.execCommand('copy');
      } catch (e) { ok = false; }
      document.body.removeChild(ta);
      return ok;
    },

    toast: function (message, kind) {
      const t = $('toast');
      t.textContent = message;
      t.dataset.kind = kind || 'info';
      t.hidden = false;
      t.classList.remove('is-show');
      void t.offsetWidth;
      t.classList.add('is-show');
      if (this.toastTimer) window.clearTimeout(this.toastTimer);
      this.toastTimer = window.setTimeout(function () { t.hidden = true; }, 3200);
    },

    setLogOpen: function (open) {
      this.logOpen = !!open;
      $('log-panel').classList.toggle('is-open', this.logOpen);
      $('log-backdrop').hidden = !this.logOpen;
      if (this.logOpen) {
        const list = $('log-list');
        window.requestAnimationFrame(function () { list.scrollTop = list.scrollHeight; });
      }
    },

    /* ------------------------------ keyboard ------------------------------ */

    onKeyDown: function (e) {
      const rulesOpen = !$('rules-modal').hidden;
      const confirmOpen = !$('confirm-modal').hidden;
      const voiceOpen = !$('voice-modal').hidden;

      if (e.key === 'Escape') {
        if (confirmOpen) { e.preventDefault(); this.cancelConfirm(); }
        else if (voiceOpen) { e.preventDefault(); this.closeVoiceSettings(); }
        else if (rulesOpen) { e.preventDefault(); this.closeRules(); }
        else if (this.logOpen) { e.preventDefault(); this.setLogOpen(false); }
        return;
      }
      if (confirmOpen) {
        if (e.key === 'Enter') {
          const ae = document.activeElement;
          if (!ae || ae.tagName !== 'BUTTON') {
            e.preventDefault();
            this.confirmOk();
          }
        }
        return;
      }
      if (rulesOpen || voiceOpen) return;
      if (this.screen !== 'game') return;
      const tgt = e.target;
      if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;

      const st = this.state;
      if (!st || st.phase !== 'betting' || this.pendingAction || this.confirmKind) return;
      if (!st.hand || st.hand.turn !== st.you) return;
      const k = (e.key || '').toLowerCase();
      if (k === 'c') {
        const b = $('btn-check');
        if (!b.hidden && !b.disabled) { e.preventDefault(); this.triggerCheckButton(); }
      } else if (k === 'r') {
        const b = $('btn-raise');
        if (!b.hidden && !b.disabled) { e.preventDefault(); this.sendAction('raise'); }
      } else if (k === 'a') {
        const b = $('btn-allin');
        if (!b.hidden && !b.disabled) { e.preventDefault(); this.openConfirm('allin'); }
      } else if (k === 'f') {
        const b = $('btn-fold');
        if (!b.hidden && !b.disabled) { e.preventDefault(); this.openConfirm('fold'); }
      }
    },

    /* ------------------------------ rendering ------------------------------ */

    playerName: function (st, seat) {
      const p = st && st.players ? st.players[seat] : null;
      return p && p.name ? p.name : '玩家 ' + (seat + 1);
    },

    opponentSeats: function (st) {
      const seats = [];
      for (let i = 0; i < st.players.length; i++) {
        if (i !== st.you && st.players[i]) seats.push(i);
      }
      return seats;
    },

    ensureOpponents: function (st) {
      const seats = this.opponentSeats(st);
      const key = seats.join(',');
      if (this.opponentUiKey === key) return;
      this.opponentUiKey = key;
      this.opponentUi = {};
      $('opponent-seats').innerHTML = '';
      $('opponent-guns').innerHTML = '';
      $('opponent-guns').dataset.count = String(seats.length);
      const self = this;
      seats.forEach(function (seat, index) {
        const node = el('div', 'seat seat--opp');
        node.dataset.seat = String(seat);
        node.dataset.slot = String(index);
        node.dataset.count = String(seats.length);
        node.innerHTML = '<div class="seat-head">' +
          '<span class="dealer-chip" hidden title="庄家：翻牌前先行动">D</span>' +
          '<span class="seat-name"></span><span class="seat-role">对手</span>' +
          '<span class="turn-pill" hidden>思考中</span><span class="conn-indicator" title="在线状态"></span>' +
          '</div><div class="hole-cards hole-cards--opp"></div>' +
          '<div class="hand-badge hand-badge--opp" hidden></div>';
        $('opponent-seats').appendChild(node);

        const gun = el('aside', 'gun-mini');
        gun.dataset.seat = String(seat);
        gun.dataset.bullets = '1';
        gun.setAttribute('aria-label', '玩家左轮与出局概率');
        gun.innerHTML = '<span class="gun-mini-title"></span>' +
          '<div class="gun-mini-cylinder"></div>' +
          '<div class="gun-mini-count"><b>1</b><small> / 6 发</small></div>' +
          '<div class="gun-mini-odds-label">出局概率</div><div class="gun-mini-odds">16.7%</div>';
        $('opponent-guns').appendChild(gun);
        self.opponentUi[seat] = {
          seat: node,
          name: node.querySelector('.seat-name'),
          role: node.querySelector('.seat-role'),
          dealer: node.querySelector('.dealer-chip'),
          turn: node.querySelector('.turn-pill'),
          hole: node.querySelector('.hole-cards'),
          badge: node.querySelector('.hand-badge'),
          gun: gun,
          gunTitle: gun.querySelector('.gun-mini-title'),
          gunCylinder: gun.querySelector('.gun-mini-cylinder'),
          gunNum: gun.querySelector('.gun-mini-count b'),
          gunOdds: gun.querySelector('.gun-mini-odds')
        };
      });
    },

    phaseLabel: function (st) {
      if (st.phase === 'waiting') {
        const seated = st.players.filter(Boolean).length;
        return seated >= 2 ? '等待开局 · ' + seated + '/' + st.max_players + ' 人' : '等待入座';
      }
      const base = (st.match_no > 1 ? '第 ' + st.match_no + ' 场 · ' : '') + '第 ' + st.hand_no + ' 局';
      if (st.phase === 'betting') {
        const s = st.hand ? (STREET_NAMES[st.hand.street] || '翻牌前') : '翻牌前';
        return base + ' · ' + s;
      }
      if (st.phase === 'showdown') return base + ' · 摊牌';
      if (st.phase === 'shot') return base + ' · 扣动扳机';
      if (st.phase === 'gameover') return '本场结束';
      return base;
    },

    render: function (prev, st) {
      $('table-stage').dataset.phase = st.phase;
      this.renderHeader(st);
      if (st.phase === 'waiting') {
        $('waiting-view').hidden = false;
        $('table-wrap').hidden = true;
        this.renderWaiting(st);
      } else {
        $('waiting-view').hidden = true;
        $('table-wrap').hidden = false;
        this.renderTable(prev, st);
      }
      this.renderLog(st);
      this.renderGameover(prev, st);
      this.tickTimers();
    },

    renderHeader: function (st) {
      const you = st.you;
      $('room-code-text').textContent = st.room;
      $('waiting-code').textContent = st.room;
      $('game-phase-label').textContent = this.phaseLabel(st);
      const scoreParts = [];
      for (let i = 0; i < st.players.length; i++) {
        if (!st.players[i]) continue;
        const label = i === you ? '你' : st.players[i].name;
        scoreParts.push(label + ' ' + (st.scores[i] || 0));
      }
      $('game-score-label').textContent = '胜场 · ' + scoreParts.join(' · ');
      const myTurn = st.phase === 'betting' && st.hand && st.hand.turn === you;
      document.title = (myTurn ? '● 轮到你 · ' : '') + '六发德州 · ' + st.room;
    },

    renderWaiting: function (st) {
      const you = st.you;
      const seated = st.players.filter(Boolean).length;
      const maxPlayers = st.max_players || st.players.length;
      const disconnected = st.players.filter(function (p) { return p && !p.connected; });
      const inv = this.inviteCode;
      const hasLink = !!(inv && this.inviteBase);
      const isHost = you === st.host_seat;

      let title = seated >= 2 ? seated + ' 名玩家已入座' : '牌桌已开，等待玩家入座';
      let sub;
      if (disconnected.length) {
        sub = '等待 ' + disconnected.map(function (p) { return p.name; }).join('、') + ' 重新连接。';
      } else if (seated < 2) {
        sub = inv
          ? (hasLink ? '把邀请链接发给朋友，对方点开后会自动入座。' : '把邀请码发给朋友，让对方打开「六发德州.html」后输入即可入座。')
          : '把房间号或邀请链接发给朋友，对方打开即可入座。';
      } else if (isHost) {
        sub = '已满足开局条件' + (seated < maxPlayers ? '，可现在开始，也可继续等到 ' + maxPlayers + ' 人。' : '，点击开始牌局。');
      } else {
        sub = '已入座，等待房主开始牌局；至少 2 人即可开局。';
      }
      $('waiting-title').textContent = title;
      $('waiting-sub').textContent = sub;

      const codeLabel = $('waiting-code-label');
      const copyLabel = $('waiting-copy-label');
      if (codeLabel) codeLabel.textContent = inv ? '邀请码' : '房间号';
      if (copyLabel) copyLabel.textContent = inv ? (hasLink ? '复制邀请链接' : '复制邀请码') : '复制邀请链接';
      $('waiting-code').textContent = inv || st.room;
      $('waiting-code-btn').classList.toggle('is-invite', !!inv);
      const copyTitle = inv ? (hasLink ? '点击复制邀请链接' : '点击复制邀请码') : '点击复制邀请链接';
      $('waiting-code-btn').title = copyTitle;
      $('room-chip').title = copyTitle;

      const list = $('waiting-seats');
      list.innerHTML = '';
      list.dataset.count = String(maxPlayers);
      for (let i = 0; i < maxPlayers; i++) {
        const p = st.players[i];
        const card = el('div', 'wait-seat' + (i === you ? ' wait-seat--me' : '') + (!p ? ' is-empty' : '') + (p && !p.connected ? ' is-offline' : ''));
        const avatar = el('div', 'wait-avatar', p ? (Array.from(p.name)[0] || '玩') : '?');
        const info = el('div', 'wait-seat-info');
        info.appendChild(el('b', '', p ? p.name : '座位 ' + (i + 1) + ' · 等待加入'));
        let status;
        if (!p) status = '分享邀请，等待玩家';
        else if (!p.connected) status = '掉线了，等待重连…';
        else status = (i === you ? '你 · ' : '') + (p.is_host ? '房主 · 已就座' : '已就座 · 准备开局');
        info.appendChild(el('span', '', status));
        card.appendChild(avatar);
        card.appendChild(info);
        list.appendChild(card);
      }

      this.renderActionBar(st);
    },

    renderTable: function (prev, st) {
      const you = st.you;
      const hand = st.hand;
      if (!hand) return;
      this.ensureOpponents(st);
      const me = st.players[you];
      const handKey = st.match_no + '-' + hand.hand_no;
      const isNewHand = this.cards.handKey !== handKey;
      const folded = hand.folded || [];
      const sd = st.showdown;

      $('my-name').textContent = me ? me.name : '你';
      $('my-dealer').hidden = hand.button !== you;
      const myTurn = st.phase === 'betting' && hand.turn === you;
      $('seat-me').classList.toggle('is-turn', myTurn);
      $('seat-me').classList.toggle('is-offline', !!(me && !me.connected));
      $('seat-me').classList.toggle('is-out', !!(me && me.out));
      $('seat-me').classList.toggle('is-folded', folded.indexOf(you) >= 0);
      $('my-turn').hidden = !myTurn;

      let myBadge = '';
      if (sd && sd.hands) {
        const m = sd.hands.find(function (x) { return x.seat === you; });
        if (m) myBadge = '最终牌型 · ' + m.label;
      } else if (hand.hint && hand.hint.label) {
        myBadge = '当前牌型 · ' + hand.hint.label;
      } else if (hand.holes && hand.holes[you]) {
        const desc = preflopDescriptor(hand.holes[you]);
        if (desc) myBadge = '起手 · ' + desc;
      }
      $('my-hand-badge').hidden = !myBadge;
      $('my-hand-badge').textContent = myBadge;

      const self = this;
      this.opponentSeats(st).forEach(function (seat) {
        const ui = self.opponentUi[seat];
        const p = st.players[seat];
        ui.name.textContent = p.name;
        ui.role.textContent = p.out ? '已出局' : (folded.indexOf(seat) >= 0 ? '已弃牌' : (p.is_host ? '房主' : '对手'));
        ui.dealer.hidden = hand.button !== seat;
        const turn = st.phase === 'betting' && hand.turn === seat;
        ui.seat.classList.toggle('is-turn', turn);
        ui.seat.classList.toggle('is-offline', !p.connected);
        ui.seat.classList.toggle('is-out', !!p.out);
        ui.seat.classList.toggle('is-folded', folded.indexOf(seat) >= 0);
        ui.turn.hidden = !turn;
        let badge = '';
        if (sd && sd.hands) {
          const h = sd.hands.find(function (x) { return x.seat === seat; });
          if (h) badge = '最终牌型 · ' + h.label;
        }
        ui.badge.hidden = !badge;
        ui.badge.textContent = badge;
        ui.gunTitle.textContent = p.name + ' · 左轮';
        ui.gun.classList.toggle('is-out', !!p.out);
      });

      let streetText = '翻牌前';
      if (st.phase === 'betting') streetText = STREET_NAMES[hand.street] || '翻牌前';
      else if (st.phase === 'showdown') streetText = (sd && sd.reason === 'allin') ? '全下摊牌' : '摊牌';
      else if (st.phase === 'shot') streetText = '扣动扳机';
      else if (st.phase === 'gameover') streetText = '终局';
      $('street-label').textContent = streetText;
      const showAllin = (st.phase === 'betting' && hand.allin_by !== null) ||
        (st.phase === 'showdown' && sd && sd.reason === 'allin');
      $('allin-badge').hidden = !showAllin;

      this.renderCards(st);
      this.renderHud(st, prev, isNewHand);
      this.renderShowdownBanner(st);
      this.renderActionBar(st);
    },

    renderCards: function (st) {
      const hand = st.hand;
      const you = st.you;
      const handKey = st.match_no + '-' + hand.hand_no;
      const c = this.cards;
      const isNew = c.handKey !== handKey;
      const boardEl = $('board-cards');
      const myEl = $('my-hole');
      const opponents = this.opponentSeats(st);
      const self = this;

      if (isNew) {
        c.handKey = handKey;
        c.board = [];
        c.boardCount = 0;
        c.myHole = [];
        c.oppHoles = {};
        c.oppRevealed = {};

        boardEl.innerHTML = '';
        myEl.innerHTML = '';
        for (let i = 0; i < 5; i++) boardEl.appendChild(makeEmptyCard());

        const mine = hand.holes && hand.holes[you] ? hand.holes[you] : [];
        mine.forEach(function (code, i) {
          const node = makeCardNode(code, { deal: 'up', delay: 90 + i * 140 });
          myEl.appendChild(node);
          c.myHole.push(node);
        });
        opponents.forEach(function (seat, seatIndex) {
          const hole = self.opponentUi[seat].hole;
          hole.innerHTML = '';
          c.oppHoles[seat] = [];
          c.oppRevealed[seat] = false;
          for (let i = 0; i < 2; i++) {
            const node = makeCardNode(null, { down: true, deal: 'down', delay: 260 + seatIndex * 80 + i * 140 });
            hole.appendChild(node);
            c.oppHoles[seat].push(node);
          }
        });
        Sound.card(0.09);
        Sound.card(0.23);
        Sound.card(0.33);
        Sound.card(0.47);
      }

      const oldCount = c.boardCount;
      if (hand.board.length > oldCount) {
        for (let i = oldCount; i < hand.board.length; i++) {
          const k = i - oldCount;
          const node = makeCardNode(hand.board[i], { deal: 'up', delay: k * 135 });
          boardEl.replaceChild(node, boardEl.children[i]);
          c.board[i] = node;
          Sound.card(0.03 + k * 0.135);
        }
        c.boardCount = hand.board.length;
      }

      opponents.forEach(function (seat) {
        const codes = hand.holes ? hand.holes[seat] : null;
        const revealed = Array.isArray(codes) && codes.length === 2 && codes.every(Boolean);
        if (!revealed || c.oppRevealed[seat]) return;
        c.oppRevealed[seat] = true;
        const nodes = c.oppHoles[seat] || [];
        codes.forEach(function (code, i) {
          const node = nodes[i];
          if (!node) return;
          fillCardFront(node, code);
          node.classList.add('reveal-delay');
          node.style.setProperty('--flip-delay', (i * 150) + 'ms');
        });
        window.requestAnimationFrame(function () {
          window.requestAnimationFrame(function () {
            nodes.forEach(function (node) { node.classList.remove('is-down'); });
          });
        });
        Sound.flip(0.1);
        Sound.flip(0.26);
      });

      const sd = st.showdown;
      let best = null;
      if (sd && !sd.tie && sd.winner !== null && sd.winner !== undefined && sd.hands) {
        const w = sd.hands.find(function (x) { return x.seat === sd.winner; });
        if (w && Array.isArray(w.best5)) best = new Set(w.best5);
      }
      let nodes = c.board.slice(0, c.boardCount).concat(c.myHole);
      opponents.forEach(function (seat) { nodes = nodes.concat(c.oppHoles[seat] || []); });
      nodes.forEach(function (node) {
        if (!node) return;
        const code = node.dataset.code;
        const isBest = !!(best && code && best.has(code));
        node.classList.toggle('is-best', isBest);
        node.classList.toggle('is-dim', !!(best && code && !isBest));
      });
    },

    renderHud: function (st, prev, isNewHand) {
      const hand = st.hand;
      const handKey = st.match_no + '-' + hand.hand_no;
      const h = this.hud;
      const hud = $('cylinder-hud');
      const fresh = isNewHand || h.key !== handKey;
      const myGun = gunOf(st, st.you) || { bullets: 1, chambers: [] };
      const opponents = this.opponentSeats(st);
      const self = this;
      const addedSounds = function (added) {
        added.forEach(function (_, idx) { Sound.load(idx * 0.085); });
      };
      const nudge = function (node) {
        node.classList.remove('is-loading');
        void node.offsetWidth;
        node.classList.add('is-loading');
      };

      if (fresh) {
        h.key = handKey;
        h.level = hand.level;
        h.bullets = myGun.chambers.slice();
        h.opponents = {};
        $('hud-cylinder').innerHTML = cylinderMarkup(myGun.chambers, { uid: 'hud', justLoaded: [] });
        this.renderPips(hand.level, 0);
      } else {
        const myAdded = myGun.chambers.filter(function (x) { return h.bullets.indexOf(x) === -1; });
        if (myAdded.length) {
          h.bullets = myGun.chambers.slice();
          $('hud-cylinder').innerHTML = cylinderMarkup(myGun.chambers, { uid: 'hud', justLoaded: myAdded });
          addedSounds(myAdded);
          nudge(hud);
        }
      }

      opponents.forEach(function (seat) {
        const ui = self.opponentUi[seat];
        const gun = gunOf(st, seat) || { bullets: 1, chambers: [] };
        if (fresh) {
          h.opponents[seat] = gun.chambers.slice();
          ui.gunCylinder.innerHTML = cylinderMarkup(gun.chambers, { uid: 'oppgun-' + seat, justLoaded: [] });
        } else {
          const before = h.opponents[seat] || [];
          const added = gun.chambers.filter(function (x) { return before.indexOf(x) === -1; });
          if (added.length) {
            h.opponents[seat] = gun.chambers.slice();
            ui.gunCylinder.innerHTML = cylinderMarkup(gun.chambers, { uid: 'oppgun-' + seat, justLoaded: added });
            addedSounds(added);
            nudge(ui.gun);
          }
        }
        ui.gun.dataset.bullets = String(gun.bullets);
        ui.gunNum.textContent = String(gun.bullets);
        ui.gunOdds.textContent = fmtPct(gun.bullets);
      });
      if (!fresh && h.level !== hand.level) this.renderPips(hand.level, Math.max(0, hand.level - h.level));
      h.level = hand.level;

      hud.dataset.pot = String(myGun.bullets);
      $('hud-pot-num').textContent = String(myGun.bullets);
      $('hud-odds').textContent = fmtPct(myGun.bullets);
      $('hud-hint').textContent = POT_HINTS[myGun.bullets] || '';
      $('pot-text').textContent = hand.level + ' 发';
    },

    renderPips: function (count, added) {
      const pips = $('pot-pips');
      pips.innerHTML = '';
      for (let i = 0; i < 6; i++) {
        const full = i < count;
        const isNew = full && added > 0 && i >= count - added;
        pips.appendChild(el('span', 'pot-pip' + (full ? ' is-full' : '') + (isNew ? ' is-new' : '')));
      }
    },

    renderShowdownBanner: function (st) {
      const banner = $('showdown-banner');
      const sd = st.showdown;
      if (st.phase !== 'showdown' || !sd) {
        banner.hidden = true;
        banner.className = 'showdown-banner';
        return;
      }
      const you = st.you;
      const sdB = Array.isArray(sd.bullets) ? sd.bullets : [];
      const self = this;
      const labelOf = function (seat) {
        const x = (sd.hands || []).find(function (h) { return h.seat === seat; });
        return x ? x.label : '';
      };
      const riskOf = function (seat) { return (sdB[seat] || 0) + '/6 · ' + fmtPct(sdB[seat] || 0); };
      let kicker = sd.reason === 'allin' ? 'ALL IN · 摊牌' : 'SHOWDOWN · 摊牌';
      let title = '';
      let sub = '';
      let cls = '';
      if (sd.tie) {
        kicker = 'TIE · 最佳牌型并列';
        title = (sd.hands || []).length + ' 名玩家全部开枪';
        sub = (sd.hands || []).map(function (h) {
          return (h.seat === you ? '你' : self.playerName(st, h.seat)) + '（' + riskOf(h.seat) + '）';
        }).join(' · ');
        cls = 'is-tie';
      } else {
        const winner = sd.winner;
        const winnerName = winner === you ? '你' : this.playerName(st, winner);
        const losers = (sd.hands || []).filter(function (h) { return h.seat !== winner; });
        title = winnerName + '以「' + labelOf(winner) + '」拿下牌局';
        sub = losers.map(function (h) {
          return (h.seat === you ? '你' : self.playerName(st, h.seat)) + '（' + riskOf(h.seat) + '）';
        }).join(' · ') + ' 将分别开枪';
        cls = winner === you ? 'is-win' : (losers.some(function (h) { return h.seat === you; }) ? 'is-lose' : '');
      }
      banner.className = 'showdown-banner ' + cls;
      $('showdown-kicker').textContent = kicker;
      $('showdown-title').textContent = title;
      $('showdown-sub').textContent = sub;
      banner.hidden = false;
    },

    renderActionBar: function (st) {
      if (st.phase === 'waiting') {
        this.renderWaitingActions(st);
        return;
      }
      const bar = $('action-bar');
      const waitEl = $('action-wait');
      const statusEl = $('action-status');
      const btns = $('action-buttons');
      const startBtn = $('btn-start');
      startBtn.hidden = true;
      waitEl.className = 'action-wait';

      const you = st.you;
      const hand = st.hand;
      const legal = hand ? hand.legal : null;

      if (st.phase === 'betting' && hand && hand.turn === you && legal) {
        waitEl.hidden = true;
        btns.hidden = false;
        bar.dataset.mode = 'turn';

        const fold = $('btn-fold');
        const check = $('btn-check');
        const raise = $('btn-raise');
        const allin = $('btn-allin');

        const own = legal.own != null ? legal.own : 1;
        $('fold-sub').textContent = own >= 6
          ? '直接开枪 · 你的 6/6 必死无疑'
          : '直接开枪 · 你的 ' + own + '/6 · ' + fmtPct(own);

        if (legal.facing_allin) {
          check.hidden = false;
          check.dataset.action = 'call';
          $('check-label').textContent = '跟注全下 · 装到 6 发';
          $('check-sub').textContent = '你的左轮装满 · 败者必死';
        } else if (legal.can_check) {
          check.hidden = false;
          check.dataset.action = 'check';
          $('check-label').textContent = '过牌';
          $('check-sub').textContent = '不装弹，继续看公牌';
        } else if (legal.can_call) {
          const to = legal.call_to;
          check.hidden = false;
          check.dataset.action = 'call';
          $('check-label').textContent = '跟注至 ' + to + ' 发';
          $('check-sub').textContent = '你的左轮 ' + to + '/6 · ' + fmtPct(to) + ' 出局';
        } else {
          check.hidden = true;
        }

        if (legal.can_raise && legal.raise_to) {
          raise.hidden = false;
          $('raise-label').textContent = '加注至 ' + legal.raise_to + ' 发';
          $('raise-sub').textContent = '你的左轮 ' + legal.raise_to + '/6 · ' + fmtPct(legal.raise_to) + ' 出局';
        } else {
          raise.hidden = true;
        }

        allin.hidden = !legal.can_allin;

        const lock = this.pendingAction;
        [fold, check, raise, allin].forEach(function (b) {
          if (!b.hidden) b.disabled = lock;
        });
        btns.classList.toggle('is-pending', lock);
        return;
      }

      btns.hidden = true;
      waitEl.hidden = false;
      bar.dataset.mode = 'idle';

      let text = '等待中…';
      if (st.phase === 'betting') {
        const turnSeat = hand ? hand.turn : null;
        const them = turnSeat !== null && turnSeat !== undefined ? st.players[turnSeat] : null;
        if (them && !them.connected) {
          text = this.playerName(st, turnSeat) + ' 掉线了，等待重连…';
          waitEl.className = 'action-wait is-offline';
        } else {
          text = '等待 ' + this.playerName(st, turnSeat) + ' 行动…';
          waitEl.className = 'action-wait is-thinking';
        }
      } else if (st.phase === 'showdown') {
        text = '摊牌中 · 即将揭晓…';
        waitEl.className = 'action-wait is-thinking';
      } else if (st.phase === 'shot') {
        text = '左轮转动中…';
        waitEl.className = 'action-wait is-thinking';
      } else if (st.phase === 'gameover') {
        text = '本场结束';
      }
      statusEl.textContent = text;
    },

    renderWaitingActions: function (st) {
      const bar = $('action-bar');
      const waitEl = $('action-wait');
      const statusEl = $('action-status');
      const startBtn = $('btn-start');
      $('action-buttons').hidden = true;
      bar.dataset.mode = 'waiting';
      waitEl.className = 'action-wait';
      waitEl.hidden = false;

      const you = st.you;
      const seated = st.players.filter(Boolean).length;
      const maxPlayers = st.max_players || st.players.length;
      const isHost = you === st.host_seat;
      let text = '';

      if (isHost) {
        if (seated < 2) {
          text = '把邀请链接发给朋友，至少 2 人即可开局';
        } else if (seated < maxPlayers) {
          text = seated + '/' + maxPlayers + ' 人已入座，可以开始或继续等待';
        } else {
          text = maxPlayers + ' 名玩家已全部入座，可以开始牌局';
        }
        startBtn.hidden = false;
        startBtn.disabled = !st.can_start || this.pendingStart;
        const label = startBtn.querySelector('.btn-label');
        if (this.pendingStart) label.textContent = '正在开局…';
        else if (!st.can_start) label.textContent = '等待玩家入座';
        else label.textContent = '开始牌局';
        startBtn.classList.toggle('is-ready', !!st.can_start && !this.pendingStart);
      } else {
        startBtn.hidden = true;
        const host = st.players[st.host_seat];
        if (host && !host.connected) {
          text = '房主掉线了，等待重连…';
          waitEl.className = 'action-wait is-thinking';
        } else {
          text = '已入座，等待房主开始牌局…';
          waitEl.className = 'action-wait is-thinking';
        }
      }
      statusEl.textContent = text;
    },

    /* ------------------------------ log ------------------------------ */

    announceAction: function (prev, st) {
      if (!prev || prev.match_no !== st.match_no || prev.hand_no !== st.hand_no) return;
      const before = this.lastActLog(prev);
      const after = this.lastActLog(st);
      if (!after || JSON.stringify(before) === JSON.stringify(after)) return;
      if (after.a === 'allin' || (after.a === 'call' && after.allin)) Sound.announce('allin');
      else if (after.a === 'raise') Sound.announce('raise');
      else if (after.a === 'call') Sound.announce('call');
      else if (after.a === 'check') Sound.announce('check');
    },

    lastActLog: function (st) {
      const log = (st && st.log) || [];
      for (let i = log.length - 1; i >= 0; i--) {
        if (log[i] && log[i].k === 'act') return log[i];
      }
      return null;
    },

    renderLog: function (st) {
      const list = $('log-list');
      const log = st.log || [];
      const firstSig = log.length ? JSON.stringify(log[0]) : '';
      if (firstSig !== this.logFirst || log.length < this.logCount) {
        this.logFirst = firstSig;
        this.logCount = 0;
        list.innerHTML = '';
      }
      if (this.logCount >= log.length) return;
      for (let i = this.logCount; i < log.length; i++) {
        const node = this.buildLogItem(log[i], st);
        if (node) list.appendChild(node);
      }
      this.logCount = log.length;
      window.requestAnimationFrame(function () {
        list.scrollTop = list.scrollHeight;
      });
    },

    buildLogItem: function (entry, st) {
      if (!entry || typeof entry !== 'object') return null;
      const you = st.you;
      const self = this;
      const nameOf = function (seat) { return seat === you ? '你' : self.playerName(st, seat); };
      const strong = function (text, seat) { return el('b', seat === you ? 'is-me' : '', text); };
      const wrap = function (cls) { return el('div', 'log-item ' + cls); };
      const k = entry.k;

      if (k === 'system') {
        const n = wrap('log-item--system');
        n.textContent = entry.text || '';
        return n;
      }
      if (k === 'hand') {
        const n = wrap('log-item--hand');
        n.appendChild(el('span', 'log-tag', '第 ' + entry.n + ' 局'));
        n.appendChild(document.createTextNode(' 庄家：'));
        n.appendChild(strong(nameOf(entry.button), entry.button));
        return n;
      }
      if (k === 'act') {
        const n = wrap('log-item--act');
        const who = nameOf(entry.seat);
        const a = entry.a;
        let txt = '';
        if (a === 'fold') txt = ' 弃牌 · 对自己左轮开枪（' + entry.bullets + '/6）';
        else if (a === 'check') txt = ' 过牌';
        else if (a === 'call') txt = entry.allin ? ' 跟注全下 · 自己的左轮装满 6 发' : ' 跟注，自己的左轮装到 ' + entry.bullets + '/6';
        else if (a === 'raise') txt = ' 加注至 ' + entry.bullets + ' 发';
        else if (a === 'allin') txt = ' 全下！自己的左轮装满 6 发';
        n.appendChild(strong(who, entry.seat));
        n.appendChild(document.createTextNode(txt));
        return n;
      }
      if (k === 'street') {
        const n = wrap('log-item--street');
        n.appendChild(document.createTextNode((STREET_SHORT[entry.s] || '公共牌') + '：'));
        (entry.cards || []).forEach(function (code) {
          const c = parseCard(code);
          if (!c) return;
          n.appendChild(el('span', 'card-glyph ' + (c.color === 'red' ? 'is-red' : 'is-black'), c.rank + c.sym));
        });
        return n;
      }
      if (k === 'showdown') {
        const n = wrap('log-item--showdown');
        const hands = Array.isArray(entry.hands) ? entry.hands : [];
        const labelOf = function (seat) {
          const h = hands.find(function (x) { return x.seat === seat; });
          return h ? h.label : '';
        };
        if (entry.tie) {
          n.textContent = '摊牌：最佳牌型并列（' + (hands[0] ? hands[0].label : '') + '），' + hands.length + ' 名玩家分别开枪';
        } else {
          const losers = hands.filter(function (h) { return h.seat !== entry.winner; });
          n.appendChild(document.createTextNode('摊牌：'));
          n.appendChild(strong(nameOf(entry.winner), entry.winner));
          n.appendChild(document.createTextNode(' 以「' + labelOf(entry.winner) + '」胜出；' +
            losers.map(function (h) { return nameOf(h.seat) + '「' + h.label + '」'; }).join('、') + ' 落败'));
        }
        return n;
      }
      if (k === 'shot') {
        const n = wrap('log-item--shot ' + (entry.hit ? 'is-hit' : 'is-miss'));
        let lead = '';
        if (entry.reason === 'fold') lead = '弃牌，对自己左轮开枪';
        else if (entry.reason === 'showdown') lead = '摊牌落败，对自己左轮开枪';
        else if (entry.reason === 'tie') lead = '平局，各自对自己左轮开枪';
        else lead = '对自己左轮开枪';
        n.appendChild(strong(nameOf(entry.seat), entry.seat));
        n.appendChild(document.createTextNode(' ' + lead + ' · ' + entry.bullets + '/6 —— ' + (entry.hit ? '砰！中弹出局' : '咔哒，空膛')));
        return n;
      }
      if (k === 'rematch') {
        const n = wrap('log-item--system');
        n.appendChild(strong(nameOf(entry.seat), entry.seat));
        n.appendChild(document.createTextNode(' 准备再来一局'));
        return n;
      }
      if (k === 'gameover') {
        const n = wrap('log-item--gameover');
        const losers = Array.isArray(entry.losers) ? entry.losers : [];
        if (entry.reason === 'forfeit') {
          n.textContent = '本场结束：' + (entry.winner !== null && entry.winner !== undefined ? nameOf(entry.winner) + ' 获胜（其他玩家离桌）' : '牌桌已空');
        } else if (entry.reason === 'draw') {
          n.textContent = '本场结束：所有开枪者均中弹，无人存活，本场平局';
        } else {
          n.textContent = '本场结束：' + nameOf(entry.winner) + ' 胜出' +
            (losers.length ? '，' + losers.map(nameOf).join('、') + ' 中弹出局' : '');
        }
        return n;
      }
      return null;
    },

    /* ------------------------------ gameover overlay ------------------------------ */

    renderGameover: function (prev, st) {
      const overlay = $('gameover-overlay');
      const go = st.gameover;
      if (st.phase !== 'gameover' || !go) {
        if (!overlay.hidden) overlay.hidden = true;
        return;
      }
      const you = st.you;
      const scores = go.scores || st.scores || [];
      const prevPhase = prev ? prev.phase : null;
      const showNow = overlay.hidden || prevPhase !== 'gameover';
      const self = this;

      const scoreBox = $('go-score');
      scoreBox.innerHTML = '';
      st.players.forEach(function (p, seat) {
        if (!p) return;
        const side = el('div', 'go-score-side' + (seat === you ? ' is-me' : ''));
        side.appendChild(el('span', '', seat === you ? '你' : p.name));
        side.appendChild(el('b', '', String(scores[seat] || 0)));
        scoreBox.appendChild(side);
      });

      let cls = 'overlay gameover-overlay';
      let kicker = 'MATCH OVER';
      let title = '';
      let sub = '';
      const lastAct = this.lastActLog(st);
      const losers = Array.isArray(go.losers) ? go.losers : [];

      if (go.winner === you) {
        cls += ' is-win';
        kicker = 'YOU SURVIVED';
        title = '你活到了最后';
        sub = go.reason === 'forfeit'
          ? '其他玩家离开了牌桌，本场直接判你获胜。'
          : '终局枪声落下，你是这张牌桌上唯一存活的玩家。';
      } else if (go.winner === null || go.winner === undefined) {
        cls += ' is-draw';
        kicker = 'ALL ELIMINATED';
        title = '同归于尽';
        sub = '最后一轮开枪后无人存活，谁也没能走出这张牌桌。本场平局。';
      } else {
        cls += ' is-lose';
        kicker = 'ELIMINATED';
        title = '你中弹出局';
        if (go.reason === 'forfeit') sub = '你离开了牌桌，本场判负。';
        else if (lastAct && lastAct.seat === you && lastAct.a === 'fold') sub = '你弃牌后对自己扣动扳机，子弹出膛。';
        else sub = self.playerName(st, go.winner) + ' 活到了最后，你在终局开枪中出局。';
      }

      $('go-kicker').textContent = kicker;
      $('go-title').textContent = title;
      $('go-sub').textContent = sub;

      const handsPlayed = go.hands_played || st.hand_no || 1;
      $('go-stats').textContent = '第 ' + st.match_no + ' 场 · 共 ' + handsPlayed + ' 局 · ' +
        (go.reason === 'forfeit' ? '玩家离桌终局' : (losers.length ? losers.length + ' 名玩家终局中弹' : '全员出局'));

      overlay.className = cls;
      if (showNow) {
        const bullets = [];
        const total = Math.min(6, Math.max(0, go.bullets || 0));
        for (let i = 0; i < total; i++) bullets.push(i);
        $('go-emblem').innerHTML = cylinderMarkup(bullets, { uid: 'go' });
        overlay.hidden = false;
        this.closeConfirm();
        this.setLogOpen(false);
        if (go.winner === you) Sound.win();
        else Sound.lose();
        window.setTimeout(function () {
          const btn = $('btn-rematch');
          if (btn && !btn.hidden && !btn.disabled) btn.focus();
        }, 60);
      }
      this.updateRematchUi(st);
    },

    updateRematchUi: function (st) {
      st = st || this.state;
      if (!st || st.phase !== 'gameover' || !st.gameover) return;
      const go = st.gameover;
      const you = st.you;
      const me = st.players[you];
      const present = st.players.filter(function (p) { return p && !p.gone; });
      const others = st.players.filter(function (p, seat) { return p && seat !== you && !p.gone; });
      const btn = $('btn-rematch');
      const hint = $('go-rematch-hint');
      const label = btn.querySelector('.btn-label');

      if (!go.can_rematch) {
        btn.hidden = true;
        hint.textContent = go.reason === 'forfeit' ? '有玩家已离开牌桌，无法再来一局。返回大厅可以重新开桌。' : '当前无法再来一局。';
        hint.classList.remove('is-ready');
        return;
      }

      btn.hidden = false;
      const readyMe = !!(me && me.rematch_ready);
      const readyCount = present.filter(function (p) { return p.rematch_ready; }).length;
      const readyOthers = others.filter(function (p) { return p.rematch_ready; });
      const lock = readyMe || this.pendingRematch;
      btn.disabled = lock;
      btn.classList.toggle('is-waiting', lock);
      label.textContent = lock ? '等待其他玩家确认…' : '再来一局';

      if (readyCount === present.length) {
        hint.textContent = '所有玩家已确认，新的一场即将开始…';
        hint.classList.remove('is-ready');
      } else if (lock) {
        hint.textContent = '已确认，等待其他玩家（' + readyCount + '/' + present.length + '）…';
        hint.classList.remove('is-ready');
      } else if (readyOthers.length) {
        hint.textContent = readyOthers.map(function (p) { return p.name; }).join('、') + ' 已准备再来一局，等你确认。';
        hint.classList.add('is-ready');
      } else {
        hint.textContent = '所有在场玩家确认后，立刻开启新的一场（累计比分保留）。';
        hint.classList.remove('is-ready');
      }
    },

    /* ------------------------------ shot overlay ------------------------------ */

    startShot: function (st) {
      const info = st.shot;
      if (!info || !info.shots || !info.shots.length) return;
      this.cancelShotWaits();
      this.shotRunId = (this.shotRunId || 0) + 1;
      const runId = this.shotRunId;
      this.shotKey = st.phase_ends_at;

      const overlay = $('shot-overlay');
      overlay.hidden = false;
      overlay.className = 'overlay shot-overlay is-active' + (info.reason === 'tie' ? ' is-tie' : '');
      $('shot-history').innerHTML = '';
      $('shot-result').classList.remove('is-shown');
      $('shot-word').textContent = '';
      $('shot-sub').textContent = '';
      $('shot-title').textContent = '';
      $('shot-odds').textContent = '';
      $('shot-reason').textContent = SHOT_REASON[info.reason] || '扣动扳机';

      const first = info.shots[0];
      $('shot-cylinder').innerHTML = cylinderMarkup(first.chambers, { uid: 'shot' });
      this.shotRotor = $('shot-cylinder').querySelector('.cyl-rotor');
      this.shotAngle = 0;

      const remaining = (st.phase_ends_at || 0) - this.serverNow();
      this.runShots(st, info, runId, remaining);
    },

    shotAlive: function (runId) {
      return this.shotKey !== null && this.shotRunId === runId;
    },

    waitShot: function (ms) {
      const self = this;
      return new Promise(function (resolve) {
        const entry = { timer: null, resolve: resolve };
        entry.timer = window.setTimeout(function () {
          self.shotWaits = self.shotWaits.filter(function (e) { return e !== entry; });
          resolve(true);
        }, ms);
        self.shotWaits.push(entry);
      });
    },

    cancelShotWaits: function () {
      const list = this.shotWaits || [];
      this.shotWaits = [];
      list.forEach(function (e) {
        window.clearTimeout(e.timer);
        try { e.resolve(false); } catch (err) { /* ignore */ }
      });
    },

    runShots: async function (st, info, runId, remaining) {
      const shots = info.shots;
      const n = shots.length;
      const overlay = $('shot-overlay');
      const result = $('shot-result');

      const base = shots.map(function (_, i) {
        return {
          lead: i === 0 ? 520 : 380,
          spin: i === 0 ? 1900 : 1650,
          hammer: 200,
          hold: i === n - 1 ? 1500 : 950
        };
      });
      const total = base.reduce(function (a, t) { return a + t.lead + t.spin + t.hammer + t.hold; }, 0);
      const usable = Math.max(0, remaining - 100);
      if (usable < 1250) {
        this.renderShotInstant(st, info);
        return;
      }
      const scale = Math.min(1, usable / total);
      const tms = base.map(function (t) {
        return {
          lead: Math.max(120, t.lead * scale),
          spin: Math.max(450, t.spin * scale),
          hammer: Math.max(90, t.hammer * scale),
          hold: Math.max(220, t.hold * scale)
        };
      });

      for (let i = 0; i < n; i++) {
        const shot = shots[i];
        if (!this.shotAlive(runId)) return;
        const t = tms[i];
        const isMe = shot.shooter === st.you;
        const shooter = isMe ? '你' : (shot.name || '对手');

        if (i > 0) {
          $('shot-cylinder').innerHTML = cylinderMarkup(shot.chambers, { uid: 'shot' });
          this.shotRotor = $('shot-cylinder').querySelector('.cyl-rotor');
          this.shotAngle = 0;
        }
        overlay.classList.remove('is-spinning', 'is-firing', 'is-hit', 'is-miss');
        result.classList.remove('is-shown');

        $('shot-title').textContent = info.reason === 'tie'
          ? '第 ' + (i + 1) + ' 枪 · ' + shooter + ' 扣动扳机'
          : shooter + ' 扣动扳机';
        $('shot-odds').textContent = '左轮 ' + shot.bullets + ' / 6 · 出局概率 ' + fmtPct(shot.bullets);

        await this.waitShot(t.lead);
        if (!this.shotAlive(runId)) return;

        // Spin
        Sound.heartbeat();
        overlay.classList.add('is-spinning');
        const baseAng = ((-shot.fired * 60) % 360 + 360) % 360;
        const cur = ((this.shotAngle % 360) + 360) % 360;
        const delta = ((baseAng - cur) % 360 + 360) % 360;
        const target = this.shotAngle + 1080 + delta;
        this.shotAngle = target;
        const rotor = this.shotRotor;
        if (rotor) {
          rotor.style.transition = 'transform ' + t.spin.toFixed(0) + 'ms cubic-bezier(.12,.72,.14,1)';
          rotor.style.transform = 'rotate(' + target.toFixed(2) + 'deg)';
        }
        this.scheduleTicks(t.spin);
        await this.waitShot(t.spin);
        if (!this.shotAlive(runId)) return;

        // Hammer drop
        overlay.classList.remove('is-spinning');
        overlay.classList.add('is-firing');
        await this.waitShot(t.hammer);
        if (!this.shotAlive(runId)) return;

        // Fire
        overlay.classList.remove('is-firing');
        overlay.classList.add(shot.hit ? 'is-hit' : 'is-miss');
        if (shot.hit) Sound.bang(); else Sound.trigger();
        $('shot-word').textContent = shot.hit ? '砰！' : '咔哒。';
        $('shot-sub').textContent = this.shotSubtitle(st, info, shot, isMe, shooter);
        result.classList.add('is-shown');
        this.pushShotChip(info, i, shot, shooter);

        await this.waitShot(t.hold);
        if (!this.shotAlive(runId)) return;
      }

      if (info.reason === 'tie' && this.shotAlive(runId)) {
        const hits = shots.filter(function (s) { return s.hit; });
        const survivors = shots.filter(function (s) { return !s.hit; });
        let sub;
        if (hits.length === 0) sub = '所有人都扣到了空膛——进入下一局。';
        else if (survivors.length === 0) sub = '所有开枪者都中弹——同归于尽。';
        else if (survivors.length === 1) sub = (survivors[0].name || '最后一名玩家') + ' 活了下来，赢得本场。';
        else sub = hits.length + ' 名玩家中弹，其余 ' + survivors.length + ' 名玩家继续下一局。';
        $('shot-sub').textContent = sub;
      }
    },

    scheduleTicks: function (spinMs) {
      const fracs = [0.02, 0.09, 0.17, 0.26, 0.36, 0.47, 0.58, 0.69, 0.79, 0.88, 0.95];
      fracs.forEach(function (f) { Sound.tick((f * spinMs) / 1000); });
    },

    renderShotInstant: function (st, info) {
      const shots = info.shots;
      const overlay = $('shot-overlay');
      const last = shots[shots.length - 1];
      const lastMe = last.shooter === st.you;
      const lastName = lastMe ? '你' : (last.name || '对手');

      $('shot-cylinder').innerHTML = cylinderMarkup(last.chambers, { uid: 'shot' });
      this.shotRotor = $('shot-cylinder').querySelector('.cyl-rotor');
      const baseAng = ((-last.fired * 60) % 360 + 360) % 360;
      this.shotAngle = baseAng;
      if (this.shotRotor) {
        this.shotRotor.style.transition = 'none';
        this.shotRotor.style.transform = 'rotate(' + baseAng + 'deg)';
      }
      overlay.classList.remove('is-spinning', 'is-firing');
      overlay.classList.add(last.hit ? 'is-hit' : 'is-miss');

      $('shot-history').innerHTML = '';
      const self = this;
      shots.forEach(function (shot, i) {
        const me = shot.shooter === st.you;
        self.pushShotChip(info, i, shot, me ? '你' : (shot.name || '对手'));
      });

      const firstShooter = shots[0].shooter === st.you ? '你' : (shots[0].name || '对手');
      $('shot-title').textContent = info.reason === 'tie' ? '最佳牌型并列 · 各自开枪' : (firstShooter + ' 扣动扳机');
      $('shot-odds').textContent = '左轮 ' + last.bullets + ' / 6 · 出局概率 ' + fmtPct(last.bullets);
      $('shot-word').textContent = last.hit ? '砰！' : '咔哒。';
      $('shot-sub').textContent = this.shotSubtitle(st, info, last, lastMe, lastName);
      $('shot-result').classList.add('is-shown');
    },

    shotSubtitle: function (st, info, shot, isMe) {
      const name = isMe ? '你' : (shot.name || '对手');
      if (info.reason === 'tie') {
        if (shot.hit) return name + '的枪膛里恰好有子弹——中弹。';
        return '空膛。' + name + '活了下来。';
      }
      if (shot.hit) {
        if (info.reason === 'fold') return '子弹出膛。' + name + '弃牌开枪，出局了。';
        return '子弹出膛。' + name + '摊牌落败，出局了。';
      }
      return '空膛。' + name + '活了下来。';
    },

    pushShotChip: function (info, i, shot, shooter) {
      const chip = el('span', 'shot-chip ' + (shot.hit ? 'is-hit' : 'is-miss'));
      const prefix = info.reason === 'tie' ? '第 ' + (i + 1) + ' 枪 · ' : '';
      chip.textContent = prefix + shooter + ' · ' + shot.bullets + '/6 · ' + (shot.hit ? '中弹' : '空膛');
      $('shot-history').appendChild(chip);
    },

    endShotOverlay: function () {
      this.shotRunId = (this.shotRunId || 0) + 1;
      this.cancelShotWaits();
      this.shotKey = null;
      this.shotRotor = null;
      const overlay = $('shot-overlay');
      overlay.hidden = true;
      overlay.className = 'overlay shot-overlay';
      $('shot-result').classList.remove('is-shown');
      $('shot-history').innerHTML = '';
    },

    /* ------------------------------ offline banner ------------------------------ */

    tickTimers: function () {
      const st = this.state;
      const offlineBanner = $('disconnect-banner');
      if (!st || this.screen !== 'game') {
        offlineBanner.hidden = true;
        return;
      }
      // Connection banner takes precedence while our own socket is down.
      if (this.wantSocket && !this.ws) {
        offlineBanner.hidden = true;
        return;
      }
      const offline = (st.players || []).map(function (p, seat) {
        return p ? { player: p, seat: seat } : null;
      }).filter(function (x) {
        return x && x.seat !== st.you && !x.player.connected && !x.player.gone;
      });
      if (!offline.length || st.phase === 'gameover') {
        offlineBanner.hidden = true;
        return;
      }
      const graceMs = (st.grace_seconds || 90) * 1000;
      const self = this;
      const first = offline.reduce(function (best, x) {
        const since = x.player.offline_since != null ? x.player.offline_since : self.serverNow();
        x.remainMs = since + graceMs - self.serverNow();
        return !best || x.remainMs < best.remainMs ? x : best;
      }, null);
      const sec = Math.max(0, Math.ceil(first.remainMs / 1000));
      const names = offline.map(function (x) { return x.player.name; }).join('、');
      let text;
      if (first.remainMs <= 0) text = names + ' 掉线超时 · 正在结算…';
      else if (st.phase === 'waiting') text = names + ' 已掉线 · ' + sec + ' 秒内重连有效';
      else text = names + ' 已掉线 · ' + sec + ' 秒后判负，等待重连…';
      $('disconnect-banner-text').textContent = text;
      offlineBanner.hidden = false;
    }
  };

  window.BuckshotApp = App;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { App.init(); });
  } else {
    App.init();
  }
})();
