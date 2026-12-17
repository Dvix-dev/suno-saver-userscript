// ==UserScript==
// @name         Suno Saver
// @namespace    https://github.com/Dvix-dev/suno-saver-userscript
// @version      1.3.0
// @description  Detecta el audio que Suno ya reproduce, lo descifra (esquema Mango) y lo guarda como .m4a.
// @homepageURL  https://github.com/Dvix-dev/suno-saver-userscript
// @supportURL   https://github.com/Dvix-dev/suno-saver-userscript/issues
// @updateURL    https://raw.githubusercontent.com/Dvix-dev/suno-saver-userscript/main/suno-saver.user.js
// @downloadURL  https://raw.githubusercontent.com/Dvix-dev/suno-saver-userscript/main/suno-saver.user.js
// @match        https://suno.com/*
// @match        https://*.suno.com/*
// @grant        GM_xmlhttpRequest
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const PANEL_ID = 'suno-saver-panel';
  const STYLE_ID = 'suno-saver-style';
  const RIGHTS_URL = 'https://suno.com/a/api/mango/rights';
  const tracks = new Map(); // url -> { url, clipId, title, artist }
  let busy = false;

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

  // --- Descarga y descifrado ---

  function fileName(t) {
    const ext = /\.mp3(\?|$)/i.test(t.url) ? 'mp3' : 'm4a';
    const base = [t.artist, t.title].filter(Boolean).join(' - ')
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
      const type = /\.mp3(\?|$)/i.test(t.url) ? 'audio/mpeg' : 'audio/mp4';
      const href = URL.createObjectURL(new Blob([bytes], { type: type }));
      const a = Object.assign(document.createElement('a'), { href: href, download: fileName(t) });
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

  // --- Panel ---

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = [
      '#' + PANEL_ID + '{position:fixed;right:14px;bottom:14px;z-index:2147483647;width:290px;background:#141414;color:#f2f2f2;border:1px solid #333;border-radius:10px;font:12px/1.4 system-ui,sans-serif;overflow:hidden}',
      '#' + PANEL_ID + ' .head{display:flex;justify-content:space-between;padding:8px 10px;background:#1e1e1e;font-weight:600}',
      '#' + PANEL_ID + ' .count{font-weight:400;color:#9a9a9a}',
      '#' + PANEL_ID + ' .now{padding:8px 10px;border-top:1px solid #2a2a2a}',
      '#' + PANEL_ID + ' .now-title{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:6px;color:#ddd}',
      '#' + PANEL_ID + ' button{font:inherit;color:#fff;background:#333;border:0;border-radius:6px;padding:4px 8px;cursor:pointer}',
      '#' + PANEL_ID + ' button:hover{background:#444}',
      '#' + PANEL_ID + ' button:disabled{opacity:.6;cursor:default}',
      '#' + PANEL_ID + ' .primary{width:100%;background:#6c47ff;padding:6px 8px}',
      '#' + PANEL_ID + ' .primary:hover{background:#7c5cff}',
      '#' + PANEL_ID + ' .list{max-height:170px;overflow:auto;border-top:1px solid #2a2a2a}',
      '#' + PANEL_ID + ' .row{display:flex;gap:8px;align-items:center;padding:6px 10px;border-bottom:1px solid #222}',
      '#' + PANEL_ID + ' .row:last-child{border-bottom:0}',
      '#' + PANEL_ID + ' .name{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#' + PANEL_ID + ' .foot{padding:6px 10px;color:#888;border-top:1px solid #2a2a2a}',
    ].join('\n');
    document.head.appendChild(st);
  }

  function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;
    panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.innerHTML =
      '<div class="head">Suno Saver <span class="count"></span></div>' +
      '<div class="now"><div class="now-title">Reproduce una canción…</div>' +
      '<button type="button" class="primary">Guardar canción actual</button></div>' +
      '<div class="list"></div>' +
      '<div class="foot">Descifra lo que ya suena (.m4a). Uso personal.</div>';
    panel.querySelector('.primary').addEventListener('click', function () {
      const all = Array.from(tracks.values());
      if (all.length) save(all[all.length - 1]);
    });
    document.body.appendChild(panel);
    return panel;
  }

  function label(t) {
    if (t.title) return t.artist ? t.artist + ' — ' + t.title : t.title;
    return t.clipId || 'audio';
  }

  function render() {
    if (!document.body) return;
    injectStyle();
    const panel = ensurePanel();
    const list = Array.from(tracks.values());
    const current = list[list.length - 1] || null;

    panel.querySelector('.count').textContent = list.length
      ? list.length + ' pista' + (list.length === 1 ? '' : 's')
      : '';
    panel.querySelector('.now-title').textContent = current ? label(current) : 'Reproduce una canción…';

    const primary = panel.querySelector('.primary');
    primary.disabled = !current || busy;
    primary.textContent = busy ? 'Descargando…' : 'Guardar canción actual';

    const box = panel.querySelector('.list');
    box.textContent = '';
    list.slice(-30).reverse().forEach(function (t) {
      const row = document.createElement('div');
      row.className = 'row';
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = label(t);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = busy ? '…' : 'Guardar';
      btn.disabled = busy;
      btn.addEventListener('click', function () { save(t); });
      row.append(name, btn);
      box.appendChild(row);
    });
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
  setInterval(function () {
    refreshMeta();
    if (document.body && !document.getElementById(PANEL_ID)) render();
  }, 1500);
})();
