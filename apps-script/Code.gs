/**
 * জুতা মারো — Apps Script backend (free stack: GitHub Pages + Apps Script + Spreadsheet).
 *
 * One-time setup (after the main agent replaces ADMIN_PRESET_PASSWORD below):
 *   1. Bind this script to the spreadsheet (Extensions > Apps Script).
 *   2. Run setup() once from the editor and approve the permissions.
 *   3. Deploy as a Web App (execute as: Me, access: Anyone).
 *
 * API: doPost(e) takes a JSON body sent as text/plain and dispatches on
 * body.action; doGet(e) serves action=stats (the default). Every response is
 * JSON: {ok:true, ...} or {ok:false, error:'...'}.
 */

// Main agent replaces this preset with the real admin password before deploy.
// On first need its SHA-256 hash is stored in the settings sheet; the
// plaintext is never stored in the spreadsheet.
var ADMIN_PRESET_PASSWORD = 'CHANGE_ME';

// 'gobor' and 'jharu' are appended as the last columns so existing sheets
// migrate by simply gaining new header cells; old rows read blanks as 0.
var TARGETS_HEADERS = ['id', 'name', 'photo', 'shoe', 'egg', 'bottle', 'total', 'active', 'created_at', 'gobor', 'jharu'];
var PRESENCE_HEADERS = ['session_id', 'last_seen'];
var SETTINGS_HEADERS = ['key', 'value'];
var REQUESTS_HEADERS = ['id', 'created_at', 'name', 'reason', 'status'];

var WEAPONS = ['shoe', 'egg', 'bottle', 'gobor', 'jharu'];
var ONLINE_WINDOW_MS = 2 * 60 * 1000;      // seen within 2 minutes = online
var PRESENCE_PRUNE_MS = 10 * 60 * 1000;    // drop presence rows older than 10 minutes
var HIT_RATE_CAP = 300;                    // max accepted hits per minute per session
var HIT_ITEM_CAP = 300;                    // max count honoured from one batch item
var ADMIN_TOKEN_TTL_SECONDS = 6 * 60 * 60; // 6 hours (CacheService maximum)
var LOGIN_MAX_FAILURES = 10;               // failed logins allowed...
var LOGIN_LOCK_SECONDS = 10 * 60;          // ...per 10 minutes, then temporary lock
var REQUEST_RATE_CAP = 5;                  // max target requests per hour per session
var REQUEST_WINDOW_MS = 60 * 60 * 1000;    // 1 hour

// Small abusive-word filter for target names (Bengali script matched as
// substrings; Banglish/English matched as whole words to avoid false hits).
var ABUSIVE_SUBSTRINGS = [
  'খানকি', 'মাগী', 'মাগি', 'বেশ্যা', 'চুদ', 'চোদ', 'ভোদা', 'ধোন', 'গুদ',
  'হারামজাদা', 'শুয়োরের বাচ্চা', 'কুত্তার বাচ্চা'
];
var ABUSIVE_WORDS = [
  'fuck', 'fucking', 'fucker', 'motherfucker', 'shit', 'bitch', 'bastard',
  'asshole', 'khanki', 'magi', 'beshya', 'chuda', 'chudi', 'chod',
  'haramjada', 'haramzada'
];

/* ------------------------------------------------------------------ */
/* Entry points                                                        */
/* ------------------------------------------------------------------ */

function doGet(e) {
  try {
    var action = (e && e.parameter && e.parameter.action) || 'stats';
    if (action === 'stats') return jsonResponse_(handleStats_());
    return jsonResponse_({ ok: false, error: 'অজানা অনুরোধ।' });
  } catch (err) {
    return jsonResponse_(errorResult_(err));
  }
}

