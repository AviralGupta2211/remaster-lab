/* Spotify: connect a listener's account from the browser, no server involved.
   Authorization Code + PKCE (Spotify's recommended flow for apps without a secret):
   we never see a password, tokens live only in this browser's localStorage, and the
   only scope asked for is user-top-read — the top tracks/artists behind Spotify
   Wrapped. For now the panel just reports status: connected or not, and whether
   that Wrapped-style data is accessible. Features built on it come later. */
(function () {
'use strict';
var $ = function (id) { return document.getElementById(id); };
var panel = $('spotifyPanel');
if (!panel) return;

// The site's Spotify app id (register at developer.spotify.com, add this page's URL
// as a Redirect URI, and put the Client ID here). A listener can also paste their
// own app's Client ID in the panel; that one is kept in this browser and wins.
var SITE_CLIENT_ID = '';
var SCOPES = 'user-top-read';
var AUTH_URL = 'https://accounts.spotify.com/authorize';
var TOKEN_URL = 'https://accounts.spotify.com/api/token';
var API = 'https://api.spotify.com/v1';
var LS_TOK = 'rl-spotify-tokens', LS_CID = 'rl-spotify-client-id', SS_PKCE = 'rl-spotify-pkce', LS_TOP = 'rl-spotify-top';
var RANGES = ['short_term', 'medium_term', 'long_term'];
var RANGE_LABEL = { short_term: 'last 4 weeks', medium_term: 'last 6 months', long_term: 'about the last year' };

var toastT;
function toast(msg) {
  var el = $('toast'); if (!el) return;
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(function () { el.hidden = true; }, 4000);
}

function clientId() { try { return localStorage.getItem(LS_CID) || SITE_CLIENT_ID; } catch (e) { return SITE_CLIENT_ID; } }
function redirectUri() { return location.origin + location.pathname; }
function loadTokens() { try { return JSON.parse(localStorage.getItem(LS_TOK) || 'null'); } catch (e) { return null; } }
function saveTokens(t) { try { localStorage.setItem(LS_TOK, JSON.stringify(t)); } catch (e) {} }
function clearTokens() { try { localStorage.removeItem(LS_TOK); } catch (e) {} }

function b64url(bytes) {
  var s = ''; for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function randomString(n) {
  var bytes = new Uint8Array(n); crypto.getRandomValues(bytes);
  return b64url(bytes).slice(0, n);
}

function connect() {
  var cid = clientId();
  if (!cid) { setupOpen(true); toast('A Spotify Client ID is needed first — see the Spotify panel.'); return; }
  if (!window.isSecureContext || !crypto.subtle) {
    toast('Spotify login needs a secure page (https or localhost).'); return;
  }
  var verifier = randomString(64), state = randomString(16);
  crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)).then(function (digest) {
    try { sessionStorage.setItem(SS_PKCE, JSON.stringify({ verifier: verifier, state: state })); }
    catch (e) { toast('Could not store the login state in this browser.'); return; }
    var q = new URLSearchParams({
      response_type: 'code', client_id: cid, scope: SCOPES,
      redirect_uri: redirectUri(), state: state,
      code_challenge_method: 'S256', code_challenge: b64url(new Uint8Array(digest))
    });
    location.assign(AUTH_URL + '?' + q);
  });
}

function tokenRequest(params) {
  return fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, json: j }; }); });
}

function storeTokenResponse(j, oldRefresh) {
  saveTokens({
    access: j.access_token,
    refresh: j.refresh_token || oldRefresh || null,
    expires: Date.now() + (j.expires_in || 3600) * 1000,
    scope: j.scope || ''
  });
}

// Returns a Promise of a usable access token, refreshing if it has expired; null if not connected.
function accessToken() {
  var t = loadTokens();
  if (!t) return Promise.resolve(null);
  if (Date.now() < t.expires - 60000) return Promise.resolve(t.access);
  if (!t.refresh) { clearTokens(); return Promise.resolve(null); }
  return tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: clientId() })
    .then(function (r) {
      if (!r.ok) { clearTokens(); return null; }
      storeTokenResponse(r.json, t.refresh);
      return r.json.access_token;
    }, function () { return null; });
}

// Endpoints a 429 QUOTA_EXCEEDED told us to stop calling (Spotify's rule: don't retry those).
var quotaStopped = {};

