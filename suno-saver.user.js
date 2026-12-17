// ==UserScript==
// @name         Suno Saver
// @namespace    https://github.com/Dvix-dev/suno-saver-userscript
// @version      1.8.1
// @description  Detecta el audio que Suno ya reproduce, lo descifra (esquema Mango) y lo guarda como .m4a, .mp3 o .wav.
// @homepageURL  https://github.com/Dvix-dev/suno-saver-userscript
// @supportURL   https://github.com/Dvix-dev/suno-saver-userscript/issues
// @updateURL    https://raw.githubusercontent.com/Dvix-dev/suno-saver-userscript/main/suno-saver.user.js
// @downloadURL  https://raw.githubusercontent.com/Dvix-dev/suno-saver-userscript/main/suno-saver.user.js
// @match        https://suno.com/*
// @match        https://*.suno.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = '1.8.1';
  const PANEL_ID = 'suno-saver-panel';
  const STYLE_ID = 'suno-saver-style';
  const TIP_ID = 'suno-saver-tip';
  const RIGHTS_URL = 'https://suno.com/a/api/mango/rights';
  const CLIP_API = 'https://studio-api.prod.suno.com/api/clip/';
  const REPO_URL = 'https://github.com/Dvix-dev/suno-saver-userscript';
  const RAW_SCRIPT = 'https://raw.githubusercontent.com/Dvix-dev/suno-saver-userscript/main/suno-saver.user.js';
  const LAME_URL = 'https://cdn.jsdelivr.net/npm/@breezystack/lamejs@1.2.7/dist/lamejs.iife.min.js';
  const UI_KEY = 'suno-saver:ui';
  const SETTINGS_KEY = 'suno-saver:settings';
  const RELOAD_KEY = 'suno-saver:reload';

  const tracks = new Map(); // url -> { url, clipId, title, artist, info }
  let busy = false;
  let settingsOpen = false;
  let tipTrack = null;
  let tipEl = null;

  // --- Estado guardado (posición del panel y ajustes) ---

  function loadUi() {
    try {
      const s = JSON.parse(localStorage.getItem(UI_KEY) || '{}');
      return {
        x: typeof s.x === 'number' ? s.x : null,
        y: typeof s.y === 'number' ? s.y : null,
        collapsed: !!s.collapsed,
      };
    } catch (e) {
      return { x: null, y: null, collapsed: false };
    }
  }

  function saveUi() {
    try { localStorage.setItem(UI_KEY, JSON.stringify(ui)); } catch (e) { /* sin almacenamiento */ }
  }

  const ui = loadUi();

  function loadSettings() {
    try {
      const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      const max = Number(s.listMax);
      const updates = s.updates !== false;
      const ext = s.ext === 'mp4' ? 'mp3' : s.ext;
      return {
        ext: ['m4a', 'mp3', 'wav'].indexOf(ext) >= 0 ? ext : 'm4a',
        artist: s.artist !== false,
        updates: updates,
        autoUpdate: updates && s.autoUpdate === true,
        listMax: [0, 10, 30, 50].indexOf(max) >= 0 ? max : 30,
      };
    } catch (e) {
      return { ext: 'm4a', artist: true, updates: true, autoUpdate: false, listMax: 30 };
    }
  }

  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) { /* sin almacenamiento */ }
  }

  const settings = loadSettings();

  // --- Detección ---

  function isAudioUrl(u) {
    return typeof u === 'string' &&
      /^https:\/\//i.test(u) &&
      /\.(m4a|mp3)(\?|$)/i.test(u) &&
      /(cloudfront\.net|suno\.(com|ai))/i.test(u);
  }

  function clipIdFrom(url) {
    const m = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(url);
    return m ? m[0] : '';
  }

  function readMeta() {
    let title = '';
    let artist = '';
    const md = navigator.mediaSession && navigator.mediaSession.metadata;
    if (md) {
      title = md.title || '';
      artist = md.artist || '';
    }
    if (!title) {
      const t = (document.title || '').replace(/\s*\|\s*Suno.*$/i, '').trim();
      if (t && !/^suno$/i.test(t)) title = t;
    }
    return { title: title, artist: artist };
  }

  // La metadata puede llegar un poco después que la URL: actualiza la última pista.
  function refreshMeta() {
    const all = Array.from(tracks.values());
    const last = all[all.length - 1];
    if (!last) return;
    const meta = readMeta();
    if (meta.title && (last.title !== meta.title || last.artist !== meta.artist)) {
      last.title = meta.title;
      last.artist = meta.artist;
      render();
    }
  }

  function addTrack(url) {
    if (!isAudioUrl(url)) return;
    const clean = url.split('#')[0];
    if (tracks.has(clean)) return;
    const meta = readMeta();
    tracks.set(clean, { url: clean, clipId: clipIdFrom(clean), title: meta.title, artist: meta.artist });
    render();
  }

  function scanAudioElements() {
    document.querySelectorAll('audio').forEach(function (a) {
      addTrack(a.currentSrc || a.src);
    });
  }

  // --- Info de la pista (duración y versión) para el tooltip ---

  const infoCache = new Map(); // clipId -> { duration, version }
  const infoPending = new Map(); // clipId -> Promise

  function formatDuration(sec) {
    if (typeof sec !== 'number' || !isFinite(sec) || sec < 0) return '';
    const s = Math.round(sec);
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  function clipInfo(clipId) {
    if (!clipId) return Promise.resolve(null);
    if (infoCache.has(clipId)) return Promise.resolve(infoCache.get(clipId));
    if (infoPending.has(clipId)) return infoPending.get(clipId);
    const p = new Promise(function (resolve) {
      GM_xmlhttpRequest({
        method: 'GET',
        url: CLIP_API + encodeURIComponent(clipId),
        anonymous: true,
        timeout: 15000,
        onload: function (res) {
          if (res.status < 200 || res.status >= 300) return resolve(null);
          try {
            const c = JSON.parse(res.responseText) || {};
            const md = c.metadata || {};
            const info = {
              duration: typeof md.duration === 'number' ? md.duration : null,
              version: c.major_model_version || c.model_name || c.model || md.model || '',
            };
            infoCache.set(clipId, info);
            resolve(info);
          } catch (e) {
            resolve(null);
          }
        },
        onerror: function () { resolve(null); },
        ontimeout: function () { resolve(null); },
      });
    });
    infoPending.set(clipId, p);
    p.then(function () { infoPending.delete(clipId); });
    return p;
  }

  function ensureTip() {
    if (tipEl && tipEl.isConnected) return tipEl;
    tipEl = document.createElement('div');
    tipEl.id = TIP_ID;
    tipEl.style.cssText = 'position:fixed;z-index:2147483647;display:none;pointer-events:none;' +
      'background:#222;color:#fff;border:1px solid #444;border-radius:6px;padding:4px 8px;' +
      'font:11px/1.4 system-ui,sans-serif;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,.4)';
    document.body.appendChild(tipEl);
    return tipEl;
  }

  function hideTip() {
    tipTrack = null;
    if (tipEl) tipEl.style.display = 'none';
  }

  function placeTip(el) {
    const tip = ensureTip();
    const r = el.getBoundingClientRect();
    tip.style.display = 'block';
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    tip.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
    tip.style.top = (r.top - h - 6 >= 4 ? r.top - h - 6 : r.bottom + 6) + 'px';
  }

  function tipText(info) {
    if (info === null) return 'Sin datos de duración y versión';
    const dur = info.duration !== null ? formatDuration(info.duration) : '—';
    const ver = info.version ? 'Suno ' + info.version : 'versión —';
    return dur + ' · ' + ver;
  }

  function showTip(t, el) {
    tipTrack = t;
    const tip = ensureTip();
    const show = function (text) {
      tip.textContent = text;
      placeTip(el);
    };
    if (t.info !== undefined) {
      show(tipText(t.info));
      return;
    }
    show('Cargando info…');
    clipInfo(t.clipId).then(function (info) {
      t.info = info;
      if (tipTrack === t) show(tipText(info));
    });
  }

  // --- Descarga y descifrado ---

  function fileName(t, ext) {
    const parts = [];
    if (settings.artist && t.artist) parts.push(t.artist);
    if (t.title) parts.push(t.title);
    const base = parts.join(' - ')
      .replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim() || ('suno-' + (t.clipId || Date.now()));
    return base.slice(0, 120) + '.' + ext;
  }

  function hasAudioHeader(b) {
    if (!b || b.length < 12) return false;
    const tag = function (o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); };
    return tag(4) === 'ftyp' || tag(0) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0);
  }

  function downloadBytes(url) {
    return new Promise(function (resolve, reject) {
      GM_xmlhttpRequest({
        method: 'GET',
        url: url,
        responseType: 'arraybuffer',
        onload: function (res) {
          if (res.status >= 200 && res.status < 300 && res.response) resolve(new Uint8Array(res.response));
          else reject(new Error('CDN: HTTP ' + res.status));
        },
        onerror: function () { reject(new Error('CDN: error de red')); },
      });
    });
  }

  // Debe ser anónimo (sin cookies): así devuelve { key, iv, glt }.
  async function getRights(clipId) {
    const r = await fetch(RIGHTS_URL, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content_params: { content_id: clipId, content_type: 'clip' } }),
    });
    if (!r.ok) throw new Error('servicio de claves: HTTP ' + r.status);
    const d = await r.json();
    if (!d.key || !d.iv || !d.glt) throw new Error('el servicio de claves no devolvió glt');
    return d;
  }

  // Esquema Mango: userKey = SHA-256(glt); key e iv llegan en AES-GCM
  // (nonce = 12 primeros bytes, AAD = id del clip); el audio es AES-CTR-128.
  async function decrypt(clipId, data) {
    const enc = new TextEncoder();
    const subtle = crypto.subtle;
    const rights = await getRights(clipId);
    const userKey = await subtle.digest('SHA-256', enc.encode(rights.glt));
    const gcmKey = await subtle.importKey('raw', userKey, { name: 'AES-GCM' }, false, ['decrypt']);
    const aad = enc.encode(clipId);
    const unwrap = async function (s) {
      const b = Uint8Array.from(atob(s), function (c) { return c.charCodeAt(0); });
      const raw = await subtle.decrypt(
        { name: 'AES-GCM', iv: b.slice(0, 12), additionalData: aad },
        gcmKey,
        b.slice(12)
      );
      return new Uint8Array(raw);
    };
    const parts = await Promise.all([unwrap(rights.key), unwrap(rights.iv)]);
    const ctrKey = await subtle.importKey('raw', parts[0], { name: 'AES-CTR' }, false, ['decrypt']);
    const out = new Uint8Array(await subtle.decrypt({ name: 'AES-CTR', counter: parts[1], length: 128 }, ctrKey, data));
    if (!hasAudioHeader(out)) throw new Error('la clave no descifró el audio');
    return out;
  }

  // Convierte el audio (Opus en M4A) a WAV PCM 16 bits con WebAudio.
  async function toWav(bytes) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    try {
      const buf = await ctx.decodeAudioData(bytes.slice().buffer);
      const ch = buf.numberOfChannels;
      const len = buf.length;
      const sr = buf.sampleRate;
      const out = new ArrayBuffer(44 + len * ch * 2);
      const v = new DataView(out);
      const wr = function (o, s) { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
      wr(0, 'RIFF');
      v.setUint32(4, 36 + len * ch * 2, true);
      wr(8, 'WAVE');
      wr(12, 'fmt ');
      v.setUint32(16, 16, true);
      v.setUint16(20, 1, true);
      v.setUint16(22, ch, true);
      v.setUint32(24, sr, true);
      v.setUint32(28, sr * ch * 2, true);
      v.setUint16(32, ch * 2, true);
      v.setUint16(34, 16, true);
      wr(36, 'data');
      v.setUint32(40, len * ch * 2, true);
      const chans = [];
      for (let c = 0; c < ch; c++) chans.push(buf.getChannelData(c));
      let off = 44;
      for (let i = 0; i < len; i++) {
        for (let c = 0; c < ch; c++) {
          const s = Math.max(-1, Math.min(1, chans[c][i]));
          v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
          off += 2;
        }
      }
      return new Uint8Array(out);
    } finally {
      if (ctx.close) ctx.close();
    }
  }

  // Codificador MP3 (lamejs): se carga de jsDelivr la primera vez que hace falta.
  let lameLoading = null;
  function loadLame() {
    if (lameLoading) return lameLoading;
    lameLoading = new Promise(function (resolve, reject) {
      GM_xmlhttpRequest({
        method: 'GET',
        url: LAME_URL,
        timeout: 30000,
        onload: function (res) {
          if (res.status < 200 || res.status >= 300) return reject(new Error('MP3: HTTP ' + res.status));
          try {
            const lame = new Function(res.responseText + '\n; return lamejs;')();
            if (!lame || !lame.Mp3Encoder) return reject(new Error('MP3: codificador no válido'));
            resolve(lame);
          } catch (e) {
            reject(e);
          }
        },
        onerror: function () { reject(new Error('MP3: error de red')); },
        ontimeout: function () { reject(new Error('MP3: tiempo agotado')); },
      });
    });
    lameLoading.catch(function () { lameLoading = null; });
    return lameLoading;
  }

  function toInt16(f32) {
    const out = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const s = Math.max(-1, Math.min(1, f32[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  // Convierte el audio a MP3 192 kb/s (estéreo o mono) con WebAudio y lamejs.
  async function toMp3(bytes) {
    const lamejs = await loadLame();
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    let buf;
    try {
      buf = await ctx.decodeAudioData(bytes.slice().buffer);
    } finally {
      if (ctx.close) ctx.close();
    }
    const ch = Math.min(2, buf.numberOfChannels);
    const enc = new lamejs.Mp3Encoder(ch, buf.sampleRate, 192);
    const L = buf.getChannelData(0);
    const R = ch > 1 ? buf.getChannelData(1) : null;
    const BLOCK = 1152;
    const chunks = [];
    let total = 0;
    for (let i = 0; i < L.length; i += BLOCK) {
      const l = toInt16(L.subarray(i, i + BLOCK));
      const out = R ? enc.encodeBuffer(l, toInt16(R.subarray(i, i + BLOCK))) : enc.encodeBuffer(l);
      if (out.length) { chunks.push(out); total += out.length; }
    }
    const end = enc.flush();
    if (end.length) { chunks.push(end); total += end.length; }
    const res = new Uint8Array(total);
    let off = 0;
    chunks.forEach(function (c) { res.set(c, off); off += c.length; });
    return res;
  }

  async function save(t) {
    if (busy) return;
    busy = true;
    refreshMeta();
    render();
    try {
      const raw = await downloadBytes(t.url);
      let bytes = raw;
      if (!hasAudioHeader(raw)) {
        if (!t.clipId) throw new Error('la URL no tiene ID de clip');
        bytes = await decrypt(t.clipId, raw);
      }
      const ext = /\.mp3(\?|$)/i.test(t.url) ? 'mp3' : settings.ext;
      if (ext === 'wav') {
        try {
          bytes = await toWav(bytes);
        } catch (e) {
          throw new Error('no se pudo convertir a WAV');
        }
      } else if (ext === 'mp3') {
        try {
          bytes = await toMp3(bytes);
        } catch (e) {
          const why = e && e.message ? e.message : '';
          throw new Error('no se pudo convertir a MP3' + (why ? ' (' + why + ')' : ''));
        }
      }
      const types = { m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav' };
      const href = URL.createObjectURL(new Blob([bytes], { type: types[ext] || 'application/octet-stream' }));
      const a = Object.assign(document.createElement('a'), { href: href, download: fileName(t, ext) });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(href); }, 60000);
    } catch (err) {
      alert('No se pudo guardar: ' + (err && err.message ? err.message : err));
    } finally {
      busy = false;
      render();
    }
  }

  // --- Aviso de actualizaciones del repo ---

  function cmpVer(a, b) {
    const pa = String(a).split('.').map(Number);
    const pb = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d > 0 ? 1 : -1;
    }
    return 0;
  }

  function setNotice(text, href) {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    const el = panel.querySelector('.notice');
    el.textContent = '';
    if (!text) {
      el.style.display = 'none';
      return;
    }
    el.style.display = 'block';
    if (href) {
      const a = document.createElement('a');
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = text;
      el.appendChild(a);
    } else {
      el.textContent = text;
    }
  }

  function setSettingMsg(text) {
    const panel = document.getElementById(PANEL_ID);
    if (panel) panel.querySelector('.set-msg').textContent = text;
  }

  let updateAt = 0;

  function openUpdate() {
    const url = RAW_SCRIPT + '?t=' + Date.now();
    try { localStorage.setItem(RELOAD_KEY, '1'); } catch (e) { /* sin almacenamiento */ }
    updateAt = Date.now();
    try {
      if (typeof GM_openInTab === 'function') GM_openInTab(url, { active: true, insert: true });
      else window.open(url, '_blank', 'noopener');
    } catch (e) {
      window.open(url, '_blank', 'noopener');
    }
  }

  // Tras abrir la actualización, al volver a la pestaña se recarga la página
  // para que Tampermonkey cargue la versión nueva.
  function reloadAfterUpdate() {
    if (!updateAt || document.visibilityState === 'hidden') return;
    let pending = false;
    try { pending = !!localStorage.getItem(RELOAD_KEY); } catch (e) { /* sin almacenamiento */ }
    if (!pending) { updateAt = 0; return; }
    if (Date.now() - updateAt < 1500) return;
    updateAt = 0;
    try { localStorage.removeItem(RELOAD_KEY); } catch (e) { /* sin almacenamiento */ }
    location.reload();
  }

  function checkUpdates(manual) {
    if (!manual && !settings.updates) return;
    setSettingMsg('Comprobando…');
    GM_xmlhttpRequest({
      method: 'GET',
      url: RAW_SCRIPT + '?t=' + Date.now(),
      timeout: 15000,
      onload: function (res) {
        const m = res.status >= 200 && res.status < 300 && /@version\s+([\d.]+)/.exec(res.responseText || '');
        if (!m) {
          setSettingMsg('No se pudo comprobar la versión.');
          return;
        }
        if (cmpVer(m[1], VERSION) > 0) {
          if (settings.updates) {
            if (settings.autoUpdate) {
              setNotice('Actualizando a la versión ' + m[1] + '…', REPO_URL);
              setSettingMsg('Actualizando a ' + m[1] + '…');
              openUpdate();
            } else {
              setNotice('Nueva versión ' + m[1] + ' disponible (tienes ' + VERSION + '). Ver en GitHub', REPO_URL);
              setSettingMsg('Hay una versión nueva: ' + m[1]);
              if (confirm('Hay una versión nueva (' + m[1] + '). ¿Actualizar ahora?')) openUpdate();
            }
          } else {
            setSettingMsg('Hay una versión nueva: ' + m[1]);
          }
        } else {
          setNotice('');
          setSettingMsg('Estás al día (v' + VERSION + ').');
        }
      },
      onerror: function () { setSettingMsg('No se pudo comprobar (sin conexión).'); },
      ontimeout: function () { setSettingMsg('No se pudo comprobar (tiempo agotado).'); },
    });
  }

  // --- Panel ---

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = [
      '#' + PANEL_ID + '{position:fixed;right:14px;bottom:14px;z-index:2147483647;width:290px;max-width:calc(100vw - 16px);background:#141414;color:#f2f2f2;border:1px solid #333;border-radius:10px;font:12px/1.4 system-ui,sans-serif;overflow:hidden}',
      '#' + PANEL_ID + '.dragging{opacity:.9}',
      '#' + PANEL_ID + ' .head{display:flex;align-items:center;gap:6px;padding:6px 6px 6px 10px;background:#1e1e1e;font-weight:600;cursor:grab;touch-action:none;user-select:none}',
      '#' + PANEL_ID + ' .title{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#' + PANEL_ID + ' .count{font-weight:400;color:#9a9a9a}',
      '#' + PANEL_ID + ' .min{background:#2a2a2a;line-height:18px;padding:0 7px}',
      '#' + PANEL_ID + ' .gear{background:#2a2a2a;line-height:18px;padding:0 7px}',
      '#' + PANEL_ID + ' .gear.active{background:#6c47ff}',
      '#' + PANEL_ID + ' .notice{display:none;padding:6px 10px;background:#2b2450;border-top:1px solid #3a3168;font-size:11px}',
      '#' + PANEL_ID + ' .notice a{color:#cfc4ff}',
      '#' + PANEL_ID + ' button{font:inherit;color:#fff;background:#333;border:0;border-radius:6px;padding:4px 8px;cursor:pointer}',
      '#' + PANEL_ID + ' button:hover{background:#444}',
      '#' + PANEL_ID + ' button:disabled{opacity:.6;cursor:default}',
      '#' + PANEL_ID + ' select{background:#222;color:#eee;border:1px solid #444;border-radius:5px;font:inherit;padding:2px 4px}',
      '#' + PANEL_ID + ' input[type=checkbox]{accent-color:#6c47ff;margin:0}',
      '#' + PANEL_ID + ' .primary{width:100%;background:#6c47ff;padding:6px 8px}',
      '#' + PANEL_ID + ' .primary:hover{background:#7c5cff}',
      '#' + PANEL_ID + ' .now{padding:8px 10px;border-top:1px solid #2a2a2a}',
      '#' + PANEL_ID + ' .now-title{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:6px;color:#ddd}',
      '#' + PANEL_ID + ' .list{max-height:190px;overflow:auto;border-top:1px solid #2a2a2a}',
      '#' + PANEL_ID + ' .row{display:flex;gap:6px;align-items:center;padding:6px 10px;border-bottom:1px solid #222}',
      '#' + PANEL_ID + ' .row:last-child{border-bottom:0}',
      '#' + PANEL_ID + ' .name{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#' + PANEL_ID + ' .badge{display:inline-block;min-width:14px;text-align:center;margin-right:5px;padding:0 4px;border-radius:8px;background:#6c47ff;color:#fff;font-size:10px;line-height:14px}',
      '#' + PANEL_ID + ' .del{background:#3a2020;padding:4px 6px}',
      '#' + PANEL_ID + ' .del:hover{background:#5a2a2a}',
      '#' + PANEL_ID + ' .foot{padding:6px 10px;color:#888;border-top:1px solid #2a2a2a}',
      '#' + PANEL_ID + ' .settings{display:none;padding:8px 10px;border-top:1px solid #2a2a2a}',
      '#' + PANEL_ID + '.settings-open .settings{display:block}',
      '#' + PANEL_ID + '.settings-open .now,#' + PANEL_ID + '.settings-open .list,#' + PANEL_ID + '.settings-open .foot{display:none}',
      '#' + PANEL_ID + ' .set-row{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:7px}',
      '#' + PANEL_ID + ' .set-row label{display:flex;align-items:center;gap:6px}',
      '#' + PANEL_ID + ' .set-sub{margin-left:20px}',
      '#' + PANEL_ID + ' .set-sub.off{opacity:.45}',
      '#' + PANEL_ID + ' .set-actions{display:flex;gap:6px;margin-bottom:6px}',
      '#' + PANEL_ID + ' .set-msg{color:#9a9a9a;font-size:11px;min-height:16px}',
      '#' + PANEL_ID + '.collapsed .now,#' + PANEL_ID + '.collapsed .list,#' + PANEL_ID + '.collapsed .foot,#' + PANEL_ID + '.collapsed .settings,#' + PANEL_ID + '.collapsed .notice{display:none}',
    ].join('\n');
    document.head.appendChild(st);
  }

  function placePanel(panel, x, y) {
    const w = panel.offsetWidth || 290;
    const h = panel.offsetHeight || 40;
    ui.x = Math.max(0, Math.min(Math.round(x), Math.max(0, window.innerWidth - w)));
    ui.y = Math.max(0, Math.min(Math.round(y), Math.max(0, window.innerHeight - h)));
    panel.style.left = ui.x + 'px';
    panel.style.top = ui.y + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  function setCollapsed(panel, value) {
    ui.collapsed = !!value;
    panel.classList.toggle('collapsed', ui.collapsed);
    const btn = panel.querySelector('.min');
    btn.textContent = ui.collapsed ? '+' : '–';
    btn.title = ui.collapsed ? 'Mostrar panel' : 'Minimizar panel';
    if (ui.x !== null && ui.y !== null) placePanel(panel, ui.x, ui.y);
    saveUi();
  }

  function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;
    panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.innerHTML =
      '<div class="head"><span class="title">Suno Saver</span><span class="count"></span>' +
      '<button type="button" class="gear" title="Ajustes">⚙</button>' +
      '<button type="button" class="min"></button></div>' +
      '<div class="notice"></div>' +
      '<div class="settings">' +
      '<div class="set-row"><span>Extensión al guardar</span>' +
      '<select class="set-ext"><option value="m4a">M4A (original)</option><option value="mp3">MP3 (convertido)</option><option value="wav">WAV (convertido)</option></select></div>' +
      '<div class="set-row"><label><input type="checkbox" class="set-artist"> Incluir artista en el nombre</label></div>' +
      '<div class="set-row"><label><input type="checkbox" class="set-updates"> Avisar de nuevas versiones</label></div>' +
      '<div class="set-row set-sub"><label><input type="checkbox" class="set-auto"> Actualizar automáticamente</label></div>' +
      '<div class="set-row"><span>Pistas en la lista</span>' +
      '<select class="set-max"><option value="10">10</option><option value="30">30</option><option value="50">50</option><option value="0">Todas</option></select></div>' +
      '<div class="set-actions"><button type="button" class="set-check">Buscar actualizaciones</button>' +
      '<button type="button" class="set-clear">Vaciar lista</button></div>' +
      '<div class="set-msg"></div>' +
      '</div>' +
      '<div class="now"><div class="now-title">Reproduce una canción…</div>' +
      '<button type="button" class="primary">Guardar canción actual</button></div>' +
      '<div class="list"></div>' +
      '<div class="foot">Descifra lo que ya suena (.m4a). Uso personal.</div>';

    const q = function (sel) { return panel.querySelector(sel); };

    q('.primary').addEventListener('click', function () {
      const all = Array.from(tracks.values());
      if (all.length) save(all[all.length - 1]);
    });

    const extSel = q('.set-ext');
    extSel.value = settings.ext;
    extSel.addEventListener('change', function () {
      settings.ext = ['m4a', 'mp3', 'wav'].indexOf(extSel.value) >= 0 ? extSel.value : 'm4a';
      saveSettings();
    });

    const artChk = q('.set-artist');
    artChk.checked = settings.artist;
    artChk.addEventListener('change', function () {
      settings.artist = artChk.checked;
      saveSettings();
    });

    const autoRow = q('.set-sub');
    const autoChk = q('.set-auto');
    const syncAuto = function () {
      autoChk.disabled = !settings.updates;
      autoChk.checked = settings.autoUpdate;
      autoRow.classList.toggle('off', !settings.updates);
    };
    autoChk.checked = settings.autoUpdate;
    syncAuto();
    autoChk.addEventListener('change', function () {
      settings.autoUpdate = autoChk.checked && settings.updates;
      saveSettings();
    });

    const updChk = q('.set-updates');
    updChk.checked = settings.updates;
    updChk.addEventListener('change', function () {
      settings.updates = updChk.checked;
      if (!settings.updates) settings.autoUpdate = false;
      saveSettings();
      syncAuto();
      if (settings.updates) checkUpdates(false);
      else setNotice('');
    });

    const maxSel = q('.set-max');
    maxSel.value = String(settings.listMax);
    maxSel.addEventListener('change', function () {
      settings.listMax = [0, 10, 30, 50].indexOf(Number(maxSel.value)) >= 0 ? Number(maxSel.value) : 30;
      saveSettings();
      render();
    });

    q('.set-check').addEventListener('click', function () { checkUpdates(true); });
    q('.set-clear').addEventListener('click', function () {
      tracks.clear();
      hideTip();
      render();
    });

    q('.gear').addEventListener('click', function () {
      settingsOpen = !settingsOpen;
      if (settingsOpen && ui.collapsed) setCollapsed(panel, false);
      panel.classList.toggle('settings-open', settingsOpen);
      q('.gear').classList.toggle('active', settingsOpen);
      hideTip();
    });

    q('.min').addEventListener('click', function () {
      setCollapsed(panel, !ui.collapsed);
    });

    q('.list').addEventListener('scroll', hideTip);

    document.body.appendChild(panel);
    panel.classList.toggle('settings-open', settingsOpen);
    q('.gear').classList.toggle('active', settingsOpen);
    setCollapsed(panel, ui.collapsed);
    if (ui.x !== null && ui.y !== null) placePanel(panel, ui.x, ui.y);

    // Arrastrar desde la cabecera. Doble clic rápido: volver abajo a la derecha.
    let drag = null;
    let lastDown = 0;
    const head = q('.head');
    const resetPos = function () {
      drag = null;
      panel.classList.remove('dragging');
      placePanel(panel, window.innerWidth - (panel.offsetWidth || 290) - 14, window.innerHeight - (panel.offsetHeight || 40) - 14);
      saveUi();
    };
    head.addEventListener('pointerdown', function (e) {
      if (e.target.closest('button')) return;
      const now = Date.now();
      if (now - lastDown < 400) {
        lastDown = 0;
        resetPos();
        e.preventDefault();
        return;
      }
      lastDown = now;
      const r = panel.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      head.setPointerCapture(e.pointerId);
      panel.classList.add('dragging');
      e.preventDefault();
    });
    head.addEventListener('pointermove', function (e) {
      if (drag) placePanel(panel, e.clientX - drag.dx, e.clientY - drag.dy);
    });
    const endDrag = function () {
      if (!drag) return;
      drag = null;
      panel.classList.remove('dragging');
      saveUi();
    };
    head.addEventListener('pointerup', endDrag);
    head.addEventListener('pointercancel', endDrag);
    return panel;
  }

  function label(t) {
    return t.title || t.clipId || 'audio';
  }

  function render() {
    if (!document.body) return;
    hideTip();
    injectStyle();
    const panel = ensurePanel();
    const list = Array.from(tracks.values());
    const current = list[list.length - 1] || null;

    // Numeración para pistas con el mismo nombre.
    const counts = {};
    list.forEach(function (t) {
      const k = label(t);
      counts[k] = (counts[k] || 0) + 1;
    });
    const seen = {};
    const ords = list.map(function (t) {
      const k = label(t);
      if (counts[k] < 2) return 0;
      seen[k] = (seen[k] || 0) + 1;
      return seen[k];
    });

    panel.querySelector('.count').textContent = list.length
      ? list.length + ' pista' + (list.length === 1 ? '' : 's')
      : '';
    panel.querySelector('.now-title').textContent = current ? label(current) : 'Reproduce una canción…';

    const primary = panel.querySelector('.primary');
    primary.disabled = !current || busy;
    primary.textContent = busy ? 'Descargando…' : 'Guardar canción actual';

    const box = panel.querySelector('.list');
    box.textContent = '';
    const max = settings.listMax > 0 ? settings.listMax : list.length;
    const start = Math.max(0, list.length - max);
    for (let i = list.length - 1; i >= start; i--) {
      const t = list[i];
      const row = document.createElement('div');
      row.className = 'row';

      const name = document.createElement('span');
      name.className = 'name';
      if (ords[i]) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = String(ords[i]);
        name.appendChild(badge);
      }
      name.appendChild(document.createTextNode(label(t)));
      name.addEventListener('mouseenter', function () { showTip(t, name); });
      name.addEventListener('mouseleave', hideTip);

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.textContent = busy ? '…' : 'Guardar';
      saveBtn.disabled = busy;
      saveBtn.addEventListener('click', function () { save(t); });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'del';
      delBtn.title = 'Quitar de la lista';
      delBtn.textContent = '×';
      delBtn.addEventListener('click', function () {
        tracks.delete(t.url);
        hideTip();
        render();
      });

      row.append(name, saveBtn, delBtn);
      box.appendChild(row);
    }
  }

  // --- Arranque ---

  render();
  scanAudioElements();
  try {
    new PerformanceObserver(function (list) {
      list.getEntries().forEach(function (e) { addTrack(e.name); });
    }).observe({ type: 'resource', buffered: true });
  } catch (e) {
    performance.getEntriesByType('resource').forEach(function (e) { addTrack(e.name); });
  }
  document.addEventListener('play', function () {
    scanAudioElements();
    refreshMeta();
  }, true);
  window.addEventListener('resize', function () {
    const panel = document.getElementById(PANEL_ID);
    if (panel && ui.x !== null && ui.y !== null) placePanel(panel, ui.x, ui.y);
  });
  window.addEventListener('scroll', hideTip, true);
  try { localStorage.removeItem(RELOAD_KEY); } catch (e) { /* sin almacenamiento */ }
  window.addEventListener('focus', reloadAfterUpdate);
  document.addEventListener('visibilitychange', reloadAfterUpdate);
  setInterval(function () {
    refreshMeta();
    if (document.body && !document.getElementById(PANEL_ID)) render();
  }, 1500);
  checkUpdates(false);
})();