function doPost(e) {
  try {
    var raw = e && e.postData && e.postData.contents;
    if (!raw) throw userError_('খালি অনুরোধ পাঠানো হয়েছে।');
    var body;
    try {
      body = JSON.parse(raw);
    } catch (parseErr) {
      throw userError_('অনুরোধের তথ্য ঠিকমতো পড়া যায়নি।');
    }
    if (!body || typeof body !== 'object') throw userError_('অনুরোধের তথ্য ঠিক নয়।');

    switch (body.action) {
      case 'stats': return jsonResponse_(handleStats_());
      case 'heartbeat': return jsonResponse_(handleHeartbeat_(body));
      case 'hit': return jsonResponse_(handleHit_(body));
      case 'request_target': return jsonResponse_(handleRequestTarget_(body));
      case 'admin_login': return jsonResponse_(handleAdminLogin_(body));
      case 'admin_list': return jsonResponse_(handleAdminList_(body));
      case 'admin_add_target': return jsonResponse_(handleAdminAddTarget_(body));
      case 'admin_update_target': return jsonResponse_(handleAdminUpdateTarget_(body));
      case 'admin_reset': return jsonResponse_(handleAdminReset_(body));
      case 'admin_set_today': return jsonResponse_(handleAdminSetToday_(body));
      case 'admin_change_password': return jsonResponse_(handleAdminChangePassword_(body));
      case 'admin_requests': return jsonResponse_(handleAdminRequests_(body));
      case 'admin_request_done': return jsonResponse_(handleAdminRequestDone_(body));
      case 'admin_request_delete': return jsonResponse_(handleAdminRequestDelete_(body));
      default: return jsonResponse_({ ok: false, error: 'অজানা অনুরোধ।' });
    }
  } catch (err) {
    return jsonResponse_(errorResult_(err));
  }
}

/**
 * One-time setup: create the sheets, seed the placeholder targets and
 * initialise the admin password hash. Safe to run again (idempotent —
 * it never overwrites existing targets or a changed admin password).
 */
function setup() {
  var sheets = ensureSheets_();
  var seeded = seedTargets();
  ensureAdminHash_(sheets.settings);
  if (getSetting_(sheets.settings, 'today_target_id') === null) {
    setSetting_(sheets.settings, 'today_target_id', '');
  }
  var summary = {
    seeded: seeded,
    targets: readTargetRows_(sheets.targets).filter(isTargetRow_).length,
    admin_hash_initialized: true
  };
  Logger.log('জুতা মারো setup সম্পন্ন: ' + JSON.stringify(summary));
  return summary;
}

/**
 * Insert the 4 cartoon placeholder targets, but only when the targets
 * sheet has no data rows yet. Returns how many rows were inserted.
 */
function seedTargets() {
  var sheets = ensureSheets_();
  if (readTargetRows_(sheets.targets).some(isTargetRow_)) return 0;
  var now = new Date().toISOString();
  var seeds = [
    ['kaka', 'দুর্নীতিবাজ কাকা'],
    ['mama', 'ঘুষখোর মামা'],
    ['neta', 'মিথ্যাবাদী নেতা'],
    ['sardar', 'সিন্ডিকেট সর্দার']
  ];
  var rows = seeds.map(function (seed) {
    return [seed[0], seed[1], '', 0, 0, 0, 0, true, now, 0, 0];
  });
  sheets.targets.getRange(2, 1, rows.length, TARGETS_HEADERS.length).setValues(rows);
  return rows.length;
}

/* ------------------------------------------------------------------ */
/* Public actions                                                      */
/* ------------------------------------------------------------------ */

function handleStats_() {
  var sheets = ensureSheets_();
  var targets = readTargetRows_(sheets.targets).filter(isTargetRow_).map(rowToTarget_);
  var active = targets.filter(function (t) { return t.active; });

  var leaderboard = active.slice().sort(function (a, b) {
    if (b.total !== a.total) return b.total - a.total;
    return String(a.id) < String(b.id) ? -1 : 1;
  }).slice(0, 10).map(function (t) {
    return {
      id: t.id, name: t.name, photo: t.photo,
      shoe: t.shoe, egg: t.egg, bottle: t.bottle, gobor: t.gobor, jharu: t.jharu, total: t.total
    };
  });

  var total = active.reduce(function (sum, t) { return sum + t.total; }, 0);
  var todayId = getSetting_(sheets.settings, 'today_target_id') || '';
  var todayIsActive = active.some(function (t) { return t.id === todayId; });

  return {
    ok: true,
    online: countOnline_(sheets.presence, Date.now()),
    total: total,
    leaderboard: leaderboard,
    targets: active,
    today_target_id: todayIsActive ? todayId : ''
  };
}