function apiGet(path, attempt) {
  var endpoint = path.split('?')[0];
  if (quotaStopped[endpoint]) return Promise.resolve({ status: 429, json: null, quota: true });
  return accessToken().then(function (tok) {
    if (!tok) return { status: 0, json: null };
    return fetch(API + path, { headers: { Authorization: 'Bearer ' + tok } })
      .then(function (r) {
        if (r.status === 204) return { status: 204, json: null };
        return r.json().catch(function () { return null; }).then(function (j) {
          if (r.status === 429) {
            var reason = j && (j.reason || (j.error && j.error.reason));
            if (reason === 'QUOTA_EXCEEDED') { quotaStopped[endpoint] = true; return { status: 429, json: j, quota: true }; }
            var wait = Math.min(parseInt(r.headers.get('Retry-After'), 10) || 2, 30);
            if ((attempt || 0) < 2) return new Promise(function (res) { setTimeout(res, wait * 1000); })
              .then(function () { return apiGet(path, (attempt || 0) + 1); });
          }
          return { status: r.status, json: j };
        });
      }, function () { return { status: -1, json: null }; });
  });
}

/* ---- the OAuth return leg: Spotify sends the browser back here with ?code= ---- */
function handleRedirect() {
  var q = new URLSearchParams(location.search);
  if (!q.get('code') && !q.get('error')) return Promise.resolve(false);
  var pkce = null;
  try { pkce = JSON.parse(sessionStorage.getItem(SS_PKCE) || 'null'); sessionStorage.removeItem(SS_PKCE); } catch (e) {}
  history.replaceState(null, '', redirectUri()); // clean the code out of the address bar
  if (q.get('error')) { toast('Spotify: ' + (q.get('error') === 'access_denied' ? 'you declined the connection.' : q.get('error'))); return Promise.resolve(true); }
  if (!pkce || pkce.state !== q.get('state')) { toast('Spotify login could not be verified (state mismatch) — please try again.'); return Promise.resolve(true); }
  return tokenRequest({
    grant_type: 'authorization_code', code: q.get('code'),
    redirect_uri: redirectUri(), client_id: clientId(), code_verifier: pkce.verifier
  }).then(function (r) {
    if (!r.ok) { toast('Spotify login failed: ' + ((r.json && r.json.error_description) || 'token exchange rejected')); return true; }
    storeTokenResponse(r.json);
    toast('Spotify connected.');
    return true;
  }, function () { toast('Spotify login failed: could not reach Spotify.'); return true; });
}

/* ---- status: who is connected, and is the Wrapped-style data readable ---- */
function setChip(el, state, text) {
  el.innerHTML = '';
  var dot = document.createElement('i'); dot.className = 'sp-dot ' + state;
  el.appendChild(dot); el.appendChild(document.createTextNode(' ' + text));
}

