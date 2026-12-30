/* Procedural effects plus locally hosted background music and action voices. */
window.Sound = (function () {
  let ctx = null;
  let master = null;
  let noiseBuffer = null;
  let enabled = true;
  let unlocked = false;
  let bgm = null;
  let activeVoice = null;
  const voices = {};
  const voicePrefs = { raise: true, call: true, check: true, allin: true };
  const VOICE_STORAGE_KEY = 'bh.voices';
  const MASTER_VOLUME = 0.55;
  const MUSIC_VOLUME = 0.16;
  const MUSIC_DUCK_VOLUME = 0.06;

  function loadVoicePrefs() {
    try {
      const raw = window.localStorage.getItem(VOICE_STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      Object.keys(voicePrefs).forEach(function (kind) {
        if (saved && typeof saved[kind] === 'boolean') voicePrefs[kind] = saved[kind];
      });
    } catch (e) { /* ignore */ }
  }
  loadVoicePrefs();

  function saveVoicePrefs() {
    try { window.localStorage.setItem(VOICE_STORAGE_KEY, JSON.stringify(voicePrefs)); } catch (e) { /* ignore */ }
  }

  function ensure() {
    // Creating an AudioContext before a user gesture only yields a suspended
    // context (and a console warning), so stay silent until unlock() runs.
    if (!unlocked) return null;
    if (ctx) {
      if (ctx.state === 'suspended') ctx.resume().catch(function () {});
      return ctx;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = enabled ? MASTER_VOLUME : 0;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -20;
      comp.knee.value = 24;
      comp.ratio.value = 10;
      comp.attack.value = 0.002;
      comp.release.value = 0.22;
      master.connect(comp);
      comp.connect(ctx.destination);
    } catch (e) {
      ctx = null;
      master = null;
      return null;
    }
    if (ctx.state === 'suspended') ctx.resume().catch(function () {});
    return ctx;
  }

  function initMedia() {
    if (bgm) return;
    bgm = document.getElementById('bgm-audio');
    voices.raise = document.getElementById('raise-audio');
    voices.call = document.getElementById('call-audio');
    voices.check = document.getElementById('check-audio');
    voices.allin = document.getElementById('allin-audio');
    if (bgm) {
      bgm.loop = true;
      bgm.volume = MUSIC_VOLUME;
    }
  }

  function startMusic() {
    if (!enabled || !unlocked) return;
    initMedia();
    if (!bgm) return;
    bgm.volume = activeVoice ? MUSIC_DUCK_VOLUME : MUSIC_VOLUME;
    const promise = bgm.play();
    if (promise && promise.catch) promise.catch(function () {});
  }

  function stopVoice() {
    if (!activeVoice) return;
    activeVoice.pause();
    try { activeVoice.currentTime = 0; } catch (e) { /* ignore */ }
    activeVoice = null;
  }

  function unlock() {
    unlocked = true;
    ensure();
    startMusic();
  }

  function setEnabled(value) {
    enabled = !!value;
    initMedia();
    if (enabled) startMusic();
    else {
      stopVoice();
      if (bgm) bgm.pause();
    }
    if (ctx && master) {
      const t = ctx.currentTime;
      master.gain.cancelScheduledValues(t);
      master.gain.setTargetAtTime(enabled ? MASTER_VOLUME : 0, t, 0.012);
    }
  }

  function announce(kind) {
    if (!enabled || !unlocked || voicePrefs[kind] === false) return;
    initMedia();
    const clip = voices[kind];
    if (!clip) return;
    stopVoice();
    activeVoice = clip;
    clip.volume = kind === 'allin' ? 0.95 : 0.82;
    if (bgm) bgm.volume = MUSIC_DUCK_VOLUME;
    clip.onended = function () {
      if (activeVoice === clip) activeVoice = null;
      if (bgm) bgm.volume = MUSIC_VOLUME;
      clip.onended = null;
    };
    try { clip.currentTime = 0; } catch (e) { /* ignore */ }
    const promise = clip.play();
    if (promise && promise.catch) promise.catch(function () {
      if (activeVoice === clip) activeVoice = null;
      if (bgm) bgm.volume = MUSIC_VOLUME;
    });
  }

  function isEnabled() {
    return enabled;
  }

  function getVoiceSettings() {
    return {
      raise: voicePrefs.raise,
      call: voicePrefs.call,
      check: voicePrefs.check,
      allin: voicePrefs.allin
    };
  }

  function setVoiceEnabled(kind, value) {
    if (!Object.prototype.hasOwnProperty.call(voicePrefs, kind)) return;
    voicePrefs[kind] = !!value;
    saveVoicePrefs();
    if (!voicePrefs[kind]) {
      initMedia();
      if (activeVoice === voices[kind]) {
        stopVoice();
        if (bgm) bgm.volume = MUSIC_VOLUME;
      }
    }
  }

  function getNoise(c) {
    if (!noiseBuffer) {
      const len = Math.floor(c.sampleRate * 2);
      noiseBuffer = c.createBuffer(1, len, c.sampleRate);
      const data = noiseBuffer.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    }
    return noiseBuffer;
  }

  function tone(opt) {
    if (!enabled) return;
    const c = ensure();
    if (!c) return;
    const t0 = c.currentTime + (opt.delay || 0);
    const attack = opt.attack != null ? opt.attack : 0.004;
    const hold = opt.hold || 0;
    const dur = opt.dur || 0.15;
    const vol = Math.max(opt.vol != null ? opt.vol : 0.1, 0.0002);
    const osc = c.createOscillator();
    osc.type = opt.type || 'sine';
    const f0 = Math.max(1, opt.f0 || 440);
    osc.frequency.setValueAtTime(f0, t0);
    if (opt.f1 != null) {
      const f1 = Math.max(1, opt.f1);
      if (opt.curve === 'lin') osc.frequency.linearRampToValueAtTime(f1, t0 + attack + hold + dur);
      else osc.frequency.exponentialRampToValueAtTime(f1, t0 + attack + hold + dur);
    }
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + attack);
    if (hold > 0) g.gain.setValueAtTime(vol, t0 + attack + hold);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + attack + hold + dur);
    osc.connect(g);
    g.connect(master);
    osc.start(t0);
    osc.stop(t0 + attack + hold + dur + 0.06);
  }

  function noise(opt) {
    if (!enabled) return;
    const c = ensure();
    if (!c) return;
    const t0 = c.currentTime + (opt.delay || 0);
    const attack = opt.attack != null ? opt.attack : 0.002;
    const hold = opt.hold || 0;
    const dur = opt.dur || 0.12;
    const vol = Math.max(opt.vol != null ? opt.vol : 0.15, 0.0002);
    const src = c.createBufferSource();
    src.buffer = getNoise(c);
    src.loop = true;
    const filter = c.createBiquadFilter();
    filter.type = opt.filter || 'lowpass';
    filter.Q.value = opt.q != null ? opt.q : 0.8;
    const f0 = Math.max(20, opt.f0 || 1000);
    filter.frequency.setValueAtTime(f0, t0);
    if (opt.f1 != null) {
      filter.frequency.exponentialRampToValueAtTime(Math.max(20, opt.f1), t0 + attack + hold + dur);
    }
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + attack);
    if (hold > 0) g.gain.setValueAtTime(vol, t0 + attack + hold);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + attack + hold + dur);
    src.connect(filter);
    filter.connect(g);
    g.connect(master);
    src.start(t0, Math.random() * 1.5);
    src.stop(t0 + attack + hold + dur + 0.06);
  }

  return {
    unlock: unlock,
    setEnabled: setEnabled,
    isEnabled: isEnabled,
    announce: announce,
    getVoiceSettings: getVoiceSettings,
    setVoiceEnabled: setVoiceEnabled,

    ui: function () {
      tone({ type: 'triangle', f0: 620, f1: 460, dur: 0.045, vol: 0.05 });
      noise({ filter: 'highpass', f0: 2800, dur: 0.018, vol: 0.035 });
    },

    card: function (delay) {
      noise({ filter: 'bandpass', f0: 2300, f1: 1300, q: 1.1, dur: 0.075, vol: 0.16, delay: delay || 0 });
      noise({ filter: 'highpass', f0: 4200, dur: 0.03, vol: 0.05, delay: (delay || 0) + 0.015 });
    },

    flip: function (delay) {
      tone({ type: 'triangle', f0: 320, f1: 180, dur: 0.06, vol: 0.06, delay: delay || 0 });
      noise({ filter: 'bandpass', f0: 1600, q: 1.5, dur: 0.055, vol: 0.1, delay: delay || 0 });
    },

    tick: function (delay) {
      const d = delay || 0;
      noise({ filter: 'bandpass', f0: 3400, q: 7, dur: 0.022, vol: 0.12, delay: d });
      tone({ type: 'triangle', f0: 2300, f1: 1150, dur: 0.028, vol: 0.055, delay: d });
    },

    load: function (delay) {
      const d = delay || 0;
      tone({ type: 'sine', f0: 150, f1: 62, dur: 0.11, vol: 0.28, delay: d });
      noise({ filter: 'bandpass', f0: 1500, q: 2.2, dur: 0.045, vol: 0.13, delay: d + 0.006 });
      tone({ type: 'triangle', f0: 760, f1: 300, dur: 0.04, vol: 0.06, delay: d + 0.012 });
    },

    trigger: function () {
      noise({ filter: 'highpass', f0: 2600, dur: 0.022, vol: 0.24 });
      tone({ type: 'square', f0: 1600, f1: 820, dur: 0.024, vol: 0.07 });
      noise({ filter: 'bandpass', f0: 1700, q: 2.2, dur: 0.036, vol: 0.13, delay: 0.05 });
      tone({ type: 'sine', f0: 96, f1: 58, dur: 0.07, vol: 0.16, delay: 0.02 });
    },

    bang: function () {
      noise({ filter: 'lowpass', f0: 3600, f1: 420, q: 0.7, dur: 0.3, vol: 0.95, attack: 0.001 });
      noise({ filter: 'bandpass', f0: 950, f1: 500, q: 0.6, dur: 0.11, vol: 0.55, attack: 0.001 });
      tone({ type: 'sine', f0: 125, f1: 30, dur: 0.6, vol: 0.9, attack: 0.002 });
      tone({ type: 'square', f0: 70, f1: 32, dur: 0.22, vol: 0.22, attack: 0.002 });
      noise({ filter: 'lowpass', f0: 760, f1: 180, q: 0.5, dur: 1.05, vol: 0.28, attack: 0.015, delay: 0.05 });
      tone({ type: 'sine', f0: 44, f1: 28, dur: 1.0, vol: 0.32, attack: 0.03, delay: 0.05 });
    },

    heartbeat: function () {
      tone({ type: 'sine', f0: 64, f1: 42, dur: 0.12, vol: 0.3 });
      tone({ type: 'sine', f0: 58, f1: 38, dur: 0.14, vol: 0.22, delay: 0.19 });
    },

    win: function () {
      tone({ type: 'sine', f0: 110, dur: 1.1, vol: 0.2, attack: 0.025 });
      tone({ type: 'sine', f0: 164.81, dur: 1.0, vol: 0.11, attack: 0.03, delay: 0.05 });
      tone({ type: 'sine', f0: 220, dur: 0.9, vol: 0.075, attack: 0.03, delay: 0.12 });
      noise({ filter: 'lowpass', f0: 420, q: 0.5, dur: 0.8, vol: 0.08, attack: 0.02, delay: 0.02 });
    },

    lose: function () {
      tone({ type: 'sine', f0: 60, f1: 34, dur: 1.3, vol: 0.3, attack: 0.02 });
      tone({ type: 'sawtooth', f0: 98, f1: 49, dur: 1.15, vol: 0.09, attack: 0.03 });
      noise({ filter: 'lowpass', f0: 320, f1: 110, q: 0.6, dur: 1.0, vol: 0.14, attack: 0.03, delay: 0.04 });
    }
  };
})();