function handleHeartbeat_(body) {
  var session = validateSession_(body.session);
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw userError_('সার্ভার ব্যস্ত, একটু পরে আবার চেষ্টা করুন।');
  try {
    var sheets = ensureSheets_();
    var now = Date.now();
    var rows = readDataRows_(sheets.presence, PRESENCE_HEADERS.length); // [session_id, last_seen]
    var kept = [];
    var found = false;
    var hasOld = false;
    rows.forEach(function (row) {
      var id = String(row[0] || '');
      if (!id) return;
      var seen = parseTimeMs_(row[1]);
      if (id === session) {
        found = true;
        kept.push([id, now]);
      } else if (now - seen > PRESENCE_PRUNE_MS) {
        hasOld = true; // prune opportunistically below
      } else {
        kept.push([id, seen]);
      }
    });
    if (!found) kept.push([session, now]);

    if (hasOld) {
      // Rewrite without the stale rows (only when there is something to drop,
      // so ordinary heartbeats stay a single-cell write).
      rewriteSheet_(sheets.presence, PRESENCE_HEADERS, kept);
    } else if (found) {
      var rowIndex = -1;
      for (var i = 0; i < rows.length; i++) {
        if (String(rows[i][0] || '') === session) { rowIndex = i; break; }
      }
      sheets.presence.getRange(rowIndex + 2, 2).setValue(now);
    } else {
      sheets.presence.appendRow([session, now]);
    }

    var online = kept.filter(function (row) {
      return now - row[1] <= ONLINE_WINDOW_MS;
    }).length;
    return { ok: true, online: online };
  } finally {
    lock.releaseLock();
  }
}