function refreshStatus() {
  var conn = $('spChipConn'), wrap = $('spChipWrap'), who = $('spWho'), note = $('spNote');
  var t = loadTokens();
  $('spConnectBtn').hidden = !!t;
  $('spDisconnectBtn').hidden = !t;
  note.textContent = '';
  if (!t) {
    setChip(conn, 'off', 'Not connected');
    setChip(wrap, 'off', 'Spotify Wrapped data: not accessible');
    who.textContent = '';
    return;
  }
  setChip(conn, 'wait', 'Checking…'); setChip(wrap, 'wait', 'Checking…');
  apiGet('/me').then(function (me) {
    if (me.status === 200) {
      setChip(conn, 'on', 'Connected');
      who.textContent = me.json.display_name ? ('as ' + me.json.display_name) : '';
    } else if (me.status === 403) {
      setChip(conn, 'warn', 'Connected, but blocked');
      note.textContent = 'Spotify accepted the login but refuses API calls (403). Likely causes: this account is not on the app’s user list (a Personal-tier app serves only its owner and up to 5 users added on its User Management page in the developer dashboard), or the app’s owner does not have Spotify Premium. Serving everyone needs Spotify’s Business tier (developer.spotify.com/business/apply).';
    } else if (me.status === 429) {
      setChip(conn, 'warn', me.quota ? 'Paused: API quota used up' : 'Rate limited — try again shortly');
      if (me.quota) note.textContent = 'Spotify reports the app’s request quota is used up (QUOTA_EXCEEDED). Calls to these endpoints are stopped for now; reload later to check again.';
    } else if (me.status === 0) {
      setChip(conn, 'off', 'Not connected'); setChip(wrap, 'off', 'Spotify Wrapped data: not accessible');
      $('spConnectBtn').hidden = false; $('spDisconnectBtn').hidden = true;
      return;
    } else {
      setChip(conn, 'warn', 'Connection problem (HTTP ' + me.status + ')');
    }
    return apiGet('/me/top/tracks?limit=1&time_range=long_term').then(function (top) {
      if (top.status === 200) {
        var any = top.json && top.json.total > 0;
        setChip(wrap, 'on', 'Spotify Wrapped data: accessible' + (any ? '' : ' (no listening history yet)'));
        if (any) fetchTop(false, me.json || {});
      } else if (top.status === 403) {
        setChip(wrap, 'off', 'Spotify Wrapped data: not accessible');
        if (!note.textContent) note.textContent = 'Your account did not grant the “top tracks and artists” permission, or the app may not request it. Disconnect and connect again to re-approve.';
      } else if (top.status === 429) {
        setChip(wrap, 'warn', top.quota ? 'Spotify Wrapped data: paused (quota used up)' : 'Spotify Wrapped data: rate limited');
      } else {
        setChip(wrap, 'warn', 'Spotify Wrapped data: could not check (HTTP ' + top.status + ')');
      }
    });
  });
}

function disconnect() {
  clearTokens();
  try { localStorage.removeItem(LS_TOP); } catch (e) {}
  myTop = null;
  if (!viewingImport) { viewData = null; $('spTop').hidden = true; }
  refreshStatus();
  toast('Spotify disconnected from this browser. To revoke the app fully: spotify.com → Account → Apps.');
}

/* ---- the top music itself: fetch, show, share ----
   The lists live only in this browser (localStorage, cleared on disconnect), stripped to the
   fields shown. Sharing is file-based by design: export a .json or a .png card, send it
   yourself; importing a friend's file needs no Spotify login at all. */
var myTop = null;      // this browser's own data
var viewData = null;   // what the block shows: myTop, or an imported file
var viewingImport = false;
var viewRange = 'medium_term';

function pickImage(images) { return (images && images.length) ? (images[1] || images[0]).url : null; }
function stripTrack(t) {
  return { id: t.id, name: t.name, artists: (t.artists || []).map(function (a) { return a.name; }),
           album: t.album ? t.album.name : '', popularity: t.popularity, duration_ms: t.duration_ms,
           image: t.album ? pickImage(t.album.images) : null };
}
function stripArtist(a) {
  return { id: a.id, name: a.name, genres: (a.genres || []).slice(0, 4), popularity: a.popularity, image: pickImage(a.images) };
}

function fetchTop(force, user) {
  var cached = null;
  try { cached = JSON.parse(localStorage.getItem(LS_TOP) || 'null'); } catch (e) {}
  if (cached && !force && Date.now() - cached.fetched < 24 * 3600 * 1000) {
    myTop = cached; if (!viewingImport) { viewData = myTop; renderTop(); }
    return Promise.resolve(myTop);
  }
  var calls = [];
  RANGES.forEach(function (r) {
    calls.push(apiGet('/me/top/artists?limit=50&time_range=' + r));
    calls.push(apiGet('/me/top/tracks?limit=50&time_range=' + r));
  });
  return Promise.all(calls).then(function (res) {
    var bad = res.filter(function (x) { return x.status !== 200; });
    if (bad.length === res.length) { // nothing came through: keep whatever we had
      if (cached) { myTop = cached; if (!viewingImport) { viewData = myTop; renderTop(); } }
      if (bad[0].quota) $('spNote').textContent = 'Spotify’s request quota is used up; showing the saved copy.';
      return myTop;
    }
    var ranges = {};
    RANGES.forEach(function (r, i) {
      var a = res[2 * i], t = res[2 * i + 1];
      ranges[r] = {
        artists: (a.status === 200 && a.json.items ? a.json.items : []).map(stripArtist),
        tracks: (t.status === 200 && t.json.items ? t.json.items : []).map(stripTrack)
      };
    });
    myTop = { app: 'remaster-lab', kind: 'spotify-top', version: 1,
              exported: new Date().toISOString().slice(0, 10), fetched: Date.now(),
              user: { id: (user && user.id) || '', name: (user && user.display_name) || '' }, ranges: ranges };
    try { localStorage.setItem(LS_TOP, JSON.stringify(myTop)); } catch (e) {}
    if (!viewingImport) { viewData = myTop; renderTop(); }
    return myTop;
  });
}

