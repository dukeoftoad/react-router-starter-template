(function () {
  "use strict";

  function resolveApiBase() {
    var saved = "";
    try { saved = localStorage.getItem("nebula-tv-api-base") || ""; } catch (e) {}
    var base = saved || window.NEBULA_API_BASE || window.location.origin;
    if (!base || base.indexOf("__NEBULA_URL__") === 0) return "";
    return String(base).replace(/\/$/, "");
  }
  var API = resolveApiBase();

  /* ── LAN Cache (pendrive-backed proxy on the home network) ──
   * Optional. When set and reachable, video bytes stream from the LAN cache
   * (instant replays/seeks, survives internet drops); JSON APIs always go
   * direct to the backend. Falls back transparently when unreachable. */
  function resolveCacheBase() {
    var saved = "";
    try { saved = localStorage.getItem("nebula-tv-cache-base") || ""; } catch (e) {}
    return String(saved || "").replace(/\/$/, "");
  }
  var CACHE = resolveCacheBase();
  var cacheOk = false;
  function streamBase() {
    return (CACHE && cacheOk) ? CACHE : API;
  }
  function cacheStatus() {
    if (!CACHE) return "Off — direct streaming";
    return cacheOk ? "Connected — caching" : "Configured — not reachable (direct fallback)";
  }
  function pingCache(done) {
    if (!CACHE) { cacheOk = false; if (done) done(false); return; }
    var xhr = new XMLHttpRequest();
    var settled = false;
    function finish(ok) {
      if (settled) return;
      settled = true;
      cacheOk = ok;
      if (done) done(ok);
    }
    try {
      xhr.open("GET", CACHE + "/healthz", true);
      xhr.timeout = 3000;
      xhr.onreadystatechange = function () {
        if (xhr.readyState !== 4) return;
        var ok = xhr.status >= 200 && xhr.status < 300;
        if (ok) {
          try { ok = JSON.parse(xhr.responseText).ok === true; } catch (e) { ok = false; }
        }
        finish(ok);
      };
      xhr.onerror = function () { finish(false); };
      xhr.ontimeout = function () { finish(false); };
      xhr.send(null);
    } catch (e) { finish(false); }
  }

  var root;
  var state = {
    view: "home",
    catalog: null,
    movie: null,
    movieId: 0,
    sources: null,
    sourceMeta: null,
    sourcesNote: "",
    modal: "",
    token: "",
    title: "",
    playing: false,
    pickerPosition: 0,
    genreId: 0,
    genreName: "",
    speed: 1,
    gain: 1,
    retrySource: null,
    retryPosition: 0,
    serverAudioTracks: null,
    controlsVisible: true,
    buffering: true,
    current: 0,
    duration: 0,
    totalDuration: 0,
    seekOffset: 0,
    mkvHeaderEnd: 0,
    bufferedEnd: 0,
    resumeAt: 0,
    lastSave: 0,
    autoRetries: 0,
    lastProgressAt: 0,
    ended: false,
    error: "",
    searchQuery: "",
    searchResults: null,
    searchError: "",
    suggestions: [],
    loading: false,
    pinError: "",
    pinRequired: false
  };
  var hideTimer = null;
  var progressTimer = null;
  var clockTimer = null;
  var osdTimer = null;
  var suggestTimer = null;
  var mkvSeekTimer = null;
  var stallWatchTimer = null;
  var mkvSeekSeq = 0;
  var searchSeq = 0;
  var suggestSeq = 0;
  var currentVideo = null;
  var tvAudioChain = null;
  var lastBackAt = 0;

  function request(method, path, body, done) {
    var xhr = new XMLHttpRequest();
    var settled = false;
    function finish(status, data) {
      if (settled) return;
      settled = true;
      done(status, data);
    }
    xhr.open(method, API + path, true);
    xhr.withCredentials = window.location.protocol !== "file:";
    xhr.timeout = 55000;
    xhr.setRequestHeader("Accept", "application/json");
    var ucfg = ucfgHeader();
    if (ucfg) xhr.setRequestHeader("x-nebula-config", ucfg);
    if (body !== null && body !== undefined) xhr.setRequestHeader("Content-Type", "application/json");
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      var data = {};
      try { data = xhr.responseText ? JSON.parse(xhr.responseText) : {}; } catch (e) {}
      finish(xhr.status, data);
    };
    xhr.onerror = function () { finish(0, { error: "Network error. Check the TV's internet connection, then retry." }); };
    xhr.ontimeout = function () { finish(0, { error: "The server took too long to respond. The Telegram connection may be recovering; please retry." }); };
    xhr.send(body === null || body === undefined ? null : JSON.stringify(body));
  }

  function safeGet(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }
  function safeSet(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
  }
  function safeDel(key) {
    try { localStorage.removeItem(key); } catch (e) {}
  }

  /* ── User API keys (bring your own credentials) ──
   * Same wire format as the website settings page: the keys live in
   * localStorage and are sent to the backend as the base64url JSON
   * `x-nebula-config` header on every XHR. When hosted on http(s), they are
   * mirrored into the nb_ucfg cookie so <video> stream requests (which
   * cannot carry custom headers) reach the server with the same keys.
   * Inside the bundled IPK (file://) cookies are unavailable, so stream and
   * track URLs carry ?cfg= instead — accepted only by /api/stream and
   * /api/tracks, capped and validated server-side.
   * Mirrors src/lib/userconfig.ts and src/lib/userConfigClient.ts. */
  var UCFG_KEY = "nebula.userConfig.v1";
  var UCFG_COOKIE = "nb_ucfg";
  var UCFG_MAX_ENCODED = 6000;

  function b64urlEncode(value) {
    var bytes;
    if (typeof TextEncoder === "function") {
      bytes = new TextEncoder().encode(value);
    } else {
      var utf8 = unescape(encodeURIComponent(value));
      bytes = new Uint8Array(utf8.length);
      for (var b = 0; b < utf8.length; b += 1) bytes[b] = utf8.charCodeAt(b);
    }
    var bin = "";
    for (var i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  /** Shape sent over the wire — empty strings/zeros, same JSON as the site. */
  function ucfgWire(cfg) {
    return {
      tmdbApiKey: cfg.tmdbApiKey || "",
      telegramApiId: cfg.telegramApiId || 0,
      telegramApiHash: cfg.telegramApiHash || "",
      telegramSession: cfg.telegramSession || "",
      telegramChannels: cfg.telegramChannels || [],
      telegramSearchBot: cfg.telegramSearchBot || ""
    };
  }

  function ucfgEncoded(cfg) {
    return b64urlEncode(JSON.stringify(ucfgWire(cfg)));
  }

  function ucfgHasKeys(cfg) {
    return Boolean(cfg && (
      cfg.tmdbApiKey ||
      (cfg.telegramApiId && cfg.telegramApiHash && cfg.telegramSession) ||
      (cfg.telegramChannels && cfg.telegramChannels.length) ||
      cfg.telegramSearchBot
    ));
  }

  function loadUserCfg() {
    var cfg = safeGet(UCFG_KEY, null);
    return ucfgHasKeys(cfg) ? cfg : null;
  }

  function tgCfgComplete(cfg) {
    return Boolean(cfg && cfg.telegramApiId && cfg.telegramApiHash && cfg.telegramSession);
  }

  /** Validate + normalize the settings form into a stored config (or null to clear). */
  function ucfgFromDraft(draft) {
    var cfg = {
      tmdbApiKey: draft.tmdbApiKey.trim(),
      telegramApiId: draft.telegramApiId.trim(),
      telegramApiHash: draft.telegramApiHash.trim(),
      telegramSession: draft.telegramSession.trim(),
      telegramChannels: [],
      telegramSearchBot: draft.telegramSearchBot.trim().replace(/^@/, "")
    };
    if (cfg.telegramApiId && !/^\d+$/.test(cfg.telegramApiId)) {
      return { error: "Telegram API ID must be a number (my.telegram.org \u2192 API development tools)." };
    }
    var channels = draft.telegramChannels.split(",");
    for (var i = 0; i < channels.length; i += 1) {
      var c = channels[i].trim().replace(/^@/, "");
      if (c) cfg.telegramChannels.push(c);
    }
    if (cfg.telegramChannels.length > 50) {
      return { error: "At most 50 Telegram channels can be saved." };
    }
    cfg.telegramApiId = cfg.telegramApiId ? Number(cfg.telegramApiId) : 0;
    if (!ucfgHasKeys(cfg)) return { cfg: null };
    var encoded = ucfgEncoded(cfg);
    if (encoded.length > UCFG_MAX_ENCODED) {
      return { error: "Saved keys are too large (" + encoded.length + " chars). Trim the session or channel list." };
    }
    return { cfg: cfg };
  }

  function saveUserCfg(cfg) {
    safeSet(UCFG_KEY, cfg);
    writeUcfgCookie(cfg);
  }

  function clearUserCfg() {
    safeDel(UCFG_KEY);
    writeUcfgCookie(null);
  }

  function writeUcfgCookie(cfg) {
    if (typeof location === "undefined" || location.protocol === "file:") return;
    try {
      var secure = location.protocol === "https:" ? "; Secure" : "";
      if (cfg) {
        document.cookie = UCFG_COOKIE + "=" + ucfgEncoded(cfg) + "; Path=/; Max-Age=31536000; SameSite=Lax" + secure;
      } else {
        document.cookie = UCFG_COOKIE + "=; Path=/; Max-Age=0; SameSite=Lax" + secure;
      }
    } catch (e) {
      /* Cookie writes can fail on some TV browsers; the header path still works. */
    }
  }

  /** Base64url payload for the x-nebula-config header, or null when unset. */
  function ucfgHeader() {
    var cfg = loadUserCfg();
    return cfg ? ucfgEncoded(cfg) : null;
  }

  /** <video> src builder. On file:// (bundled IPK) cookies cannot be set, so
   * the request-scoped keys ride along as ?cfg= (server: /api/stream only). */
  function streamSrc(token, extraQs) {
    var url = streamBase() + "/api/stream/" + encodeURIComponent(token);
    var qs = extraQs || "";
    if (typeof location !== "undefined" && location.protocol === "file:") {
      var cfg = ucfgHeader();
      if (cfg) qs += (qs ? "&" : "") + "cfg=" + encodeURIComponent(cfg);
    }
    return url + (qs ? (url.indexOf("?") >= 0 ? "&" : "?") + qs : "");
  }

  function esc(value) {
    return String(value === null || value === undefined ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function imageUrl(value) {
    var v = String(value || "");
    if (/^https?:\/\//i.test(v)) return esc(v);
    if (v.indexOf("/demo/") === 0 && API) return esc(API + v);
    return "";
  }
  function clock(value) {
    var n = Math.max(0, Math.floor(Number(value) || 0));
    var h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60;
    if (h) return h + ":" + (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
    return m + ":" + (s < 10 ? "0" : "") + s;
  }
  function formatRuntime(mins) {
    var m = Number(mins) || 0;
    if (!m) return "";
    var h = Math.floor(m / 60), r = m % 60;
    return h ? (h + "h " + (r ? r + "m" : "")) : (r + "m");
  }
  function formatWallTime(date) {
    var h = date.getHours();
    var m = date.getMinutes();
    var ampm = h >= 12 ? "PM" : "AM";
    var hh = h % 12;
    if (hh === 0) hh = 12;
    return hh + ":" + (m < 10 ? "0" : "") + m + " " + ampm;
  }
  function bytes(value) {
    var n = Number(value) || 0;
    if (n >= 1073741824) return (n / 1073741824).toFixed(1) + " GB";
    if (n >= 1048576) return (n / 1048576).toFixed(0) + " MB";
    if (n >= 1024) return (n / 1024).toFixed(0) + " KB";
    return n + " B";
  }

  /* ── Audio-track helpers (webOS WebKit + server metadata fallback) ── */
  var LANG_NAMES = {
    en: "English", eng: "English", hi: "Hindi", hin: "Hindi", te: "Telugu", tel: "Telugu",
    ta: "Tamil", tam: "Tamil", ml: "Malayalam", mal: "Malayalam", kn: "Kannada", kan: "Kannada",
    bn: "Bengali", ben: "Bengali", mr: "Marathi", mar: "Marathi", ur: "Urdu", urd: "Urdu",
    pa: "Punjabi", pan: "Punjabi", ar: "Arabic", ara: "Arabic", fr: "French", fra: "French",
    fre: "French", de: "German", deu: "German", ger: "German", es: "Spanish", spa: "Spanish",
    it: "Italian", ita: "Italian", ja: "Japanese", jpn: "Japanese", ko: "Korean", kor: "Korean",
    zh: "Chinese", zho: "Chinese", chi: "Chinese", ru: "Russian", rus: "Russian",
    pt: "Portuguese", por: "Portuguese", und: ""
  };
  function langName(code) {
    var value = String(code || "").trim().toLowerCase().replace(/_/g, "-");
    if (!value || value === "und") return "";
    if (LANG_NAMES[value]) return LANG_NAMES[value];
    var base = value.split("-")[0];
    if (LANG_NAMES[base]) return LANG_NAMES[base];
    try {
      if (window.Intl && typeof Intl.DisplayNames === "function") {
        return Intl.DisplayNames(["en"], { type: "language" }).of(value) || value;
      }
    } catch (e) {}
    return value;
  }
  var CODEC_NAMES = { mp4a: "AAC", "ac-3": "AC-3", "ec-3": "EAC-3", Opus: "Opus", alac: "ALAC", fLaC: "FLAC" };
  function formatCodec(raw) {
    var value = String(raw || "").trim();
    if (!value) return "";
    if (CODEC_NAMES[value]) return CODEC_NAMES[value];
    if (value.indexOf("A_") === 0) return value.slice(1).toUpperCase();
    return value.toUpperCase();
  }
  /** Label for a server-parsed track: language · name · codec. */
  function serverTrackLabel(t) {
    if (!t) return "Audio";
    var lang = langName(t.languageIetf || t.language);
    var name = String(t.name || "").trim();
    var codec = formatCodec(t.codec);
    var parts = [];
    if (lang) parts.push(lang);
    if (name && !parts.some(function (p) { return p.toLowerCase() === name.toLowerCase(); })) parts.push(name);
    if (codec) parts.push(codec);
    return parts.length ? parts.join(" \u00b7 ") : "Audio track " + (Number(t.index) + 1);
  }
  /** Label for a WebKit AudioTrack object. */
  function browserTrackLabel(tr, index) {
    var rawLabel = tr && tr.label ? String(tr.label).trim() : "";
    var lang = langName(tr && tr.language);
    if (rawLabel && lang && rawLabel.toLowerCase() !== lang.toLowerCase() &&
        rawLabel.toLowerCase().indexOf(lang.toLowerCase()) === -1) return lang + " \u00b7 " + rawLabel;
    return rawLabel || lang || "Audio track " + (index + 1);
  }
  function rating(movie) {
    if (!movie || movie.rating === null || movie.rating === undefined) return "";
    return '<span class="rating">★ ' + esc(Number(movie.rating).toFixed(1)) + '</span>';
  }

  /* ── Resume & Sync ── */
  function getResumeItem(id) {
    return safeGet("nebula-tv-resume-" + id, null);
  }
  function getResumeList() {
    var list = [];
    var ids = safeGet("nebula-tv-resume-index", []);
    var i, item;
    for (i = 0; i < ids.length; i += 1) {
      item = safeGet("nebula-tv-resume-" + ids[i], null);
      if (item && item.duration > 30 && item.position / item.duration < 0.97) list.push(item);
    }
    return list;
  }
  function saveResume() {
    if (!currentVideo || !currentVideo.duration || !isFinite(currentVideo.duration)) return;
    var m = state.movie;
    var existing = getResumeItem(state.movieId) || {};
    var entry = {
      movieId: state.movieId,
      title: state.title,
      poster: (m && m.poster) || existing.poster || null,
      backdrop: (m && m.backdrop) || existing.backdrop || null,
      position: state.seekOffset + (currentVideo.currentTime || 0),
      duration: state.totalDuration || currentVideo.duration,
      updatedAt: new Date().getTime()
    };
    safeSet("nebula-tv-resume-" + state.movieId, entry);
    var ids = safeGet("nebula-tv-resume-index", []);
    var nextIds = [state.movieId];
    for (var i = 0; i < ids.length && nextIds.length < 30; i += 1) {
      if (ids[i] !== state.movieId) nextIds.push(ids[i]);
    }
    safeSet("nebula-tv-resume-index", nextIds);
    state.lastSave = new Date().getTime();
    request("POST", "/api/resume", entry, function () {});
  }
  function clearResume(id) {
    safeDel("nebula-tv-resume-" + id);
    var ids = safeGet("nebula-tv-resume-index", []);
    var nextIds = [];
    for (var i = 0; i < ids.length; i += 1) {
      if (ids[i] !== id) nextIds.push(ids[i]);
    }
    safeSet("nebula-tv-resume-index", nextIds);
    request("DELETE", "/api/resume?movieId=" + encodeURIComponent(String(id)), null, function () {});
  }

  /* ── Watchlist / My List ── */
  function getWatchlist() {
    return safeGet("nebula-tv-watchlist", []);
  }
  function isInWatchlist(id) {
    var list = getWatchlist();
    for (var i = 0; i < list.length; i += 1) {
      if (Number(list[i].id) === Number(id)) return true;
    }
    return false;
  }
  function toggleWatchlist(movie) {
    if (!movie) return false;
    var list = getWatchlist();
    var next = [];
    var removed = false;
    for (var i = 0; i < list.length; i += 1) {
      if (Number(list[i].id) === Number(movie.id)) {
        removed = true;
      } else {
        next.push(list[i]);
      }
    }
    if (!removed) {
      next.unshift({
        id: movie.id,
        title: movie.title,
        year: movie.year || null,
        rating: movie.rating != null ? movie.rating : null,
        poster: movie.poster || null,
        backdrop: movie.backdrop || null
      });
      next = next.slice(0, 40);
    }
    safeSet("nebula-tv-watchlist", next);
    return !removed;
  }

  /* ── Search History ── */
  function getSearchHistory() {
    return safeGet("nebula-tv-search-history", []);
  }
  function addSearchHistory(query) {
    var q = String(query || "").trim();
    if (!q || q.length < 2) return;
    var list = getSearchHistory();
    var next = [q];
    var lower = q.toLowerCase();
    for (var i = 0; i < list.length && next.length < 15; i += 1) {
      if (String(list[i]).toLowerCase() !== lower) next.push(list[i]);
    }
    safeSet("nebula-tv-search-history", next);
  }
  function removeSearchHistoryItem(query) {
    var lower = String(query || "").toLowerCase();
    var list = getSearchHistory();
    var next = [];
    for (var i = 0; i < list.length; i += 1) {
      if (String(list[i]).toLowerCase() !== lower) next.push(list[i]);
    }
    safeSet("nebula-tv-search-history", next);
  }
  function clearSearchHistory() {
    safeDel("nebula-tv-search-history");
  }

  /* ── Sleek SVG Icons (Chromium 53 compatible) ── */
  function svgIcon(name) {
    if (name === "play") return '<svg class="tv-ico" viewBox="0 0 24 24"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>';
    if (name === "pause") return '<svg class="tv-ico" viewBox="0 0 24 24"><path fill="currentColor" d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>';
    if (name === "rwd") return '<svg class="tv-ico" viewBox="0 0 24 24"><path fill="currentColor" d="M11 18V6l-8.5 6 8.5 6zm.5-6l8.5 6V6l-8.5 6z"/></svg>';
    if (name === "fwd") return '<svg class="tv-ico" viewBox="0 0 24 24"><path fill="currentColor" d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z"/></svg>';
    if (name === "speed") return '<svg class="tv-ico" viewBox="0 0 24 24"><path fill="currentColor" d="M12 4a9 9 0 0 0-9 9c0 2.1.7 4 1.9 5.5l1.5-1.4A7 7 0 1 1 19 13h2a9 9 0 0 0-9-9zm1.4 8.6l3.8-3.8-1.4-1.4-3.8 3.8a2 2 0 1 0 1.4 1.4z"/></svg>';
    if (name === "audio") return '<svg class="tv-ico" viewBox="0 0 24 24"><path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>';
    if (name === "sub") return '<svg class="tv-ico" viewBox="0 0 24 24"><path fill="currentColor" d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zM4 12h4v2H4v-2zm10 6H4v-2h10v2zm6 0h-4v-2h4v2zm0-4H10v-2h10v2z"/></svg>';
    if (name === "sources") return '<svg class="tv-ico" viewBox="0 0 24 24"><path fill="currentColor" d="M4 6h16v2H4zm0 5h16v2H4zm0 5h16v2H4z"/></svg>';
    if (name === "exit") return '<svg class="tv-ico" viewBox="0 0 24 24"><path fill="currentColor" d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';
    if (name === "search") return '<svg class="tv-ico" viewBox="0 0 24 24"><path fill="currentColor" d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>';
    return "";
  }

  function button(action, label, cls, extra) {
    return '<button type="button" class="tv-btn ' + (cls || "") + '" data-action="' + esc(action) + '" ' + (extra || "") + '>' + label + '</button>';
  }
  function movieCard(movie) {
    var src = imageUrl(movie.backdrop || movie.poster);
    var pct = movie.progressPct ? Math.max(2, Math.min(100, Math.round(movie.progressPct))) : 0;
    return '<button type="button" class="movie-card" data-action="open-movie" data-id="' + esc(movie.id) + '">' +
      '<div class="movie-art">' + (src ? '<img src="' + src + '" alt="" loading="lazy">' : '<div class="movie-art-fallback">' + esc((movie.title || "?").charAt(0)) + '</div>') +
      (pct ? '<div class="card-progress"><div class="card-progress-fill" style="width:' + pct + '%"></div></div>' : '') +
      '</div>' +
      '<div class="movie-info"><div class="movie-title">' + esc(movie.title) + '</div>' +
      '<div class="movie-meta">' + esc(movie.year || "Movie") + (movie.rating != null ? "  ·  ★ " + esc(Number(movie.rating).toFixed(1)) : "") + '</div></div></button>';
  }
  function shelf(title, items) {
    if (!items || !items.length) return "";
    var html = '<section class="shelf"><h2 class="shelf-title">' + esc(title) + '</h2><div class="shelf-track">';
    for (var i = 0; i < items.length; i += 1) html += movieCard(items[i]);
    return html + '</div></section>';
  }
  function header(active) {
    return '<header class="topbar"><div class="logo">NEBULA<em>•</em></div><nav class="nav">' +
      '<button type="button" data-action="home" class="' + (active === "home" ? "active" : "") + '">Home</button>' +
      '<button type="button" data-action="search-view" class="' + (active === "search" ? "active" : "") + '">Search</button>' +
      '<button type="button" data-action="watchlist-view" class="' + (active === "watchlist" ? "active" : "") + '">My List</button>' +
      '<button type="button" data-action="settings-view" class="' + (active === "settings" ? "active" : "") + '">Settings</button>' +
      '</nav><div class="top-status" id="tv-top-clock">' + esc(formatWallTime(new Date())) + '</div></header>';
  }

  /* ── Home View ── */
  function renderHome() {
    var data = state.catalog || {};
    var hero = data.hero && data.hero.length ? data.hero[0] : (data.rows && data.rows[0] && data.rows[0].items[0]);
    var html = header("home");
    if (hero) {
      var bg = imageUrl(hero.backdrop || hero.poster);
      html += '<section class="hero" style="' + (bg ? "background-image:url('" + bg + "');" : "") + '">' +
        '<div class="hero-content"><div class="eyebrow">FEATURED FOR YOU</div><h1>' + esc(hero.title) + '</h1>' +
        '<div class="meta">' + rating(hero) + esc(hero.year || "Movie") + ' &nbsp; • &nbsp; NEBULA PICKS</div>' +
        '<p class="overview">' + esc(hero.overview || "Discover your next favourite movie.") + '</p>' +
        '<div class="hero-actions">' + button("open-movie", svgIcon("play") + '<span>Explore Movie</span>', "primary", 'data-id="' + esc(hero.id) + '"') +
        button("search-view", svgIcon("search") + '<span>Search</span>') + '</div></div></section>';
    } else {
      html += '<div class="empty-state">Your movie library is ready when sources are configured.</div>';
    }
    html += '<div class="content-area">';
    var resume = getResumeList(), i;
    if (resume.length) {
      var resumes = [];
      for (i = 0; i < resume.length; i += 1) {
        var pct = resume[i].duration ? (resume[i].position / resume[i].duration) * 100 : 0;
        resumes.push({
          id: resume[i].movieId,
          title: resume[i].title,
          year: "Resume · " + clock(resume[i].position),
          rating: null,
          backdrop: resume[i].backdrop || null,
          poster: resume[i].poster || null,
          progressPct: pct
        });
      }
      html += shelf("Continue Watching", resumes);
    }
    var watchlist = getWatchlist();
    if (watchlist.length) {
      html += shelf("My List", watchlist);
    }
    if (data.rows) for (i = 0; i < data.rows.length; i += 1) html += shelf(data.rows[i].title, data.rows[i].items);
    if (data.genres && data.genres.length) {
      html += '<section class="shelf"><h2 class="shelf-title">Browse by Genre</h2><div class="shelf-track">';
      for (i = 0; i < data.genres.length; i += 1) {
        html += '<button type="button" class="tv-btn genre-chip" data-action="genre" data-id="' + esc(data.genres[i].id) + '" data-name="' + esc(data.genres[i].name) + '">' + esc(data.genres[i].name) + '</button>';
      }
      html += '</div></section>';
    }
    html += '</div>';
    root.innerHTML = html;
    focusFirst(".hero-actions .tv-btn, .movie-card");
  }

  /* ── Settings View ── */
  function keysStatusHtml() {
    var cfg = loadUserCfg();
    var pills = [];
    pills.push('<span class="key-pill' + (cfg && cfg.tmdbApiKey ? " on" : "") + '">TMDB key ' + (cfg && cfg.tmdbApiKey ? "saved" : "not set") + '</span>');
    pills.push('<span class="key-pill' + (tgCfgComplete(cfg) ? " on" : "") + '">Telegram ' + (tgCfgComplete(cfg) ? "complete" : "incomplete") + '</span>');
    pills.push('<span class="key-pill' + (cfg && cfg.telegramChannels && cfg.telegramChannels.length ? " on" : "") + '">' + (cfg && cfg.telegramChannels ? cfg.telegramChannels.length : 0) + ' channel(s)</span>');
    pills.push('<span class="key-pill' + (cfg && cfg.telegramSearchBot ? " on" : "") + '">Search bot ' + (cfg && cfg.telegramSearchBot ? "set" : "not set") + '</span>');
    return '<div class="key-pills" id="tv-key-pills">' + pills.join("") + '</div>';
  }

  /** Server-side status (mode + which keys the backend sees) for the keys card. */
  function refreshKeysServerStatus() {
    request("GET", "/api/health", null, function (status, data) {
      var el = document.getElementById("tv-key-server-status");
      if (!el || status !== 200 || !data) return;
      var bits = [];
      bits.push("Catalog: " + (data.mode === "tmdb" ? "live TMDB" : "Demo"));
      if (data.tmdb) bits.push("a TMDB key is active");
      if (data.telegram) bits.push("Telegram is active");
      if (data.userKeys) {
        if (data.userKeys.tmdb) bits.push("your TMDB key is in use");
        if (data.userKeys.telegram) bits.push("your Telegram keys are in use");
      }
      el.textContent = bits.join(" · ");
    });
  }

  /** Test saved keys end to end: server reachability + upstream connections. */
  function testKeysAndConnections() {
    var box = document.getElementById("tv-keys-probe");
    if (box) box.innerHTML = '<div class="notice">Testing your keys and connections…</div>';
    request("GET", "/api/health?probe=1", null, function (status, data) {
      if (!box) return;
      if (status !== 200) {
        box.innerHTML = '<div class="notice error">' + esc((data && data.error) || "Could not reach the backend server.") + '</div>';
        return;
      }
      var probes = data.probes || {};
      var rows = [
        ["TMDB API", probes.tmdb],
        ["Telegram MTProto", probes.telegram],
        ["Database", probes.database]
      ];
      var html = '<div class="probe-list">';
      for (var i = 0; i < rows.length; i += 1) {
        var p = rows[i][1];
        if (!p) continue;
        var cls = p.ok ? "ok" : "bad";
        var msg = p.detail || (p.ok ? "OK" : "Failed");
        if (!p.configured && !p.ok) msg = "Not configured \u2014 " + msg;
        html += '<div class="probe-row"><span class="probe-dot ' + cls + '"></span><span class="probe-name">' + esc(rows[i][0]) + '</span><span class="probe-msg">' + esc(msg) + '</span></div>';
      }
      html += '</div>';
      if (!data.probes) {
        html = '<div class="notice">Connected, but this backend does not expose connection diagnostics. Your saved keys are used on the next catalog load.</div>';
      }
      box.innerHTML = html;
    });
  }

  /** Read the key inputs, validate, and persist (or clear when all empty). */
  function saveKeysFromForm() {
    function val(id) { var el = document.getElementById(id); return el ? el.value : ""; }
    var result = ucfgFromDraft({
      tmdbApiKey: val("tv-key-tmdb"),
      telegramApiId: val("tv-key-tgid"),
      telegramApiHash: val("tv-key-tghash"),
      telegramSession: val("tv-key-tgsession"),
      telegramChannels: val("tv-key-tgchannels"),
      telegramSearchBot: val("tv-key-tgbot")
    });
    var box = document.getElementById("tv-keys-probe");
    if (result.error) {
      if (box) box.innerHTML = '<div class="notice error">' + esc(result.error) + '</div>';
      return;
    }
    if (result.cfg) {
      saveUserCfg(result.cfg);
      renderSettings("Your keys are saved on this TV. The catalog and Telegram streaming now use them \u2014 press Test Keys & Connection to verify.");
    } else {
      clearUserCfg();
      renderSettings("All key fields were empty \u2014 saved keys cleared.");
    }
  }

  function renderSettings(noticeMsg) {
    var modeLabel = window.location.protocol === "file:" ? "Bundled webOS IPK (Offline UI)" : "Hosted Web (/tv/)";
    var cfg = loadUserCfg();
    var html = header("settings") + '<div class="section-heading">TV Settings</div>' +
      '<div class="settings-wrap">' +
      (noticeMsg ? '<div class="notice">' + esc(noticeMsg) + '</div>' : '') +
      '<div class="settings-card">' +
      '<h3>Backend Server URL</h3>' +
      '<p class="modal-caption">Point Nebula TV to your Vercel deployment (https://…), a Cloudflare Workers gateway, or a local WiFi server (http://192.168.x.x:3000).</p>' +
      '<form id="tv-server-form" class="search-bar" style="margin:12px 0 14px">' +
      '<input id="tv-server-input" type="text" placeholder="https://nebula-acme-606f.vercel.app" value="' + esc(API) + '" autocomplete="off">' +
      '<button class="tv-btn primary" type="submit">Save &amp; Connect</button>' +
      '</form>' +
      '<div class="chip-row">' +
      button("reset-server-url", "Reset to Default") +
      '<span class="detail-pill" style="margin-left:10px">' + esc(modeLabel) + '</span>' +
      '</div></div>' +
      '<div class="settings-card">' +
      '<h3>Your API Keys (Optional)</h3>' +
      '<p class="modal-caption">Bring your own credentials to unlock the real TMDB catalog and stream from your own Telegram channels — the same key entry the website offers. They are saved on this TV only and sent to your Nebula server with every request; the server never stores them. Get a free TMDB key at themoviedb.org \u2192 Settings \u2192 API; Telegram API ID / hash come from my.telegram.org, and the session string is generated with <strong>npm run session</strong> on a PC. Skip this card entirely if your server or a Cloudflare Workers gateway already holds the keys.</p>' +
      keysStatusHtml() +
      '<div class="key-server-status" id="tv-key-server-status">Checking server status…</div>' +
      '<div class="keys-grid">' +
      '<label>TMDB API key<input id="tv-key-tmdb" type="text" placeholder="themoviedb.org \u2192 Settings \u2192 API (free)" value="' + esc(cfg && cfg.tmdbApiKey || "") + '" autocomplete="off" spellcheck="false"></label>' +
      '<label>Telegram API ID<input id="tv-key-tgid" type="text" inputmode="numeric" placeholder="my.telegram.org (digits)" value="' + esc(cfg && cfg.telegramApiId ? String(cfg.telegramApiId) : "") + '" autocomplete="off" spellcheck="false"></label>' +
      '<label>Telegram API hash<input id="tv-key-tghash" type="text" placeholder="32-character hash" value="' + esc(cfg && cfg.telegramApiHash || "") + '" autocomplete="off" spellcheck="false"></label>' +
      '<label>Telegram channels<input id="tv-key-tgchannels" type="text" placeholder="@channel1, @channel2" value="' + esc(cfg && cfg.telegramChannels ? cfg.telegramChannels.map(function (c) { return "@" + c; }).join(", ") : "") + '" autocomplete="off" spellcheck="false"></label>' +
      '<label>Telegram session string<input id="tv-key-tgsession" type="password" placeholder="1&lt;AccountId&gt;:… via npm run session" value="' + esc(cfg && cfg.telegramSession || "") + '" autocomplete="off" spellcheck="false"></label>' +
      '<label>Telegram search bot<input id="tv-key-tgbot" type="text" placeholder="@movie_search_bot (optional)" value="' + esc(cfg && cfg.telegramSearchBot ? "@" + cfg.telegramSearchBot : "") + '" autocomplete="off" spellcheck="false"></label>' +
      '</div>' +
      '<div class="chip-row" style="margin-top:14px">' +
      button("save-api-keys", "Save Keys", "primary") +
      button("clear-api-keys", "Clear Saved Keys") +
      button("test-api-keys", "Test Keys &amp; Connection") +
      '</div>' +
      '<div id="tv-keys-probe"></div>' +
      '</div>' +
      '<div class="settings-card">' +
      '<h3>LAN Cache (Pendrive)</h3>' +
      '<p class="modal-caption">Optional. Address of a Nebula LAN cache running on your home network — a Raspberry Pi, PC or laptop with a pendrive (or the USB share of your Jio ONT router mounted on it). Films you watch get cached on the drive, so replays, seeks and rewinds load instantly over WiFi/LAN and keep playing if the internet drops. Leave empty to stream directly.</p>' +
      '<form id="tv-cache-form" class="search-bar" style="margin:12px 0 14px">' +
      '<input id="tv-cache-input" type="text" placeholder="http://192.168.1.9:8080" value="' + esc(CACHE) + '" autocomplete="off">' +
      '<button class="tv-btn primary" type="submit">Save Cache</button>' +
      '</form>' +
      '<div class="chip-row">' +
      button("clear-cache-url", "Disable LAN Cache") +
      '<span class="detail-pill" style="margin-left:10px">' + esc(cacheStatus()) + '</span>' +
      '</div></div>' +
      '<div class="settings-card">' +
      '<h3>Local TV Data</h3>' +
      '<p class="modal-caption">Manage search history, My List, and Continue Watching stored on this TV.</p>' +
      '<div class="chip-row">' +
      button("clear-history-settings", "Clear Search History") +
      button("clear-watchlist", "Clear My List") +
      button("clear-resume-all", "Clear Continue Watching") +
      '</div></div></div>';
    root.innerHTML = html;
    focusFirst("#tv-server-input, .settings-card .tv-btn");
    refreshKeysServerStatus();
    if (API && (cfg && (cfg.tmdbApiKey || tgCfgComplete(cfg)))) testKeysAndConnections();
  }

  /* ── Watchlist View ── */
  function renderWatchlist() {
    var list = getWatchlist();
    var html = header("watchlist") + '<div class="section-heading">My List</div>';
    if (!list.length) {
      html += '<div class="empty-state">Your list is empty. Open any movie and select <strong>+ My List</strong> to save it here.</div>';
    } else {
      html += '<div class="grid">';
      for (var i = 0; i < list.length; i += 1) html += movieCard(list[i]);
      html += '</div>';
    }
    root.innerHTML = html;
    focusFirst(".grid .movie-card, .nav button");
  }

  /* ── Search, History & Auto-fill ── */
  function renderSearchHelpers() {
    var box = document.getElementById("tv-search-helpers");
    if (!box) return;
    var q = (state.searchQuery || "").trim().toLowerCase();
    var history = getSearchHistory();
    var html = "";

    /* 1. Auto-fill matching history + live title suggestions when typing */
    if (q.length >= 1) {
      var histMatches = [];
      for (var i = 0; i < history.length; i += 1) {
        if (history[i].toLowerCase().indexOf(q) !== -1 && history[i].toLowerCase() !== q) {
          histMatches.push(history[i]);
        }
      }
      if (histMatches.length || (state.suggestions && state.suggestions.length)) {
        html += '<div class="autofill-panel">';
        if (histMatches.length) {
          html += '<div class="autofill-group"><div class="autofill-label">Auto-fill from History</div><div class="chip-row">';
          for (var h = 0; h < histMatches.length && h < 5; h += 1) {
            html += '<button type="button" class="history-chip autofill-chip" data-action="use-history" data-query="' + esc(histMatches[h]) + '">↺ &nbsp;' + esc(histMatches[h]) + '</button>';
          }
          html += '</div></div>';
        }
        if (state.suggestions && state.suggestions.length) {
          html += '<div class="autofill-group"><div class="autofill-label">Quick Title Matches</div><div class="suggestion-list">';
          for (var s = 0; s < state.suggestions.length && s < 5; s += 1) {
            var item = state.suggestions[s];
            html += '<div class="suggestion-row">' +
              '<button type="button" class="suggestion-main" data-action="open-movie" data-id="' + esc(item.id) + '">' +
              '<span class="suggestion-title">' + esc(item.title) + '</span>' +
              '<span class="suggestion-meta">' + esc(item.year || "Movie") + (item.rating != null ? " · ★ " + esc(Number(item.rating).toFixed(1)) : "") + '</span>' +
              '</button>' +
              '<button type="button" class="suggestion-fill" data-action="fill-query" data-query="' + esc(item.title) + '">Fill ↗</button>' +
              '</div>';
          }
          html += '</div></div>';
        }
        html += '</div>';
      }
    } else if (history.length) {
      /* 2. Full Recent Search History when input is empty */
      html += '<div class="history-section"><div class="history-header">' +
        '<span class="autofill-label">Recent Searches</span>' +
        '<button type="button" class="tv-btn subtle-btn" data-action="clear-history">Clear History</button>' +
        '</div><div class="chip-row">';
      for (var j = 0; j < history.length; j += 1) {
        html += '<div class="history-pill">' +
          '<button type="button" class="history-chip" data-action="use-history" data-query="' + esc(history[j]) + '">🕒 &nbsp;' + esc(history[j]) + '</button>' +
          '<button type="button" class="history-del" data-action="del-history" data-query="' + esc(history[j]) + '" aria-label="Remove">×</button>' +
          '</div>';
      }
      html += '</div></div>';
    }

    /* 3. Quick genres when no results are shown yet */
    if (!state.searchResults && state.catalog && state.catalog.genres && state.catalog.genres.length) {
      html += '<div class="history-section"><div class="autofill-label">Browse by Genre</div><div class="chip-row">';
      for (var g = 0; g < state.catalog.genres.length; g += 1) {
        var gr = state.catalog.genres[g];
        html += '<button type="button" class="tv-btn genre-chip" data-action="genre" data-id="' + esc(gr.id) + '" data-name="' + esc(gr.name) + '">' + esc(gr.name) + '</button>';
      }
      html += '</div></div>';
    }

    box.innerHTML = html;
  }

  function fetchSuggestions(q) {
    var seq = ++suggestSeq;
    request("GET", "/api/search?q=" + encodeURIComponent(q), null, function (status, data) {
      if (seq !== suggestSeq || state.view !== "search") return;
      if (status === 200 && data && data.items) {
        state.suggestions = data.items.slice(0, 5);
        renderSearchHelpers();
      }
    });
  }

  function renderSearch(keepFocusOnInput) {
    var heading = state.genreId ? ("Genre: " + (state.genreName || "Movies")) : "Find something to watch";
    root.innerHTML = header("search") +
      '<div class="section-heading">' + esc(heading) + '</div>' +
      '<form id="tv-search-form" class="search-bar">' +
      '<input id="tv-search-input" type="text" placeholder="Type a movie title…" value="' + esc(state.searchQuery) + '" autocomplete="off">' +
      (state.searchQuery ? '<button class="tv-btn" type="button" data-action="clear-search">Clear</button>' : '') +
      '<button class="tv-btn primary" type="submit">Search</button></form>' +
      '<div id="tv-search-helpers"></div>' +
      '<div id="tv-search-results"></div>';
    renderSearchHelpers();
    renderSearchResultsBox();
    var input = document.getElementById("tv-search-input");
    if (input) {
      input.addEventListener("input", function () {
        state.searchQuery = input.value;
        state.genreId = 0;
        if (suggestTimer) clearTimeout(suggestTimer);
        var trimmed = input.value.trim();
        if (trimmed.length < 2) {
          state.suggestions = [];
          renderSearchHelpers();
          return;
        }
        renderSearchHelpers();
        suggestTimer = setTimeout(function () {
          fetchSuggestions(trimmed);
        }, 280);
      });
      if (keepFocusOnInput !== false) {
        setTimeout(function () {
          var el = document.getElementById("tv-search-input");
          if (el) el.focus();
        }, 30);
      }
    }
  }

  function renderSearchResultsBox() {
    var box = document.getElementById("tv-search-results");
    if (!box) return;
    if (state.searchError) {
      box.innerHTML = '<div class="notice error">' + esc(state.searchError) + '</div>';
      return;
    }
    if (state.searchResults === null) {
      if (!state.genreId && !state.searchQuery) {
        box.innerHTML = '<div class="empty-state">Type a title above or pick a recent search.</div>';
      } else {
        box.innerHTML = '<div class="empty-state">Searching…</div>';
      }
      return;
    }
    var items = state.searchResults;
    if (!items.length) {
      box.innerHTML = '<div class="empty-state">No matching titles found. Try another search.</div>';
      return;
    }
    var html = '<div class="grid">';
    for (var i = 0; i < items.length; i += 1) html += movieCard(items[i]);
    html += '</div>';
    box.innerHTML = html;
  }

  function openGenre(id, name) {
    state.view = "search";
    state.genreId = id;
    state.genreName = name || "";
    state.searchQuery = "";
    state.suggestions = [];
    state.searchResults = null;
    state.searchError = "";
    renderSearch(false);
    var seq = ++searchSeq;
    request("GET", "/api/catalog/genre/" + encodeURIComponent(String(id)) + "?page=1", null, function (status, data) {
      if (seq !== searchSeq || state.view !== "search" || state.genreId !== id) return;
      if (status !== 200) {
        state.searchResults = [];
        state.searchError = data.error || "No titles found in this genre.";
      } else {
        state.searchResults = data.items || [];
      }
      renderSearchHelpers();
      renderSearchResultsBox();
      focusFirst("#tv-search-results .movie-card");
    });
  }

  function doSearch(query, keepInputFocus) {
    var q = String(query || "").trim();
    if (!q) return;
    state.searchQuery = q;
    state.genreId = 0;
    state.genreName = "";
    state.suggestions = [];
    state.searchResults = null;
    state.searchError = "";
    addSearchHistory(q);
    var input = document.getElementById("tv-search-input");
    if (input && input.value !== q) input.value = q;
    renderSearchHelpers();
    renderSearchResultsBox();
    var seq = ++searchSeq;
    request("GET", "/api/search?q=" + encodeURIComponent(q), null, function (status, data) {
      if (seq !== searchSeq || state.view !== "search") return;
      if (status !== 200) {
        state.searchResults = [];
        state.searchError = data.error || "Search failed.";
        renderSearchResultsBox();
        return;
      }
      state.searchResults = data.items || [];
      renderSearchHelpers();
      renderSearchResultsBox();
      if (!keepInputFocus) focusFirst("#tv-search-results .movie-card");
    });
  }

  /* ── Movie Detail View ── */
  function renderDetail() {
    var m = state.movie;
    if (!m) { root.innerHTML = header("") + '<div class="empty-state">Loading movie details…</div>'; return; }
    var bg = imageUrl(m.backdrop || m.poster), poster = imageUrl(m.poster || m.backdrop);
    var res = getResumeItem(m.id);
    var hasResume = res && res.position > 20 && (!res.duration || res.position / res.duration < 0.97);
    var inList = isInWatchlist(m.id);
    var genresHtml = "";
    if (m.genres && m.genres.length) {
      genresHtml = '<div class="detail-genres">';
      for (var g = 0; g < m.genres.length; g += 1) {
        genresHtml += '<span class="detail-pill">' + esc(m.genres[g].name || m.genres[g]) + '</span>';
      }
      genresHtml += '</div>';
    }
    var playLabel = hasResume ? (svgIcon("play") + '<span>Resume · ' + esc(clock(res.position)) + '</span>') : (svgIcon("play") + '<span>Play Movie</span>');

    root.innerHTML = header("") + '<section class="detail">' +
      '<div class="detail-backdrop" style="' + (bg ? "background-image:url('" + bg + "');" : "") + '"></div><div class="detail-shade"></div>' +
      '<div class="detail-inner">' + (poster ? '<img class="detail-poster" src="' + poster + '" alt="">' : '<div class="detail-poster"></div>') +
      '<div class="detail-copy"><div class="eyebrow">MOVIE DETAILS</div><h1>' + esc(m.title) + '</h1>' +
      '<div class="meta">' + rating(m) + esc(m.year || "") + (m.runtime ? ' &nbsp; · &nbsp; ' + esc(formatRuntime(m.runtime)) : "") + '</div>' +
      genresHtml +
      '<p class="overview">' + esc(m.overview || "") + '</p><div class="detail-actions">' +
      button("find-sources", playLabel, "primary") +
      (hasResume ? button("find-sources-fresh", "Start from beginning") : button("find-sources", "Choose quality")) +
      button("toggle-watchlist", inList ? "✓ &nbsp; In My List" : "+ &nbsp; My List", inList ? "light" : "") +
      (hasResume ? button("clear-resume-item", "Remove from Continue") : "") +
      button("home", "Back") + '</div>' +
      '<div class="detail-note">' + esc(state.sourcesNote || "Select Play to find available files from your Telegram sources.") + '</div></div></div></section>' +
      (m.similar && m.similar.length ? shelf("More Like This", m.similar) : "");
    focusFirst(".detail-actions .tv-btn");
  }

  function openMovie(id) {
    state.view = "detail";
    state.movieId = Number(id);
    state.movie = null;
    state.sourcesNote = "";
    renderDetail();
    request("GET", "/api/movie/" + encodeURIComponent(String(id)), null, function (status, data) {
      if (state.view !== "detail" || state.movieId !== Number(id)) return;
      if (status !== 200) {
        root.innerHTML = header("") + '<div class="notice error">' + esc(data.error || "Could not load this title.") + '</div><div style="padding:0 4.5%">' + button("home", "Back home", "primary") + '</div>';
        focusFirst();
        return;
      }
      state.movie = data;
      renderDetail();
    });
  }

  /* ── Sources Modal ── */
  function openSources(fromStart) {
    if (!state.movie) return;
    if (fromStart) {
      state.pickerPosition = 0;
    } else {
      state.pickerPosition = state.view === "player" && currentVideo ? currentVideo.currentTime : 0;
      if (state.view !== "player") {
        var resumeItem = getResumeItem(state.movie.id);
        if (resumeItem && resumeItem.position > 20) state.pickerPosition = resumeItem.position;
      }
    }
    state.modal = "sources"; state.sources = null; state.sourcesNote = "";
    renderModal();
    request("GET", "/api/sources?movieId=" + encodeURIComponent(String(state.movie.id)) +
      "&title=" + encodeURIComponent(state.movie.title) +
      (state.movie.year ? "&year=" + encodeURIComponent(String(state.movie.year)) : ""), null,
      function (status, data) {
        if (state.modal !== "sources") return;
        state.sources = status === 200 && data.sources ? data.sources : [];
        state.sourcesNote = data.note || data.error || "";
        renderModal();
      });
  }

  function renderModal() {
    if (state.modal !== "sources") return;
    var list = state.sources, html = '<div class="modal"><div class="modal-panel"><h2>Choose your source</h2>' +
      '<p class="modal-caption">Choose a file to start playback. MP4 + H.264 + AAC is the safest format for older LG TVs.</p>';
    if (state.loading) {
      html += '<div class="notice">Connecting to Telegram and requesting the selected file…</div>';
    } else {
      if (state.sourcesNote) html += '<div class="notice error">' + esc(state.sourcesNote) + '</div>';
      if (list === null) html += '<div class="empty-state">Searching Telegram sources…</div>';
      else if (!list.length && !state.sourcesNote) html += '<div class="notice">No playable files found.</div>';
    }
    if (!state.loading && list && list.length) {
      var i, s;
      for (i = 0; i < list.length; i += 1) {
        s = list[i];
        var fname = String(s.fileName || s.label || "");
        var isMkv = /\.mkv$/i.test(fname);
        var isMp4 = /\.(mp4|m4v)$/i.test(fname);
        var compat = isMp4 ? " · TV Ready" : (isMkv ? " · MKV (seek limited)" : "");
        html += '<button type="button" class="source-item" data-action="select-source" data-index="' + i + '">' +
          '<div class="source-name">' + esc(s.quality || "Video") + (s.codec ? " · " + esc(s.codec) : "") + esc(compat) + '</div>' +
          '<div class="source-meta">' + esc(fname || "Telegram file") + ' &nbsp; · &nbsp; ' + esc(bytes(s.sizeBytes)) +
          (s.channel ? ' &nbsp; · &nbsp; @' + esc(s.channel) : "") + '</div></button>';
      }
    }
    if (state.retrySource && !state.loading) {
      html += '<div style="margin-top:12px">' + button("retry-source", "↻ &nbsp; Retry Telegram request", "primary") + '</div>';
    } else if (list && !list.length && !state.loading) {
      html += '<div style="margin-top:12px">' + button("retry-source-search", "↻ &nbsp; Retry source search", "primary") + '</div>';
    }
    html += '<div style="margin-top:16px">' + button("close-modal", "Close") + '</div></div></div>';
    var old = document.getElementById("tv-modal");
    if (old) old.parentNode.removeChild(old);
    var el = document.createElement("div"); el.id = "tv-modal"; el.innerHTML = html; root.appendChild(el);
    focusFirst("#tv-modal .source-item, #tv-modal .tv-btn");
  }

  function chooseSource(source, position) {
    if (!source) return;
    if (source.kind === "bot-result") {
      state.loading = true;
      state.retrySource = source;
      state.retryPosition = Number(position) || 0;
      renderModal();
      request("POST", "/api/telegram/select", { token: source.token }, function (status, data) {
        state.loading = false;
        if (status !== 200 || !data.source) {
          state.sourcesNote = data.error || "Telegram did not return a playable file. (HTTP " + status + ")";
          renderModal();
          return;
        }
        state.retrySource = null;
        beginPlayback(data.source, position);
      });
      return;
    }
    beginPlayback(source, position);
  }

  /* ── Video Lifecycle & Pro Player ── */
  function stopAndUnloadVideo() {
    if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
    if (stallWatchTimer) { clearInterval(stallWatchTimer); stallWatchTimer = null; }
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    if (osdTimer) { clearTimeout(osdTimer); osdTimer = null; }
    if (mkvSeekTimer) { clearTimeout(mkvSeekTimer); mkvSeekTimer = null; }
    mkvSeekSeq += 1;
    if (tvAudioChain && tvAudioChain.ctx) {
      try { tvAudioChain.ctx.close(); } catch (e) {}
      tvAudioChain = null;
    }
    if (currentVideo) {
      try {
        currentVideo.pause();
        currentVideo.removeAttribute("src");
        currentVideo.load();
      } catch (e) {}
      currentVideo = null;
    }
  }
  function applyTvGain(nextGain) {
    state.gain = nextGain;
    var btn = document.getElementById("tv-boost-button");
    if (btn) btn.innerHTML = svgIcon("audio") + '<span>' + Math.round(nextGain * 100) + '%</span>';
    if (!currentVideo) return;
    currentVideo.muted = false;
    currentVideo.volume = 1;
    try {
      if (nextGain > 1 || (tvAudioChain && tvAudioChain.el === currentVideo)) {
        if (!tvAudioChain || tvAudioChain.el !== currentVideo) {
          var AudioCtx = window.AudioContext || window.webkitAudioContext;
          if (!AudioCtx) return;
          var ctx = new AudioCtx();
          var src = ctx.createMediaElementSource(currentVideo);
          var comp = ctx.createDynamicsCompressor();
          comp.threshold.value = -16;
          comp.ratio.value = 4;
          var gainNode = ctx.createGain();
          src.connect(comp);
          comp.connect(gainNode);
          gainNode.connect(ctx.destination);
          tvAudioChain = { ctx: ctx, gain: gainNode, el: currentVideo };
        }
        if (tvAudioChain.ctx.state === "suspended") tvAudioChain.ctx.resume();
        tvAudioChain.gain.gain.value = nextGain;
      }
    } catch (e) {}
  }

  function beginPlayback(source, position) {
    stopAndUnloadVideo();
    state.modal = "";
    state.token = source.token;
    state.sourceMeta = source;
    state.view = "player";
    state.current = 0;
    state.duration = 0;
    state.totalDuration = 0;
    state.seekOffset = 0;
    state.mkvHeaderEnd = 0;
    state.bufferedEnd = 0;
    state.resumeAt = Number(position) || 0;
    state.autoRetries = 0;
    state.lastProgressAt = new Date().getTime();
    state.error = "";
    state.ended = false;
    state.speed = 1;
    state.title = state.movie ? state.movie.title : (source.fileName || "Video");
    state.buffering = true;
    state.controlsVisible = true;
    state.serverAudioTracks = null;
    // Probe the LAN cache (if configured) before building the video src so
    // playback picks the cache when it is up, or falls back to the server.
    pingCache(function () { renderPlayer(); });
    // Server-parsed audio metadata: makes the Audio control visible even on
    // browsers without the WebKit audioTracks API (and pre-populates labels).
    probeServerTracks();
  }

  function probeServerTracks() {
    if (!state.token) return;
    request("GET", "/api/tracks?token=" + encodeURIComponent(state.token), null, function (status, data) {
      if (state.view !== "player") return;
      if (status !== 200 || !data || !Array.isArray(data.audioTracks) || !data.audioTracks.length) return;
      state.serverAudioTracks = data.audioTracks;
      refreshTracks();
    });
  }

  function renderPlayer() {
    var badge = "";
    if (state.sourceMeta) {
      var parts = [];
      if (state.sourceMeta.quality) parts.push(state.sourceMeta.quality);
      if (state.sourceMeta.codec) parts.push(state.sourceMeta.codec);
      if (parts.length) badge = '<span class="player-badge">' + esc(parts.join(" · ")) + '</span>';
    }
    root.innerHTML = '<section class="player-screen">' +
      '<video id="tv-video" class="player-video" src="' + esc(streamSrc(state.token, "")) + '" preload="metadata" playsinline></video>' +
      '<div class="player-top" id="tv-player-top">' +
      '<div class="player-top-left"><div class="player-title">' + esc(state.title) + badge + '</div><div class="player-subtitle" id="tv-player-status">Preparing video…</div></div>' +
      '<div class="player-top-right"><div class="player-clock" id="tv-player-clock">' + esc(formatWallTime(new Date())) + '</div><div class="player-ends" id="tv-player-ends"></div></div>' +
      '</div>' +
      '<div class="buffering" id="tv-buffer"></div>' +
      '<div class="player-osd" id="tv-osd"></div>' +
      '<div class="player-prompt" id="tv-player-prompt">' + button("resume-play", svgIcon("play") + '<span>Start playback</span>', "primary") + '</div>' +
      '<div class="player-bottom" id="tv-player-controls">' +
      '<div class="seek-line"><div class="seek-buffer" id="tv-seek-buffer"></div><div class="seek-fill" id="tv-seek-fill"><span class="seek-thumb"></span></div><button type="button" class="seek-hit" data-action="seek-bar" aria-label="Seek"></button></div>' +
      '<div class="player-times-row"><span class="player-times" id="tv-player-times">0:00  /  --:--</span><span class="player-remaining" id="tv-player-remaining"></span></div>' +
      '<div class="player-controls-row">' +
      button("seek-back-30", svgIcon("rwd") + '<span>30s</span>', "seek-control") +
      button("seek-back", svgIcon("rwd") + '<span>10s</span>', "seek-control") +
      button("toggle-play", svgIcon("pause") + '<span>PAUSE</span>', "play", 'aria-label="Pause playback" title="Pause playback"') +
      button("seek-forward", svgIcon("fwd") + '<span>10s</span>', "seek-control") +
      button("seek-forward-30", svgIcon("fwd") + '<span>30s</span>', "seek-control") +
      button("boost", svgIcon("audio") + '<span>100%</span>', "ctrl-chip", 'id="tv-boost-button"') +
      button("speed", svgIcon("speed") + '<span>1×</span>', "ctrl-chip") +
      button("audio", svgIcon("audio") + '<span>Audio</span>', "ctrl-chip", 'id="tv-audio-button" style="display:none"') +
      button("subtitles", svgIcon("sub") + '<span>Subtitles</span>', "ctrl-chip", 'id="tv-sub-button" style="display:none"') +
      button("player-sources", svgIcon("sources") + '<span>Sources</span>', "ctrl-chip") +
      button("exit-player", svgIcon("exit") + '<span>Exit</span>', "ctrl-chip exit-chip") +
      '</div></div><div id="tv-player-modal"></div></section>';
    currentVideo = document.getElementById("tv-video");
    bindVideo();
    showControls();
    focusFirst('[data-action="toggle-play"]');
  }

  function showOsd(message) {
    var el = document.getElementById("tv-osd");
    if (!el) return;
    el.textContent = message;
    el.className = "player-osd visible";
    if (osdTimer) clearTimeout(osdTimer);
    osdTimer = setTimeout(function () {
      var box = document.getElementById("tv-osd");
      if (box) box.className = "player-osd";
    }, 1300);
  }

  function bindVideo() {
    var v = currentVideo;
    if (!v) return;
    v.addEventListener("loadedmetadata", function () {
      if (!state.totalDuration && isFinite(v.duration) && v.duration > 0) {
        state.totalDuration = v.duration;
      }
      state.duration = state.totalDuration || v.duration || 0;
      if (state.resumeAt > 20 && state.duration > state.resumeAt + 10) {
        if (v.seekable && v.seekable.length === 0 && !state.seekOffset) {
          var targetResume = state.resumeAt;
          state.resumeAt = 0;
          seekMkvTo(targetResume);
          return;
        }
        try { v.currentTime = state.resumeAt; } catch (e) {}
      }
      updateTime();
    });
    v.addEventListener("seeked", function () {
      state.current = state.seekOffset + (v.currentTime || 0);
      state.buffering = false;
      showBuffer(false);
      updateTime();
    });
    v.addEventListener("playing", function () {
      state.playing = true; state.buffering = false;
      state.lastProgressAt = new Date().getTime();
      showBuffer(false); showPrompt(false);
      text("tv-player-status", "Now playing");
      updatePlayButton();
      var playControl = document.querySelector('[data-action="toggle-play"]');
      if (playControl && (!document.activeElement || document.activeElement === document.body || document.activeElement.tagName === "VIDEO")) {
        playControl.focus();
      }
    });
    v.addEventListener("pause", function () { state.playing = false; updatePlayButton(); });
    v.addEventListener("waiting", function () { state.buffering = true; showBuffer(true); });
    v.addEventListener("stalled", function () { state.buffering = true; showBuffer(true); });
    v.addEventListener("canplay", function () { state.buffering = false; showBuffer(false); });
    v.addEventListener("progress", function () {
      if (!v.buffered || !v.buffered.length) return;
      try {
        state.bufferedEnd = v.buffered.end(v.buffered.length - 1);
        updateTime();
      } catch (e) {}
    });
    v.addEventListener("timeupdate", function () {
      state.current = state.seekOffset + (v.currentTime || 0);
      state.lastProgressAt = new Date().getTime();
      if ((v.currentTime || 0) > 3) state.autoRetries = 0;
      if (!state.totalDuration && isFinite(v.duration) && v.duration > 0) state.totalDuration = v.duration;
      state.duration = state.totalDuration || v.duration || state.duration;
      updateTime();
      if (new Date().getTime() - state.lastSave > 5000) saveResume();
    });
    v.addEventListener("ended", function () {
      var totalDur = state.totalDuration || v.duration || 0;
      var actualPos = state.seekOffset + (v.currentTime || 0);
      var remaining = totalDur - actualPos;
      var completionMargin = Math.max(3, Math.min(8, totalDur * 0.01));
      var reachedRealEnd = isFinite(totalDur) && totalDur > 60 && remaining <= completionMargin;
      state.playing = false;
      if (!reachedRealEnd) {
        state.ended = false;
        state.resumeAt = Math.max(0, actualPos);
        saveResume();
        if (state.autoRetries < 2 && state.resumeAt > 2) {
          state.autoRetries += 1;
          showOsd("Reconnecting stream…");
          text("tv-player-status", "Reconnecting stream at " + clock(state.resumeAt) + "…");
          if (state.seekOffset > 0 || (v.seekable && v.seekable.length === 0)) {
            seekMkvTo(state.resumeAt);
          } else {
            retryPlayback();
          }
          return;
        }
        state.error = "The stream stopped before the full video arrived. Your position is saved. Retry playback or choose another source.";
        showBuffer(false);
        text("tv-player-status", state.error);
        showPrompt(true);
        updatePlayButton();
        return;
      }
      state.ended = true;
      clearResume(state.movieId);
      text("tv-player-status", "Playback finished");
      showPrompt(true, "↻ &nbsp; Watch again");
      updatePlayButton();
    });
    v.addEventListener("error", function () {
      state.buffering = false;
      var err = v.error;
      var message = "This TV could not decode this file. Try another source or an MP4 with H.264 video and AAC audio.";
      if (err && err.code === 2) message = "A network error interrupted playback. Check the connection and try again.";
      if (err && err.code === 3) message = "The TV could not decode this video or audio format. Try another source.";
      state.error = message;
      state.ended = false;
      state.playing = false;
      state.resumeAt = Math.max(0, v.currentTime || state.current);
      if (state.resumeAt > 5) saveResume();
      showBuffer(false); text("tv-player-status", message); updatePlayButton(); showControls(); showPrompt(true);
    });
    try {
      var result = v.play();
      if (result && result.catch) result.catch(function () { showPrompt(true); });
    } catch (e) { showPrompt(true); }
    setTimeout(refreshTracks, 700);
    if (progressTimer) clearInterval(progressTimer);
    progressTimer = setInterval(refreshTracks, 2500);
    if (stallWatchTimer) clearInterval(stallWatchTimer);
    stallWatchTimer = setInterval(function () {
      if (!currentVideo || state.view !== "player" || state.modal || state.ended || state.error) return;
      if (!currentVideo.paused && state.buffering && state.lastProgressAt > 0) {
        var stalledMs = new Date().getTime() - state.lastProgressAt;
        if (stalledMs > 12000 && state.autoRetries < 2) {
          var pos = state.seekOffset + (currentVideo.currentTime || 0);
          state.autoRetries += 1;
          state.lastProgressAt = new Date().getTime();
          showOsd("Recovering stream…");
          if (state.seekOffset > 0 || (currentVideo.seekable && currentVideo.seekable.length === 0)) {
            seekMkvTo(pos);
          } else {
            retryPlayback();
          }
        }
      }
    }, 3000);
  }

  function text(id, value) { var el = document.getElementById(id); if (el) el.textContent = value; }
  function showBuffer(show) { var el = document.getElementById("tv-buffer"); if (el) el.style.display = show ? "block" : "none"; }
  function showPrompt(show, label) {
    var el = document.getElementById("tv-player-prompt");
    if (!el) return;
    el.style.display = show ? "block" : "none";
    if (!show) return;
    if (state.error) {
      el.innerHTML = button("retry-playback", "↻ &nbsp; Retry playback", "primary") +
        button("player-sources", "Choose another source") +
        button("exit-player", "Back to details");
      focusFirst("#tv-player-prompt .tv-btn");
      return;
    }
    el.innerHTML = button("resume-play", label || (state.ended ? "↻ &nbsp; Watch again" : svgIcon("play") + "<span>Start playback</span>"), "primary");
    focusFirst("#tv-player-prompt .tv-btn");
  }
  function updatePlayButton() {
    var el = document.querySelector('[data-action="toggle-play"]');
    if (!el) return;
    el.innerHTML = state.playing ? (svgIcon("pause") + '<span>PAUSE</span>') : (svgIcon("play") + '<span>PLAY</span>');
    el.setAttribute("aria-label", state.playing ? "Pause playback" : "Play playback");
    el.setAttribute("title", state.playing ? "Pause playback" : "Play playback");
  }
  function updateTime() {
    var fill = document.getElementById("tv-seek-fill");
    var buf = document.getElementById("tv-seek-buffer");
    if (fill) fill.style.width = (state.duration > 0 ? Math.min(100, (state.current / state.duration) * 100) : 0) + "%";
    if (buf) buf.style.width = (state.duration > 0 ? Math.min(100, (state.bufferedEnd / state.duration) * 100) : 0) + "%";
    text("tv-player-times", clock(state.current) + "  /  " + (state.duration ? clock(state.duration) : "--:--"));
    if (state.duration > 0 && isFinite(state.duration)) {
      var rem = Math.max(0, state.duration - state.current);
      text("tv-player-remaining", "-" + clock(rem) + " left");
      var endsAt = new Date(new Date().getTime() + (rem / (state.speed || 1)) * 1000);
      text("tv-player-ends", "Ends at " + formatWallTime(endsAt));
    } else {
      text("tv-player-remaining", "");
      text("tv-player-ends", "");
    }
    text("tv-player-clock", formatWallTime(new Date()));
  }
  function refreshTracks() {
    if (!currentVideo || state.view !== "player") return;
    var a = currentVideo.audioTracks, t = currentVideo.textTracks;
    var audioButton = document.getElementById("tv-audio-button");
    var subButton = document.getElementById("tv-sub-button");
    if (audioButton) {
      // Visible whenever we know the file's audio tracks: from the browser's
      // WebKit audioTracks API (TV) or the server-parsed metadata (any device).
      var known = (a && a.length) ? a.length : (state.serverAudioTracks ? state.serverAudioTracks.length : 0);
      if (known) {
        var label = "Audio";
        if (a && a.length) {
          var cur = null, ai;
          for (ai = 0; ai < a.length; ai += 1) { if (a[ai].enabled) { cur = a[ai]; break; } }
          label = "Audio \u00b7 " + browserTrackLabel(cur, ai);
        } else if (state.serverAudioTracks) {
          label = state.serverAudioTracks.length > 1
            ? "Audio \u00b7 " + state.serverAudioTracks.length + " tracks"
            : "Audio \u00b7 " + serverTrackLabel(state.serverAudioTracks[0]);
        }
        var span = audioButton.querySelector("span");
        if (span) span.textContent = label;
        audioButton.style.display = "inline-flex";
      } else {
        audioButton.style.display = "none";
      }
    }
    if (subButton) {
      var count = 0, i;
      if (t) for (i = 0; i < t.length; i += 1) if (t[i].kind === "subtitles" || t[i].kind === "captions") count += 1;
      subButton.style.display = count ? "inline-flex" : "none";
    }
  }
  function showControls() {
    state.controlsVisible = true;
    var el = document.getElementById("tv-player-controls");
    var top = document.getElementById("tv-player-top");
    if (el) el.className = "player-bottom";
    if (top) top.className = "player-top";
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(function () {
      if (state.playing && !state.modal) {
        state.controlsVisible = false;
        var controls = document.getElementById("tv-player-controls");
        var topBar = document.getElementById("tv-player-top");
        if (controls) controls.className = "player-bottom controls-hidden";
        if (topBar) topBar.className = "player-top controls-hidden";
        var active = document.activeElement;
        if (active && active.blur) active.blur();
      }
    }, 8000);
  }
  function seekMkvTo(targetSec) {
    if (!currentVideo || state.view !== "player") return;
    var dur = state.totalDuration || state.duration || 0;
    if (!dur) {
      text("tv-player-status", "Wait for video metadata before seeking.");
      return;
    }
    var seq = ++mkvSeekSeq;
    showBuffer(true);
    text("tv-player-status", "Seeking to " + clock(targetSec) + "…");
    showOsd("Seeking · " + clock(targetSec));
    var qs = "?probe=1&t=" + Math.floor(targetSec) + "&dur=" + Math.floor(dur) +
      (state.mkvHeaderEnd ? "&hdrEnd=" + encodeURIComponent(String(state.mkvHeaderEnd)) : "");
    request("GET", "/api/stream/" + encodeURIComponent(state.token) + qs, null, function (status, data) {
      if (seq !== mkvSeekSeq || !currentVideo || state.view !== "player") return;
      if (status !== 200 || !data || typeof data.fromByte !== "number") {
        showBuffer(false);
        text("tv-player-status", (data && data.error) || "Could not seek in this MKV file.");
        showOsd("Seek failed");
        return;
      }
      state.mkvHeaderEnd = data.hdrEnd || state.mkvHeaderEnd;
      state.seekOffset = Number(data.actualTime) || 0;
      state.current = state.seekOffset;
      state.resumeAt = 0;
      state.bufferedEnd = 0;
      state.error = "";
      updateTime();
      var nextUrl = streamSrc(state.token, state.seekOffset > 1
        ? "hdrEnd=" + encodeURIComponent(String(state.mkvHeaderEnd)) + "&fromByte=" + encodeURIComponent(String(data.fromByte))
        : "");
      try {
        currentVideo.pause();
        currentVideo.src = nextUrl;
        currentVideo.load();
        var p = currentVideo.play();
        if (p && p.catch) p.catch(function () {});
        showOsd("▶  " + clock(state.seekOffset));
      } catch (e) {
        showBuffer(false);
      }
    });
  }

  function seek(delta) {
    var v = currentVideo, target, range, i, found = false;
    if (!v) return;
    if (v.seekable && v.seekable.length === 0 && v.readyState >= 1) {
      var dur = state.totalDuration || state.duration || 0;
      var mkvTarget = Math.max(0, Math.min(dur > 5 ? dur - 2 : 999999, state.current + delta));
      state.current = mkvTarget;
      updateTime();
      var lbl = (delta < 0 ? "−" : "+") + Math.abs(delta) + "s · " + clock(mkvTarget);
      text("tv-player-status", lbl);
      showOsd(lbl);
      if (mkvSeekTimer) clearTimeout(mkvSeekTimer);
      mkvSeekTimer = setTimeout(function () { seekMkvTo(mkvTarget); }, 250);
      showControls();
      return;
    }
    target = Math.max(0, (isFinite(v.currentTime) ? v.currentTime : state.current) + delta);
    if (v.seekable && v.seekable.length) {
      for (i = 0; i < v.seekable.length; i += 1) {
        range = v.seekable;
        if (target >= range.start(i) - 0.5 && target <= range.end(i)) {
          target = Math.max(range.start(i), Math.min(range.end(i) - 0.25, target));
          found = true;
          break;
        }
      }
      if (!found) {
        range = v.seekable;
        target = delta < 0 ? range.start(0) : range.end(range.length - 1) - 0.25;
      }
    } else if (isFinite(v.duration) && v.duration > 0) {
      target = Math.min(Math.max(0, v.duration - 0.25), target);
    } else {
      text("tv-player-status", "Seeking is not available for this stream yet.");
      showControls();
      return;
    }
    try {
      /* currentTime gives precise steps and is supported by legacy Chromium 53. */
      v.currentTime = target;
      state.current = isFinite(v.currentTime) ? v.currentTime : target;
      state.resumeAt = state.current;
      state.error = "";
      updateTime();
      var dirLabel = (delta < 0 ? "−" : "+") + Math.abs(delta) + "s";
      text("tv-player-status", dirLabel + " · " + clock(state.current));
      showOsd(dirLabel + "  ·  " + clock(state.current));
    } catch (e) {
      text("tv-player-status", "This stream does not support seeking at the moment.");
    }
    showControls();
  }

  function playerModal(title, items, type, interactive) {
    var caption = interactive === false
      ? "This screen plays the default audio track. Multi-language switching works on LG webOS TV models (or Safari)."
      : "Select an option using the remote.";
    var html = '<div class="modal"><div class="modal-panel"><h2>' + esc(title) + '</h2><p class="modal-caption">' + caption + '</p>';
    for (var i = 0; i < items.length; i += 1) {
      var note = items[i].note ? '<div class="track-note">' + esc(items[i].note) + '</div>' : "";
      if (interactive === false) {
        html += '<div class="source-item track-static' + (items[i].enabled ? " enabled" : "") + '"><div class="source-name">' + esc(items[i].label) + (items[i].enabled ? "  \u2713" : "") + '</div>' + note + '</div>';
      } else {
        html += '<button type="button" class="source-item" data-action="track-select" data-track="' + i + '" data-track-type="' + type + '">' +
          '<div class="source-name">' + esc(items[i].label) + (items[i].enabled ? "  \u2713" : "") + '</div>' + note + '</button>';
      }
    }
    html += '<div style="margin-top:14px">' + button("close-player-modal", "Close") + '</div></div></div>';
    var box = document.getElementById("tv-player-modal");
    if (box) { box.innerHTML = html; focusFirst("#tv-player-modal .source-item, #tv-player-modal .tv-btn"); }
    state.modal = type;
    showControls();
  }
  function selectTrack(index, type) {
    if (!currentVideo) return;
    if (type === "audio") {
      var tracks = currentVideo.audioTracks, i;
      if (tracks && tracks[index]) {
        for (i = 0; i < tracks.length; i += 1) tracks[i].enabled = i === index;
        showOsd("Audio \u00b7 " + browserTrackLabel(tracks[index], index));
        var audioButton = document.getElementById("tv-audio-button");
        if (audioButton) {
          var span = audioButton.querySelector("span");
          if (span) span.textContent = "Audio \u00b7 " + browserTrackLabel(tracks[index], index);
        }
      }
    } else if (type === "speed") {
      var speeds = [0.75, 1, 1.25, 1.5, 2];
      if (speeds[index]) {
        currentVideo.playbackRate = speeds[index];
        state.speed = speeds[index];
        var speedButton = document.querySelector('[data-action="speed"]');
        if (speedButton) speedButton.innerHTML = svgIcon("speed") + '<span>' + state.speed + '\u00d7</span>';
        showOsd(state.speed + "\u00d7 speed");
        updateTime();
      }
    } else {
      var captions = currentVideo.textTracks, visibleIndex = -1, j, turnedOn = false;
      if (captions) for (j = 0; j < captions.length; j += 1) {
        if (captions[j].kind === "subtitles" || captions[j].kind === "captions") {
          visibleIndex += 1;
          turnedOn = index > 0 && visibleIndex === index - 1;
          captions[j].mode = turnedOn ? "showing" : "disabled";
        }
      }
      showOsd(turnedOn ? "Subtitles on" : "Subtitles off");
    }
    closePlayerModal();
  }
  function closePlayerModal() {
    var box = document.getElementById("tv-player-modal");
    if (box) box.innerHTML = "";
    state.modal = "";
    showControls();
    focusFirst('[data-action="toggle-play"]');
  }
  function openTrackPicker(type) {
    if (!currentVideo) return;
    var items = [], tracks, i, tr;
    if (type === "audio") {
      tracks = currentVideo.audioTracks;
      if (tracks && tracks.length) {
        for (i = 0; i < tracks.length; i += 1) {
          tr = tracks[i];
          items.push({ label: browserTrackLabel(tr, i), enabled: tr.enabled });
        }
        playerModal("Audio language", items, "audio", true);
      } else if (state.serverAudioTracks && state.serverAudioTracks.length) {
        // No WebKit audioTracks API (desktop preview) — show the server-parsed
        // languages read-only; switching stays available on the TV.
        var serverList = state.serverAudioTracks;
        for (i = 0; i < serverList.length; i += 1) {
          items.push({
            label: serverTrackLabel(serverList[i]),
            enabled: i === 0,
            note: i === 0 ? "Default track (playing)" : "Alternate track"
          });
        }
        playerModal("Audio language", items, "audio", false);
      } else {
        return;
      }
    } else {
      tracks = currentVideo.textTracks;
      if (!tracks) return;
      var anyShowing = false;
      for (i = 0; i < tracks.length; i += 1) {
        tr = tracks[i];
        if (tr.kind === "subtitles" || tr.kind === "captions") {
          if (tr.mode === "showing") anyShowing = true;
          items.push({ label: tr.label || tr.language || ("Subtitle " + (items.length + 1)), enabled: tr.mode === "showing" });
        }
      }
      if (items.length) {
        items.unshift({ label: "Off", enabled: !anyShowing });
        playerModal("Subtitles", items, "subtitles");
      }
    }
  }
  function openSpeedPicker() {
    var values = [0.75, 1, 1.25, 1.5, 2], items = [], i;
    for (i = 0; i < values.length; i += 1) {
      items.push({ label: values[i] + "×", enabled: values[i] === state.speed });
    }
    playerModal("Playback speed", items, "speed");
  }
  function retryPlayback() {
    var position = currentVideo ? (currentVideo.currentTime || state.current) : state.resumeAt;
    if (position > 5) saveResume();
    stopAndUnloadVideo();
    state.resumeAt = Math.max(0, position);
    state.error = "";
    state.ended = false;
    state.playing = false;
    state.buffering = true;
    state.lastSave = 0;
    state.modal = "";
    pingCache(function () { renderPlayer(); });
  }

  function pushNavState() {
    try {
      if (window.history && window.history.pushState) {
        window.history.pushState({ nebula: true }, "");
      }
    } catch (e) {}
  }

  function exitPlayer() {
    saveResume();
    stopAndUnloadVideo();
    state.modal = "";
    state.error = "";
    if (state.movie) {
      state.view = "detail";
      renderDetail();
    } else {
      state.view = "home";
      renderHome();
    }
  }

  /* ── Spatial D-pad Navigation ── */
  function focusFirst(selector) {
    setTimeout(function () {
      if (!root) return;
      var el = selector ? root.querySelector(selector) : null;
      if (!el) el = root.querySelector('[data-action]:not([disabled])');
      if (el && el.focus) el.focus();
    }, 25);
  }
  function moveFocus(direction) {
    var scope = root;
    if (state.modal === "sources") {
      scope = document.getElementById("tv-modal") || root;
    } else if (state.modal) {
      scope = document.getElementById("tv-player-modal") || root;
    }
    var list = scope.querySelectorAll('button:not([disabled]), input:not([disabled])');
    var active = document.activeElement, i, currentRect, candidate, rect;
    if (!active || !active.getBoundingClientRect) { if (list.length) list[0].focus(); return; }
    currentRect = active.getBoundingClientRect();
    var cx = currentRect.left + currentRect.width / 2, cy = currentRect.top + currentRect.height / 2;
    var best = null, bestScore = Infinity;
    for (i = 0; i < list.length; i += 1) {
      candidate = list[i]; if (candidate === active) continue;
      rect = candidate.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      var x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      var dx = x - cx, dy = y - cy, primary, secondary;
      if (direction === "left" && dx >= -1) continue;
      if (direction === "right" && dx <= 1) continue;
      if (direction === "up" && dy >= -1) continue;
      if (direction === "down" && dy <= 1) continue;
      primary = direction === "left" || direction === "right" ? Math.abs(dx) : Math.abs(dy);
      secondary = direction === "left" || direction === "right" ? Math.abs(dy) : Math.abs(dx);
      var score = primary + secondary * 2.2;
      if (score < bestScore) { bestScore = score; best = candidate; }
    }
    if (best) {
      best.focus();
      if (typeof best.scrollIntoViewIfNeeded === "function") best.scrollIntoViewIfNeeded(true);
      else if (best.scrollIntoView) best.scrollIntoView();
    }
  }
  function back() {
    if (state.modal) {
      if (state.modal === "sources") {
        state.modal = "";
        var m = document.getElementById("tv-modal");
        if (m) m.parentNode.removeChild(m);
        if (state.view === "player") {
          showControls();
          focusFirst('[data-action="toggle-play"]');
        } else {
          focusFirst(".detail-actions .tv-btn");
        }
      } else {
        closePlayerModal();
      }
      return;
    }
    if (state.view === "player") { exitPlayer(); return; }
    if (state.view === "detail" || state.view === "search" || state.view === "watchlist" || state.view === "settings") {
      state.view = "home";
      renderHome();
      return;
    }
  }

  /* ── Auth & Catalog Boot ── */
  function renderPin() {
    root.innerHTML = '<div class="boot-screen"><div class="brand-mark">N</div><div class="boot-title">NEBULA</div>' +
      '<div class="modal" style="position:relative;background:transparent"><div class="modal-panel pin-panel"><h2>Enter your PIN</h2>' +
      '<p class="modal-caption">This Nebula library is protected.</p><input id="tv-pin" type="password" maxlength="12" inputmode="numeric" placeholder="••••">' +
      '<div class="error">' + esc(state.pinError) + '</div>' + button("submit-pin", "Continue", "primary") + '</div></div></div>';
    var pin = document.getElementById("tv-pin"); if (pin) pin.focus();
  }
  function loadCatalog() {
    if (!API) {
      state.view = "settings";
      renderSettings("No Backend Server URL is configured. Enter your Nebula URL below.");
      return;
    }
    request("GET", "/api/catalog", null, function (status, data) {
      if (status === 401) { state.pinRequired = true; renderPin(); return; }
      if (status !== 200) {
        root.innerHTML = '<div class="boot-screen"><div class="brand-mark">N</div><div class="boot-title">NEBULA</div><div class="notice error">' + esc(data.error || "Nebula could not connect to its library.") + '</div>' +
          '<div class="chip-row">' + button("retry", "Try again", "primary") + button("settings-view", "Server Settings") + '</div></div>';
        focusFirst();
        return;
      }
      state.catalog = data;
      state.view = "home";
      renderHome();
    });
  }
  function submitPin() {
    var pin = document.getElementById("tv-pin");
    request("POST", "/api/pin", { pin: pin ? pin.value : "" }, function (status, data) {
      if (status !== 200) { state.pinError = data.error || "Incorrect PIN."; renderPin(); return; }
      state.pinRequired = false; state.pinError = ""; loadCatalog();
    });
  }

  function onClick(event) {
    var el = event.target;
    while (el && el !== root && !el.getAttribute("data-action")) el = el.parentNode;
    if (!el || el === root) return;
    var action = el.getAttribute("data-action"), id = el.getAttribute("data-id");

    if (action === "home") { state.view = "home"; state.modal = ""; renderHome(); }
    else if (action === "search-view") {
      state.view = "search"; state.searchQuery = ""; state.genreId = 0; state.genreName = "";
      state.suggestions = []; state.searchResults = null; state.searchError = "";
      pushNavState();
      renderSearch(true);
    }
    else if (action === "watchlist-view") { state.view = "watchlist"; state.modal = ""; pushNavState(); renderWatchlist(); }
    else if (action === "settings-view") { state.view = "settings"; state.modal = ""; pushNavState(); renderSettings(""); }
    else if (action === "reset-server-url") {
      safeDel("nebula-tv-api-base");
      API = resolveApiBase();
      loadCatalog();
    }
    else if (action === "clear-cache-url") {
      safeDel("nebula-tv-cache-base");
      CACHE = "";
      cacheOk = false;
      renderSettings("LAN cache disabled — streaming directly from the server.");
    }
    else if (action === "clear-history-settings") {
      clearSearchHistory();
      renderSettings("Search history cleared.");
    }
    else if (action === "save-api-keys") saveKeysFromForm();
    else if (action === "clear-api-keys") {
      clearUserCfg();
      renderSettings("Saved keys cleared from this TV. Nebula falls back to the server's own configuration.");
    }
    else if (action === "test-api-keys") testKeysAndConnections();
    else if (action === "clear-watchlist") {
      safeDel("nebula-tv-watchlist");
      renderSettings("My List cleared.");
    }
    else if (action === "clear-resume-all") {
      var rIds = safeGet("nebula-tv-resume-index", []);
      for (var ri = 0; ri < rIds.length; ri += 1) safeDel("nebula-tv-resume-" + rIds[ri]);
      safeDel("nebula-tv-resume-index");
      renderSettings("Continue Watching cleared.");
    }
    else if (action === "open-movie") { pushNavState(); openMovie(id); }
    else if (action === "find-sources") openSources(false);
    else if (action === "find-sources-fresh") openSources(true);
    else if (action === "toggle-watchlist") {
      toggleWatchlist(state.movie);
      renderDetail();
    }
    else if (action === "clear-resume-item") {
      if (state.movie) { clearResume(state.movie.id); renderDetail(); }
    }
    else if (action === "use-history") {
      var hq = el.getAttribute("data-query") || "";
      doSearch(hq, false);
    }
    else if (action === "fill-query") {
      var fq = el.getAttribute("data-query") || "";
      state.searchQuery = fq;
      var inp = document.getElementById("tv-search-input");
      if (inp) { inp.value = fq; inp.focus(); }
      doSearch(fq, false);
    }
    else if (action === "del-history") {
      removeSearchHistoryItem(el.getAttribute("data-query") || "");
      renderSearchHelpers();
    }
    else if (action === "clear-history") {
      clearSearchHistory();
      renderSearchHelpers();
    }
    else if (action === "clear-search") {
      state.searchQuery = ""; state.suggestions = []; state.searchResults = null; state.searchError = "";
      renderSearch(true);
    }
    else if (action === "close-modal") {
      state.modal = "";
      var modal = document.getElementById("tv-modal");
      if (modal) modal.parentNode.removeChild(modal);
      if (state.view === "player") {
        showControls();
        focusFirst('[data-action="toggle-play"]');
      } else {
        focusFirst(".detail-actions .tv-btn");
      }
    }
    else if (action === "select-source") {
      if (state.loading) return;
      var sourceIndex = Number(el.getAttribute("data-index"));
      chooseSource(state.sources && state.sources[sourceIndex], state.pickerPosition);
    }
    else if (action === "genre") openGenre(Number(id), el.getAttribute("data-name") || "");
    else if (action === "submit-pin") submitPin();
    else if (action === "retry") loadCatalog();
    else if (action === "resume-play") {
      if (state.ended) {
        state.ended = false;
        state.resumeAt = 0;
        retryPlayback();
        return;
      }
      if (currentVideo) {
        var result = currentVideo.play();
        if (result && result.catch) result.catch(function () {});
      }
      showPrompt(false); showControls();
    }
    else if (action === "exit-player") exitPlayer();
    else if (action === "retry-playback") retryPlayback();
    else if (action === "retry-source") {
      if (!state.loading && state.retrySource) chooseSource(state.retrySource, state.retryPosition);
    }
    else if (action === "retry-source-search") {
      if (!state.loading) openSources(false);
    }
    else if (action === "toggle-play") {
      if (currentVideo) {
        if (currentVideo.paused) { currentVideo.play(); showOsd("Playing"); }
        else { currentVideo.pause(); showOsd("Paused"); }
        showControls();
      }
    }
    else if (action === "seek-back") seek(-10);
    else if (action === "seek-forward") seek(10);
    else if (action === "seek-back-30") seek(-30);
    else if (action === "seek-forward-30") seek(30);
    else if (action === "seek-bar") {
      if (currentVideo && (state.totalDuration > 0 || (isFinite(currentVideo.duration) && currentVideo.duration > 0))) {
        var rect = el.getBoundingClientRect();
        var ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
        var totalDur = state.totalDuration || currentVideo.duration;
        var target = ratio * totalDur;
        if (currentVideo.seekable && currentVideo.seekable.length === 0 && currentVideo.readyState >= 1) {
          state.current = target;
          updateTime();
          seekMkvTo(target);
        } else {
          currentVideo.currentTime = target;
          state.current = target;
          updateTime();
          showOsd(clock(target));
        }
        showControls();
      }
    }
    else if (action === "audio") openTrackPicker("audio");
    else if (action === "subtitles") openTrackPicker("subtitles");
    else if (action === "boost") {
      var levels = [1, 1.5, 2, 2.5, 3];
      var idx = levels.indexOf(state.gain);
      var nextGain = levels[(idx + 1) % levels.length];
      applyTvGain(nextGain);
      showOsd("Volume " + Math.round(nextGain * 100) + "%");
      showControls();
    }
    else if (action === "speed") openSpeedPicker();
    else if (action === "track-select") selectTrack(Number(el.getAttribute("data-track")), el.getAttribute("data-track-type"));
    else if (action === "close-player-modal") closePlayerModal();
    else if (action === "player-sources") { state.modal = "sources"; openSources(false); }
  }

  function init() {
    root = document.getElementById("nebula-app");
    if (!root) return;
    root.addEventListener("click", onClick);
    root.addEventListener("submit", function (event) {
      if (event.target && event.target.id === "tv-search-form") {
        event.preventDefault();
        var input = document.getElementById("tv-search-input");
        if (input && input.value.trim()) doSearch(input.value.trim(), false);
      } else if (event.target && event.target.id === "tv-server-form") {
        event.preventDefault();
        var srv = document.getElementById("tv-server-input");
        var nextUrl = srv ? srv.value.trim().replace(/\/$/, "") : "";
        if (/^https?:\/\//i.test(nextUrl)) {
          try { localStorage.setItem("nebula-tv-api-base", nextUrl); } catch (e) {}
          API = nextUrl;
          loadCatalog();
        } else {
          renderSettings("Please enter a valid http:// or https:// server URL.");
        }
      } else if (event.target && event.target.id === "tv-cache-form") {
        event.preventDefault();
        var cacheInput = document.getElementById("tv-cache-input");
        var cacheUrl = cacheInput ? cacheInput.value.trim().replace(/\/$/, "") : "";
        if (cacheUrl && !/^https?:\/\//i.test(cacheUrl)) {
          renderSettings("LAN cache URL must start with http:// or https:// — or leave it empty to disable.");
          return;
        }
        try {
          if (cacheUrl) localStorage.setItem("nebula-tv-cache-base", cacheUrl);
          else localStorage.removeItem("nebula-tv-cache-base");
        } catch (e) {}
        CACHE = cacheUrl;
        cacheOk = false;
        pingCache(function (ok) {
          renderSettings(!cacheUrl
            ? "LAN cache disabled — streaming directly from the server."
            : (ok
              ? "LAN cache connected at " + cacheUrl + " — films you watch are now cached."
              : "Saved, but nothing answered at " + cacheUrl + " yet. Playback falls back to the direct server until it is reachable."));
        });
      }
    });
    window.addEventListener("popstate", function () {
      if (state.modal || state.view !== "home") {
        var now = new Date().getTime();
        if (now - lastBackAt > 350) {
          lastBackAt = now;
          back();
        }
        if (state.view !== "home" || state.modal) pushNavState();
      }
    });
    /* Warm the LAN cache probe in the background so the first playback
     * already knows whether to stream via the pendrive proxy. */
    pingCache(null);
    if (clockTimer) clearInterval(clockTimer);
    clockTimer = setInterval(function () {
      var topClock = document.getElementById("tv-top-clock");
      if (topClock) topClock.textContent = formatWallTime(new Date());
      var pClock = document.getElementById("tv-player-clock");
      if (pClock) pClock.textContent = formatWallTime(new Date());
    }, 30000);

    document.addEventListener("keydown", function (event) {
      var key = event.keyCode || event.which, target = event.target;
      if (key === 461 || key === 10009 || event.key === "Escape" || (key === 8 && target && target.tagName !== "INPUT" && target.tagName !== "TEXTAREA")) {
        event.preventDefault();
        var now = new Date().getTime();
        if (now - lastBackAt > 350) { lastBackAt = now; back(); }
        return;
      }
      if (state.view === "player") {
        /* LG webOS dedicated remote media keys: Play=415, Pause=19, Stop=413, Rewind=412, FastForward=417 */
        if (key === 415 && currentVideo) { event.preventDefault(); currentVideo.play(); showOsd("Playing"); showControls(); return; }
        if (key === 19 && currentVideo) { event.preventDefault(); currentVideo.pause(); showOsd("Paused"); showControls(); return; }
        if (key === 413) { event.preventDefault(); exitPlayer(); return; }
        if (key === 412) { event.preventDefault(); seek(-10); return; }
        if (key === 417) { event.preventDefault(); seek(10); return; }

        if (target && target.getAttribute && target.getAttribute("data-action") === "seek-bar" && (key === 37 || key === 39)) {
          event.preventDefault(); seek(key === 37 ? -10 : 10); return;
        }
        if ((key === 37 || key === 39) && (!state.controlsVisible || !target || target.tagName === "VIDEO" || target === document.body)) {
          event.preventDefault(); seek(key === 37 ? -10 : 10); return;
        }
        if (key === 13 || key === 32) {
          if (!state.controlsVisible) {
            event.preventDefault();
            showControls();
            focusFirst('[data-action="toggle-play"]');
            return;
          }
        }
        if (key === 37 || key === 38 || key === 39 || key === 40) {
          if (key === 38 || key === 40) showControls();
          if (state.controlsVisible) { event.preventDefault(); moveFocus(key === 37 ? "left" : key === 39 ? "right" : key === 38 ? "up" : "down"); }
        }
        if (key === 13 && target && target.tagName === "VIDEO") {
          event.preventDefault();
          if (currentVideo && currentVideo.paused) { currentVideo.play(); showOsd("Playing"); }
          else if (currentVideo) { currentVideo.pause(); showOsd("Paused"); }
          showControls();
        }
      } else if (key === 37 || key === 38 || key === 39 || key === 40) {
        if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
          if (key === 40) { event.preventDefault(); moveFocus("down"); }
          return;
        }
        event.preventDefault(); moveFocus(key === 37 ? "left" : key === 39 ? "right" : key === 38 ? "up" : "down");
      }
      if (key === 13 && target && target.id === "tv-pin") submitPin();
      if (key === 13 && target && target.id && target.id.indexOf("tv-key-") === 0) {
        event.preventDefault();
        saveKeysFromForm();
      }
    });
    loadCatalog();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
}());