function handleHit_(body) {
  var session = validateSession_(body.session);
  if (!Array.isArray(body.hits)) throw userError_('মারের তথ্য ঠিক নয়।');

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw userError_('সার্ভার ব্যস্ত, একটু পরে আবার চেষ্টা করুন।');
  try {
    var sheets = ensureSheets_();
    var rows = readTargetRows_(sheets.targets);
    var byId = {};
    rows.forEach(function (row, index) {
      if (isTargetRow_(row)) byId[String(row[0])] = { row: row, index: index };
    });

    var quota = remainingHitQuota_(session);
    var accepted = 0;
    var additions = {}; // target_id -> {shoe, egg, bottle, gobor, jharu}

    body.hits.forEach(function (item) {
      if (quota <= 0 || !item || typeof item !== 'object') return;
      var entry = byId[String(item.target_id || '')];
      if (!entry) return;                              // unknown target: ignore
      if (!parseActive_(entry.row[7])) return;         // inactive target: ignore
      if (WEAPONS.indexOf(item.weapon) === -1) return; // unknown weapon: ignore
      var count = item.count;
      if (typeof count !== 'number' || !isFinite(count) ||
          Math.floor(count) !== count || count <= 0) return; // must be integer > 0
      var take = Math.min(count, HIT_ITEM_CAP, quota);
      if (take <= 0) return;
      var id = String(entry.row[0]);
      if (!additions[id]) additions[id] = { shoe: 0, egg: 0, bottle: 0, gobor: 0, jharu: 0 };
      additions[id][item.weapon] += take;
      accepted += take;
      quota -= take;
    });

    Object.keys(additions).forEach(function (id) {
      var entry = byId[id];
      var row = entry.row.slice();
      row[3] = parseCount_(row[3]) + additions[id].shoe;
      row[4] = parseCount_(row[4]) + additions[id].egg;
      row[5] = parseCount_(row[5]) + additions[id].bottle;
      row[9] = parseCount_(row[9]) + additions[id].gobor;
      row[10] = parseCount_(row[10]) + additions[id].jharu;
      row[6] = row[3] + row[4] + row[5] + row[9] + row[10];
      row[7] = parseActive_(row[7]);
      sheets.targets.getRange(entry.index + 2, 1, 1, TARGETS_HEADERS.length)
        .setValues([normalizeTargetRow_(row)]);
    });

    if (accepted > 0) recordHitQuotaUse_(session, accepted);
    return { ok: true, accepted: accepted };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Public: a visitor asks for someone's photo to be added as a target.
 * Stored in the requests sheet for the owner to review in superadmin.
 */
function handleRequestTarget_(body) {
  var session = validateSession_(body.session);
  var name = validateName_(body.name, 'নাম');
  var reason = validateReason_(body.reason);

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw userError_('সার্ভার ব্যস্ত, একটু পরে আবার চেষ্টা করুন।');
  try {
    if (!consumeRequestQuota_(session)) {
      throw userError_('অনেকগুলো রিকোয়েস্ট পাঠানো হয়ে গেছে। একটু পরে আবার চেষ্টা করুন।');
    }
    var sheets = ensureSheets_();
    var id = 'req-' + Utilities.getUuid().replace(/-/g, '').substring(0, 12);
    sheets.requests.appendRow([id, new Date().toISOString(), name, reason, 'new']);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

/* ------------------------------------------------------------------ */
/* Admin actions                                                       */
/* ------------------------------------------------------------------ */

function handleAdminLogin_(body) {
  var cache = CacheService.getScriptCache();
  var failures = parseInt(cache.get('admin_login_failures') || '0', 10) || 0;
  if (failures >= LOGIN_MAX_FAILURES) {
    throw userError_('অনেকবার ভুল পাসওয়ার্ড দেওয়া হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।');
  }

  var sheets = ensureSheets_();
  var storedHash = ensureAdminHash_(sheets.settings);
  var password = typeof body.password === 'string' ? body.password : '';
  if (!password || hashPassword_(password) !== storedHash) {
    cache.put('admin_login_failures', String(failures + 1), LOGIN_LOCK_SECONDS);
    throw userError_('পাসওয়ার্ড ভুল হয়েছে।');
  }

  cache.remove('admin_login_failures');
  var token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  cache.put('admin_token_' + token, '1', ADMIN_TOKEN_TTL_SECONDS);
  return { ok: true, token: token };
}

function handleAdminList_(body) {
  requireAdmin_(body.token);
  var sheets = ensureSheets_();
  return {
    ok: true,
    targets: readTargetRows_(sheets.targets).filter(isTargetRow_).map(rowToTarget_),
    today_target_id: getSetting_(sheets.settings, 'today_target_id') || '',
    pending_requests: countPendingRequests_(sheets.requests)
  };
}

function handleAdminAddTarget_(body) {
  requireAdmin_(body.token);
  var name = validateName_(body.name);
  var photo = validatePhoto_(body.photo === undefined || body.photo === null ? '' : body.photo);

  var sheets = ensureSheets_();
  var rows = readTargetRows_(sheets.targets);
  var existingIds = {};
  rows.forEach(function (row) { existingIds[String(row[0])] = true; });
  var id = generateTargetId_(name, existingIds);

  var row = [id, name, photo, 0, 0, 0, 0, true, new Date().toISOString(), 0, 0];
  sheets.targets.appendRow(row);
  return { ok: true, target: rowToTarget_(row) };
}

function handleAdminUpdateTarget_(body) {
  requireAdmin_(body.token);
  var sheets = ensureSheets_();
  var rows = readTargetRows_(sheets.targets);
  var index = findTargetIndex_(rows, body.id);
  if (index === -1) throw userError_('এই টার্গেটটি পাওয়া যায়নি।');

  var row = normalizeTargetRow_(rows[index].slice());
  if (Object.prototype.hasOwnProperty.call(body, 'name') && body.name !== undefined) {
    row[1] = validateName_(body.name);
  }
  if (Object.prototype.hasOwnProperty.call(body, 'photo') && body.photo !== undefined) {
    row[2] = validatePhoto_(body.photo === null ? '' : body.photo);
  }
  if (Object.prototype.hasOwnProperty.call(body, 'active') && body.active !== undefined) {
    row[7] = validateActive_(body.active);
  }
  row[6] = parseCount_(row[3]) + parseCount_(row[4]) + parseCount_(row[5]) + parseCount_(row[9]) + parseCount_(row[10]);
  sheets.targets.getRange(index + 2, 1, 1, TARGETS_HEADERS.length).setValues([row]);
  return { ok: true, target: rowToTarget_(row) };
}

function handleAdminReset_(body) {
  requireAdmin_(body.token);
  var sheets = ensureSheets_();
  var rows = readTargetRows_(sheets.targets);
  var id = body.id === undefined || body.id === null ? '' : String(body.id);

  if (id === '') {
    if (rows.length > 0) {
      var cleared = rows.map(function (row) {
        if (!isTargetRow_(row)) return row.slice();
        var next = normalizeTargetRow_(row.slice());
        next[3] = 0; next[4] = 0; next[5] = 0; next[6] = 0; next[9] = 0; next[10] = 0;
        return next;
      });
      sheets.targets.getRange(2, 1, cleared.length, TARGETS_HEADERS.length)
        .setValues(cleared);
    }
    return { ok: true };
  }

  var index = findTargetIndex_(rows, id);
  if (index === -1) throw userError_('এই টার্গেটটি পাওয়া যায়নি।');
  var row = normalizeTargetRow_(rows[index].slice());
  row[3] = 0; row[4] = 0; row[5] = 0; row[6] = 0; row[9] = 0; row[10] = 0;
  sheets.targets.getRange(index + 2, 1, 1, TARGETS_HEADERS.length).setValues([row]);
  return { ok: true };
}

function handleAdminSetToday_(body) {
  requireAdmin_(body.token);
  var sheets = ensureSheets_();
  var id = body.id === undefined || body.id === null ? '' : String(body.id);
  if (id !== '') {
    var rows = readTargetRows_(sheets.targets);
    if (findTargetIndex_(rows, id) === -1) throw userError_('এই টার্গেটটি পাওয়া যায়নি।');
  }
  setSetting_(sheets.settings, 'today_target_id', id);
  return { ok: true, today_target_id: id };
}

function handleAdminChangePassword_(body) {
  requireAdmin_(body.token);
  var sheets = ensureSheets_();
  var storedHash = ensureAdminHash_(sheets.settings);
  var oldPassword = typeof body.old_password === 'string' ? body.old_password : '';
  if (!oldPassword || hashPassword_(oldPassword) !== storedHash) {
    throw userError_('পুরোনো পাসওয়ার্ড ভুল হয়েছে।');
  }
  var newPassword = typeof body.new_password === 'string' ? body.new_password : '';
  if (newPassword.length < 6) {
    throw userError_('নতুন পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে।');
  }
  setSetting_(sheets.settings, 'admin_hash', hashPassword_(newPassword));
  return { ok: true };
}

function handleAdminRequests_(body) {
  requireAdmin_(body.token);
  var sheets = ensureSheets_();
  var rows = readDataRows_(sheets.requests, REQUESTS_HEADERS.length)
    .filter(isRequestRow_);
  var requests = rows.slice().reverse().slice(0, 200).map(rowToRequest_);
  return {
    ok: true,
    requests: requests,
    pending_requests: countPendingRequests_(sheets.requests)
  };
}

function handleAdminRequestDone_(body) {
  requireAdmin_(body.token);
  var sheets = ensureSheets_();
  var rows = readDataRows_(sheets.requests, REQUESTS_HEADERS.length);
  var index = findRequestIndex_(rows, body.id);
  if (index === -1) throw userError_('এই রিকোয়েস্টটি পাওয়া যায়নি।');
  sheets.requests.getRange(index + 2, 5).setValue('done');
  return { ok: true, pending_requests: countPendingRequests_(sheets.requests) };
}

function handleAdminRequestDelete_(body) {
  requireAdmin_(body.token);
  var sheets = ensureSheets_();
  var rows = readDataRows_(sheets.requests, REQUESTS_HEADERS.length);
  var index = findRequestIndex_(rows, body.id);
  if (index === -1) throw userError_('এই রিকোয়েস্টটি পাওয়া যায়নি।');
  sheets.requests.deleteRow(index + 2);
  return { ok: true, pending_requests: countPendingRequests_(sheets.requests) };
}

function isRequestRow_(row) {
  return !!row && String(row[0] || '') !== '';
}

function findRequestIndex_(rows, id) {
  var wanted = String(id || '');
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0]) === wanted) return i;
  }
  return -1;
}