function topStats(d) {
  var r = d.ranges[viewRange] || { artists: [], tracks: [] }, counts = {}, best = null, i, g;
  for (i = 0; i < r.artists.length; i++) for (g = 0; g < r.artists[i].genres.length; g++) {
    var k = r.artists[i].genres[g]; counts[k] = (counts[k] || 0) + 1;
    if (!best || counts[k] > counts[best]) best = k;
  }
  var pop = 0; for (i = 0; i < r.tracks.length; i++) pop += r.tracks[i].popularity || 0;
  var parts = [];
  if (best) parts.push('Top genre: ' + best);
  if (r.tracks.length) parts.push('Mainstream score: ' + Math.round(pop / r.tracks.length) + '/100');
  var s = d.ranges.short_term, l = d.ranges.long_term;
  if (s && l && s.artists.length && l.artists.length) {
    var ids = {}; for (i = 0; i < l.artists.length; i++) ids[l.artists[i].id] = 1;
    var n = 0; for (i = 0; i < s.artists.length; i++) if (ids[s.artists[i].id]) n++;
    parts.push(n + ' of your 4-week artists are year-long favourites');
  }
  return parts.join(' · ');
}

function itemRow(rank, img, line1, line2) {
  var row = document.createElement('div'); row.className = 'sp-item';
  var rk = document.createElement('span'); rk.className = 'rank'; rk.textContent = rank; row.appendChild(rk);
  if (img) { var im = document.createElement('img'); im.className = 'sp-thumb'; im.loading = 'lazy'; im.alt = ''; im.src = img; row.appendChild(im); }
  else { var ph = document.createElement('span'); ph.className = 'sp-thumb'; row.appendChild(ph); }
  var who = document.createElement('div'); who.className = 'who';
  var b = document.createElement('b'); b.textContent = line1; who.appendChild(b);
  if (line2) { var s2 = document.createElement('span'); s2.textContent = line2; who.appendChild(s2); }
  row.appendChild(who);
  return row;
}

var SPOTIFY_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="12" fill="#1ED760"/><g stroke="#000" fill="none" stroke-linecap="round"><path d="M6.2 9.4c3.6-1.1 7.9-.7 10.9 1.1" stroke-width="1.9"/><path d="M6.7 12.5c3-.9 6.7-.5 9.3 1" stroke-width="1.6"/><path d="M7.2 15.4c2.4-.7 5.3-.4 7.4.8" stroke-width="1.3"/></g></svg>';

function renderTop() {
  var d = viewData; if (!d) return;
  $('spTop').hidden = false;
  $('spTopTitle').textContent = viewingImport
    ? ((d.user.name || 'A friend') + '’s top music (imported file)')
    : 'Your top music' + (d.user.name ? ' · ' + d.user.name : '');
  $('spMineBtn').hidden = !viewingImport || !myTop;
  $('spRefreshBtn').hidden = viewingImport;
  var segBtns = document.querySelectorAll('[data-spr]');
  for (var i = 0; i < segBtns.length; i++) segBtns[i].classList.toggle('on', segBtns[i].getAttribute('data-spr') === viewRange);
  var r = d.ranges[viewRange] || { artists: [], tracks: [] };
  var A = $('spArtists'), T = $('spTracks');
  A.innerHTML = ''; T.innerHTML = '';
  if (!r.artists.length && !r.tracks.length) A.appendChild(document.createTextNode('Nothing for this period.'));
  r.artists.slice(0, 10).forEach(function (a, n) { A.appendChild(itemRow(n + 1, a.image, a.name, a.genres.slice(0, 2).join(', '))); });
  r.tracks.slice(0, 10).forEach(function (t, n) { T.appendChild(itemRow(n + 1, t.image, t.name, t.artists.join(', ') + (t.album ? ' · ' + t.album : ''))); });
  $('spStats').textContent = topStats(d) + ' (' + RANGE_LABEL[viewRange] + ')';
  $('spAttrib').innerHTML = SPOTIFY_ICON + '<span>Data from Spotify</span>';
}

