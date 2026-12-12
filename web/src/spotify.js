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
var LS_TOK = 'rl-spotify-tokens', LS_CID = 'rl-spotify-client-id', SS_PKCE = 'rl-spotify-pkce';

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
  refreshStatus();
  toast('Spotify disconnected from this browser. To revoke the app fully: spotify.com → Account → Apps.');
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
handleRedirect().then(refreshStatus);
})();