function rowToRequest_(row) {
  return {
    id: String(row[0]),
    created_at: row[1] instanceof Date ? row[1].toISOString() : String(row[1] || ''),
    name: String(row[2] || ''),
    reason: String(row[3] || ''),
    status: String(row[4] || 'new') === 'done' ? 'done' : 'new'
  };
}

function countPendingRequests_(requestsSheet) {
  return readDataRows_(requestsSheet, REQUESTS_HEADERS.length).filter(function (row) {
    return isRequestRow_(row) && String(row[4] || 'new') !== 'done';
  }).length;
}

/* ------------------------------------------------------------------ */
/* Auth / rate-limit helpers                                           */
/* ------------------------------------------------------------------ */

function requireAdmin_(token) {
  if (typeof token !== 'string' || !token ||
      CacheService.getScriptCache().get('admin_token_' + token) !== '1') {
    throw userError_('অ্যাডমিন লগইন করা নেই বা সেশন শেষ হয়ে গেছে। আবার লগইন করুন।');
  }
}

function ensureAdminHash_(settingsSheet) {
  var hash = getSetting_(settingsSheet, 'admin_hash');
  if (!hash) {
    hash = hashPassword_(ADMIN_PRESET_PASSWORD);
    setSetting_(settingsSheet, 'admin_hash', hash);
  }
  return hash;
}