function downloadBlob(blob, name) {
  var a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}

function exportJson() {
  var d = viewData; if (!d) return;
  var copy = { app: d.app, kind: d.kind, version: d.version, exported: d.exported, user: d.user, ranges: d.ranges };
  var who = (d.user.name || 'me').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  downloadBlob(new Blob([JSON.stringify(copy, null, 1)], { type: 'application/json' }), 'spotify-top-' + who + '.json');
}

function importJson(file) {
  file.text().then(function (txt) {
    var d = null;
    try { d = JSON.parse(txt); } catch (e) {}
    if (!d || d.kind !== 'spotify-top' || d.version !== 1 || !d.ranges || typeof d.ranges !== 'object') {
      toast('Not a Remaster Lab top-music file.'); return;
    }
    d.user = d.user || {};
    RANGES.forEach(function (r) {
      var x = d.ranges[r] = d.ranges[r] || {};
      x.artists = Array.isArray(x.artists) ? x.artists.filter(function (a) { return a && typeof a.name === 'string'; }) : [];
      x.tracks = Array.isArray(x.tracks) ? x.tracks.filter(function (t) { return t && typeof t.name === 'string'; }) : [];
      x.artists.forEach(function (a) { a.genres = Array.isArray(a.genres) ? a.genres : []; });
      x.tracks.forEach(function (t) { t.artists = Array.isArray(t.artists) ? t.artists : []; });
    });
    viewingImport = true; viewData = d;
    renderTop();
    $('spTop').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, function () { toast('Could not read the file.'); });
}

/* ---- the share card: a 1080x1920 story image drawn on a canvas ---- */
function loadImg(url) {
  return new Promise(function (res) {
    if (!url) return res(null);
    var im = new Image(); im.crossOrigin = 'anonymous';
    var t = setTimeout(function () { res(null); }, 4000);
    im.onload = function () { clearTimeout(t); res(im); };
    im.onerror = function () { clearTimeout(t); res(null); };
    im.src = url;
  });
}

function drawCard(withImages) {
  var d = viewData, r = d.ranges[viewRange] || { artists: [], tracks: [] };
  var arts = r.artists.slice(0, 5), trks = r.tracks.slice(0, 5);
  var urls = arts.map(function (a) { return a.image; }).concat(trks.map(function (t) { return t.image; }));
  return Promise.all(withImages ? urls.map(loadImg) : urls.map(function () { return null; })).then(function (imgs) {
    var W = 1080, H = 1920, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    var g = cv.getContext('2d');
    g.fillStyle = '#111317'; g.fillRect(0, 0, W, H);
    g.fillStyle = '#f0a43a'; g.fillRect(0, 0, W, 14);
    var name = d.user.name ? d.user.name + '’s' : 'My';
    g.fillStyle = '#e9e7e2'; g.font = '700 72px "Chakra Petch", sans-serif';
    g.fillText(name + ' top artists & tracks', 70, 160);
    g.fillStyle = '#959ba7'; g.font = '500 40px "IBM Plex Sans", sans-serif';
    g.fillText(RANGE_LABEL[viewRange] + ' · ' + d.exported, 70, 225);
    function list(title, items, y0, line2) {
      g.fillStyle = '#f0a43a'; g.font = '600 34px "Chakra Petch", sans-serif';
      g.fillText(title.toUpperCase(), 70, y0);
      for (var i = 0; i < items.length; i++) {
        var y = y0 + 40 + i * 118, im = imgs[title === 'Top artists' ? i : 5 + i];
        g.fillStyle = '#5d6370'; g.font = '500 44px "IBM Plex Mono", monospace';
        g.fillText(String(i + 1), 70, y + 62);
        if (im) { try { g.drawImage(im, 130, y, 92, 92); } catch (e) {} }
        else { g.fillStyle = '#1f232b'; g.fillRect(130, y, 92, 92); }
        g.fillStyle = '#e9e7e2'; g.font = '600 42px "IBM Plex Sans", sans-serif';
        g.fillText(items[i].name.slice(0, 32), 250, y + 40);
        g.fillStyle = '#959ba7'; g.font = '400 30px "IBM Plex Sans", sans-serif';
        g.fillText(line2(items[i]).slice(0, 44), 250, y + 80);
      }
    }
    list('Top artists', arts, 330, function (a) { return a.genres.slice(0, 2).join(', '); });
    list('Top tracks', trks, 1030, function (t) { return t.artists.join(', '); });
    g.fillStyle = '#959ba7'; g.font = '400 32px "IBM Plex Sans", sans-serif';
    var stats = topStats(d); if (stats) g.fillText(stats.slice(0, 60), 70, 1740);
    // footer: the Remaster Lab bars, and the Spotify mark for attribution
    var bars = [[0, 40, 16], [26, 20, 56], [52, 0, 96], [78, 28, 40], [104, 36, 24]];
    g.fillStyle = '#f0a43a';
    bars.forEach(function (b) { g.fillRect(70 + b[0], 1800 + b[1] * 0.5, 14, b[2] * 0.6 + 20); });
    g.fillStyle = '#e9e7e2'; g.font = '600 36px "Chakra Petch", sans-serif';
    g.fillText('Remaster Lab', 210, 1850);
    g.fillStyle = '#1ED760'; g.beginPath(); g.arc(760, 1838, 26, 0, 7); g.fill();
    g.strokeStyle = '#000'; g.lineCap = 'round';
    [[13, 5.5], [10, 4.2], [7, 3.2]].forEach(function (s, i) {
      g.lineWidth = s[1]; g.beginPath();
      g.arc(760, 1838 + 14 + i * 2, s[0] + 14, -2.14, -1.0); g.stroke();
    });
    g.fillStyle = '#959ba7'; g.font = '500 32px "IBM Plex Sans", sans-serif';
    g.fillText('Data from Spotify', 800, 1850);
    return new Promise(function (res, rej) {
      try { cv.toBlob(function (b) { b ? res(b) : rej(new Error('no blob')); }, 'image/png'); }
      catch (e) { rej(e); }
    });
  });
}

function shareCard() {
  if (!viewData) return;
  drawCard(true).catch(function () { return drawCard(false); }) // tainted canvas: redraw without artwork
    .then(function (blob) {
      var who = (viewData.user.name || 'me').toLowerCase().replace(/[^a-z0-9]+/g, '-');
      downloadBlob(blob, 'top-music-' + who + '.png');
    }, function () { toast('Could not render the card in this browser.'); });
}

function topInit() {
  var segBtns = document.querySelectorAll('[data-spr]');
  for (var i = 0; i < segBtns.length; i++) segBtns[i].onclick = function () { viewRange = this.getAttribute('data-spr'); renderTop(); };
  $('spRefreshBtn').onclick = function () { apiGet('/me').then(function (me) { fetchTop(true, me.json || {}); }); };
  $('spMineBtn').onclick = function () { viewingImport = false; viewData = myTop; renderTop(); };
  $('spJsonBtn').onclick = exportJson;
  $('spCardBtn').onclick = shareCard;
  $('spImportIn').onchange = function () { if (this.files[0]) importJson(this.files[0]); this.value = ''; };
}

/* ---- Client ID setup (until the site ships with one baked in) ---- */
function setupOpen(show) { $('spSetup').hidden = !show; $('spSetupBtn').classList.toggle('on', show); }
function setupInit() {
  var inp = $('spClientIdIn');
  try { inp.value = localStorage.getItem(LS_CID) || ''; } catch (e) {}
  $('spRedirectUri').textContent = redirectUri();
  $('spSetupBtn').onclick = function () { setupOpen($('spSetup').hidden); };
  $('spSaveClientBtn').onclick = function () {
    var v = inp.value.trim();
    try { v ? localStorage.setItem(LS_CID, v) : localStorage.removeItem(LS_CID); } catch (e) {}
    toast(v ? 'Client ID saved in this browser.' : 'Client ID cleared.');
    setupOpen(false);
  };
  if (!clientId()) setupOpen(true); // nothing configured yet: show how to get going
}

$('spConnectBtn').onclick = connect;
$('spDisconnectBtn').onclick = disconnect;
setupInit();
topInit();
handleRedirect().then(refreshStatus);
})();