function hashPassword_(password) {
  var bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(password),
    Utilities.Charset.UTF_8
  );
  return bytes.map(function (b) {
    var hex = (b < 0 ? b + 256 : b).toString(16);
    return hex.length === 1 ? '0' + hex : hex;
  }).join('');
}

// Fixed 60-second window per session, tracked in CacheService.
function hitRateState_(session) {
  var key = 'hit_rate_' + hashPassword_(session).substring(0, 32);
  var raw = CacheService.getScriptCache().get(key);
  var now = Date.now();
  if (raw) {
    try {
      var state = JSON.parse(raw);
      if (state && now - state.start < 60 * 1000) {
        return { key: key, start: state.start, count: state.count || 0 };
      }
    } catch (err) { /* fall through to a fresh window */ }
  }
  return { key: key, start: now, count: 0 };
}

function remainingHitQuota_(session) {
  var state = hitRateState_(session);
  return Math.max(0, HIT_RATE_CAP - state.count);
}

function recordHitQuotaUse_(session, accepted) {
  var state = hitRateState_(session);
  state.count += accepted;
  // TTL a little past the window; the stored start time decides expiry.
  CacheService.getScriptCache().put(state.key, JSON.stringify(state), 120);
}

// Fixed 1-hour window per session, tracked in CacheService. Returns false
// (without consuming) when the session has already used its quota.
function consumeRequestQuota_(session) {
  var key = 'req_rate_' + hashPassword_(session).substring(0, 32);
  var cache = CacheService.getScriptCache();
  var now = Date.now();
  var state = { start: now, count: 0 };
  var raw = cache.get(key);
  if (raw) {
    try {
      var parsed = JSON.parse(raw);
      if (parsed && now - parsed.start < REQUEST_WINDOW_MS) {
        state = { start: parsed.start, count: parsed.count || 0 };
      }
    } catch (err) { /* fall through to a fresh window */ }
  }
  if (state.count >= REQUEST_RATE_CAP) return false;
  state.count += 1;
  // CacheService TTL max is 6 hours; the stored start decides expiry.
  cache.put(key, JSON.stringify(state), 3600 + 120);
  return true;
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

function validateSession_(session) {
  if (typeof session !== 'string' || !session.trim() || session.length > 128) {
    throw userError_('সেশন ঠিক নয়, পেজটি আবার লোড করুন।');
  }
  return session.trim();
}

function validateName_(name, label) {
  var what = label || 'টার্গেটের নাম';
  if (typeof name !== 'string' || !name.trim()) throw userError_(what + ' দিন।');
  var trimmed = name.trim();
  if (trimmed.length > 60) {
    throw userError_('নাম ৬০ অক্ষরের মধ্যে হতে হবে।');
  }
  if (containsAbusiveWord_(trimmed)) {
    throw userError_('এই নামটি ব্যবহার করা যাবে না, অন্য নাম দিন।');
  }
  return trimmed;
}

function validateReason_(reason) {
  if (reason === undefined || reason === null) return '';
  if (typeof reason !== 'string') throw userError_('কারণ ঠিকমতো লিখুন।');
  var trimmed = reason.trim();
  if (trimmed.length > 120) {
    throw userError_('কারণ ১২০ অক্ষরের মধ্যে লিখুন।');
  }
  if (trimmed && containsAbusiveWord_(trimmed)) {
    throw userError_('এই লেখাটি ব্যবহার করা যাবে না, ভদ্রভাবে লিখুন।');
  }
  return trimmed;
}

function containsAbusiveWord_(name) {
  var lower = name.toLowerCase();
  for (var i = 0; i < ABUSIVE_SUBSTRINGS.length; i++) {
    if (lower.indexOf(ABUSIVE_SUBSTRINGS[i]) !== -1) return true;
  }
  var words = lower.split(/[^a-z0-9]+/);
  for (var j = 0; j < words.length; j++) {
    if (ABUSIVE_WORDS.indexOf(words[j]) !== -1) return true;
  }
  return false;
}

function validatePhoto_(photo) {
  if (typeof photo !== 'string') throw userError_('ছবির তথ্য ঠিক নয়।');
  if (photo === '') return '';
  if (photo.indexOf('data:image/jpeg;base64,') === 0) {
    if (photo.length > 45000 ||
        !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(photo)) {
      throw userError_('ছবিটি ঠিক নয় বা অনেক বড়। ছোট JPEG ছবি দিন।');
    }
    return photo;
  }
  if (photo.length > 500 || !/^https:\/\/[^\s"'<>]+$/.test(photo)) {
    throw userError_('ছবির লিংক ঠিক নয়। https:// দিয়ে শুরু হওয়া লিংক দিন।');
  }
  return photo;
}

function validateActive_(active) {
  if (active === true || active === 'true' || active === 1) return true;
  if (active === false || active === 'false' || active === 0) return false;
  throw userError_('সক্রিয়/নিষ্ক্রিয় তথ্য ঠিক নয়।');
}

function generateTargetId_(name, existingIds) {
  var slug = name.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 24)
    .replace(/-+$/g, '');
  if (!slug) slug = 'target';
  for (var attempt = 0; attempt < 20; attempt++) {
    var suffix = Utilities.getUuid().replace(/-/g, '').substring(0, 6);
    var id = slug + '-' + suffix;
    if (!existingIds[id]) return id;
  }
  return slug + '-' + Utilities.getUuid().replace(/-/g, '').substring(0, 12);
}

/* ------------------------------------------------------------------ */
/* Sheet helpers                                                       */
/* ------------------------------------------------------------------ */

function ensureSheets_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var targetsSheet = ensureSheet_(ss, 'targets', TARGETS_HEADERS);
  migrateTargetsSheet_(targetsSheet);
  return {
    spreadsheet: ss,
    targets: targetsSheet,
    presence: ensureSheet_(ss, 'presence', PRESENCE_HEADERS),
    settings: ensureSheet_(ss, 'settings', SETTINGS_HEADERS),
    requests: ensureSheet_(ss, 'requests', REQUESTS_HEADERS)
  };
}

// Existing deployments may have a 9- or 10-column targets sheet (no gobor
// and/or no jharu). Add any missing header cells; existing rows keep their
// data and read the new columns as 0.
function migrateTargetsSheet_(sheet) {
  if (sheet.getLastRow() === 0) return;
  var header = sheet.getRange(1, 1, 1, TARGETS_HEADERS.length).getValues()[0];
  for (var i = 0; i < TARGETS_HEADERS.length; i++) {
    if (String(header[i] || '') !== TARGETS_HEADERS[i]) {
      sheet.getRange(1, i + 1).setValue(TARGETS_HEADERS[i]);
    }
  }
}

function ensureSheet_(ss, name, headers) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  return sheet;
}

// Rows are returned unfiltered so array index + 2 is always the sheet row.
function readDataRows_(sheet, width) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  return sheet.getRange(2, 1, lastRow - 1, width).getValues();
}

function readTargetRows_(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  return sheet.getRange(2, 1, lastRow - 1, TARGETS_HEADERS.length).getValues();
}

function rewriteSheet_(sheet, headers, rows) {
  sheet.clearContents();
  var all = [headers].concat(rows);
  sheet.getRange(1, 1, all.length, headers.length).setValues(all);
}

function getSetting_(settingsSheet, key) {
  var rows = readDataRows_(settingsSheet, SETTINGS_HEADERS.length);
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0]) === key) return rows[i][1] === null || rows[i][1] === undefined ? '' : String(rows[i][1]);
  }
  return null;
}

function setSetting_(settingsSheet, key, value) {
  var rows = readDataRows_(settingsSheet, SETTINGS_HEADERS.length);
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0]) === key) {
      settingsSheet.getRange(i + 2, 2).setValue(value);
      return;
    }
  }
  settingsSheet.appendRow([key, value]);
}

function countOnline_(presenceSheet, now) {
  return readDataRows_(presenceSheet, PRESENCE_HEADERS.length).filter(function (row) {
    return String(row[0] || '') !== '' && now - parseTimeMs_(row[1]) <= ONLINE_WINDOW_MS;
  }).length;
}

function isTargetRow_(row) {
  return !!row && String(row[0] || '') !== '';
}

function findTargetIndex_(rows, id) {
  var wanted = String(id || '');
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0]) === wanted) return i;
  }
  return -1;
}

function rowToTarget_(row) {
  var shoe = parseCount_(row[3]);
  var egg = parseCount_(row[4]);
  var bottle = parseCount_(row[5]);
  var gobor = parseCount_(row[9]);
  var jharu = parseCount_(row[10]);
  return {
    id: String(row[0]),
    name: String(row[1] || ''),
    photo: String(row[2] || ''),
    shoe: shoe,
    egg: egg,
    bottle: bottle,
    gobor: gobor,
    jharu: jharu,
    total: shoe + egg + bottle + gobor + jharu,
    active: parseActive_(row[7])
  };
}

function normalizeTargetRow_(row) {
  var shoe = parseCount_(row[3]);
  var egg = parseCount_(row[4]);
  var bottle = parseCount_(row[5]);
  var gobor = parseCount_(row[9]);
  var jharu = parseCount_(row[10]);
  return [
    String(row[0]),
    String(row[1] || ''),
    String(row[2] || ''),
    shoe, egg, bottle,
    shoe + egg + bottle + gobor + jharu,
    parseActive_(row[7]),
    row[8] || new Date().toISOString(),
    gobor,
    jharu
  ];
}

function parseCount_(value) {
  var n = Math.floor(Number(value));
  return isFinite(n) && n > 0 ? n : 0;
}

function parseActive_(value) {
  return value === true || value === 'TRUE' || value === 'true' || value === 1 || value === '1';
}

function parseTimeMs_(value) {
  if (value instanceof Date) return value.getTime();
  var n = Number(value);
  if (isFinite(n) && n > 0) return n;
  var parsed = Date.parse(String(value || ''));
  return isFinite(parsed) ? parsed : 0;
}

/* ------------------------------------------------------------------ */
/* Response helpers                                                    */
/* ------------------------------------------------------------------ */

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function userError_(message) {
  var err = new Error(message);
  err.userFacing = true;
  return err;
}

function errorResult_(err) {
  if (err && err.userFacing) return { ok: false, error: err.message };
  Logger.log('জুতা মারো backend error: ' + (err && err.stack ? err.stack : err));
  return { ok: false, error: 'কিছু একটা ভুল হয়েছে, আবার চেষ্টা করুন।' };
}
