const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Pool } = require('pg');
const url = require('url');

const PORT = Number(process.env.PORT || 10000);
const ADMIN_PIN = String(process.env.ADMIN_PIN || '7788').trim();
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const PLATFORM_HINT = String(
  process.env.RAILWAY_ENVIRONMENT ? 'railway'
    : process.env.KOYEB_APP_NAME ? 'koyeb'
    : process.env.RENDER ? 'render'
    : 'vps'
);
const PIN_SALT = 'RL_GNGTEC_ROLE_V2#';

const TACTICAL_CALLSIGNS = [
  'Arif', 'Tanvir', 'Shakib', 'Mehedi', 'Naim', 'Rakib', 'Siam', 'Mahmud',
  'Foysal', 'Hasan', 'Imran', 'Rafi', 'Farhan', 'Ashik', 'Sajib', 'Nabil',
  'Fahim', 'Jubayer', 'Tariq', 'Maruf', 'Sohel', 'Rohan', 'Saiful', 'Nayeem',
  'Kamrul', 'Tanjim', 'Sumon', 'Shuvo', 'Tahmid', 'Sajjad', 'Touhid', 'Tamim',
  'Mustafiz', 'Ripon', 'Mizan', 'Rubel', 'Sabbir', 'Alamin', 'Habib', 'Jahid'
];
const TACTICAL_CALLSIGN_REGEX = /^[A-Za-z][A-Za-z0-9 _-]{1,23}$/;
const LEGACY_NATO_CALLSIGN_REGEX = /^(Alpha|Bravo|Charlie|Delta|Echo|Foxtrot|Golf|Hotel|India|Kilo|Lima|Mike|Oscar|Papa|Romeo|Sierra|Tango|Victor|Whiskey|Yankee|Zulu|Falcon|Eagle|Viper|Ranger|Hawk|Cobra|Titan|Ghost|Spark|Apex|Nova)-\d{3,5}$/i;

function isValidTacticalCallsign(cs) {
  const trimmed = String(cs || '').trim();
  if (!trimmed || trimmed.length < 2 || trimmed.length > 24) return false;
  const lower = trimmed.toLowerCase();
  if (lower === 'admin' || lower === 'moderator') return false;
  return TACTICAL_CALLSIGN_REGEX.test(trimmed);
}

function isLegacyNatoCallsign(cs) {
  return LEGACY_NATO_CALLSIGN_REGEX.test(String(cs || '').trim());
}

function computeTacticalCallsign(hwId, attempt = 0) {
  let num = 0n;
  try {
    num = BigInt(String(hwId || '0').replace(/[^0-9]/g, '') || '0');
  } catch (_) {
    num = 0n;
  }
  if (num <= 0n && attempt === 0) return 'Arif-101';
  const prefixCount = BigInt(TACTICAL_CALLSIGNS.length);
  const safeAttempt = BigInt(Math.max(0, Number(attempt) || 0));
  if (safeAttempt < 36000n) {
    const shifted = num + safeAttempt * 7919n;
    const wIdx = Number(shifted % prefixCount);
    const unit = 100 + Number((shifted / prefixCount) % 900n);
    return `${TACTICAL_CALLSIGNS[wIdx]}-${unit}`;
  }
  const extraOffset = safeAttempt - 36000n;
  const shifted = num + extraOffset * 7919n;
  const wIdx = Number(shifted % prefixCount);
  const unit = 1000 + Number((shifted / prefixCount) % 9000n);
  return `${TACTICAL_CALLSIGNS[wIdx]}-${unit}`;
}

function hashRolePin(pin) {
  const clean = String(pin || '').trim();
  if (!clean) return '';
  return crypto.createHash('sha256').update(`${PIN_SALT}${clean}`).digest('hex');
}

function normalizeUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed) && !/^wss?:\/\//i.test(trimmed)) return '';
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function detectPlatform(rawUrl) {
  const lower = String(rawUrl || '').toLowerCase();
  if (lower.includes('onrender.com')) return 'render';
  if (lower.includes('railway.app')) return 'railway';
  if (lower.includes('koyeb.app')) return 'koyeb';
  return 'vps';
}

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Pin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

function buildPgPool(rawUrl) {
  if (!rawUrl) return null;
  let cleaned = rawUrl;
  try {
    const u = new URL(rawUrl);
    u.searchParams.delete('channel_binding');
    if (u.searchParams.get('sslmode') === 'require') {
      u.searchParams.delete('sslmode');
    }
    cleaned = u.toString();
  } catch (_) {}
  return new Pool({
    connectionString: cleaned,
    ssl: { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30000,
  });
}

const pool = buildPgPool(DATABASE_URL);

const memoryUsers = new Map();
const memoryRoles = new Map(); // id -> roleObj
let nextMemoryRoleId = 1;
const memoryServers = [
  {
    id: 1,
    url: 'https://radiolink-c5fe.onrender.com/',
    platform_type: 'render',
    label: 'Primary Relay',
    priority: 1,
    is_active: true
  }
];

let memoryConfig = {
  min_version_code: 1,
  latest_version_code: 6,
  latest_version_name: '2.5.0',
  force_update: false,
  block_offline_after_notice: true,
  apk_download_url: '',
  title_bn: 'নতুন আপডেট এসেছে! (Update Available)',
  message_bn: 'নতুন ফিচার এবং বাগ ফিক্স পেতে এখনই আপডেট করে নিন।',
  primary_relay_url: 'https://radiolink-c5fe.onrender.com/',
  backup_relay_urls: [],
  banned_hardware_ids: [],
  role_overrides: {},
  callsign_overrides: {},
  neon_db_connected: Boolean(pool),
  system_shutdown: false,
  shutdown_message_bn: 'জরুরি রক্ষণাবেক্ষণের জন্য রেডিওলিংক সার্ভিস সাময়িকভাবে বন্ধ রাখা হয়েছে।',
  radio_default_ad_url: '',
  radio_default_ad_text: 'আপনি শুনছেন রেডিওলিংক। বর্তমান অনুষ্ঠান শেষ হয়েছে, পরবর্তী শো শুরু না হওয়া পর্যন্ত সাথেই থাকুন!'
};

let memoryRadioListenerStats = {
  total: 0,
  peak_total: 0,
  by_target: {},
  peaks: {}
};

let cachedBannedHardwareIds = new Set();
function refreshCachedBannedHardwareIds(list) {
  const next = new Set();
  if (Array.isArray(list)) {
    for (const item of list) {
      const clean = String(item || '').trim();
      if (clean) next.add(clean);
    }
  }
  cachedBannedHardwareIds = next;
}

let memoryFmStations = [
  { id: 1, name: 'Bangladesh Betar (বাংলাদেশ বেতার)', frequency: '100.0 FM', city: 'Dhaka', category: 'News & National', stream_url: 'http://stream.radio.gov.bd:8000/betardhaka', is_active: true, sort_order: 1 },
  { id: 2, name: 'Radio Today (রেডিও টুডে)', frequency: '89.6 FM', city: 'Dhaka', category: 'Music & News', stream_url: 'https://stream.radiotodaybd.fm/radiotoday', is_active: true, sort_order: 2 },
  { id: 3, name: 'Radio Foorti (রেডিও ফূর্তি)', frequency: '88.0 FM', city: 'Dhaka', category: 'Hits & Youth', stream_url: 'https://stream.radiofoorti.fm/foorti', is_active: true, sort_order: 3 },
  { id: 4, name: 'Dhaka FM (ঢাকা এফএম)', frequency: '90.4 FM', city: 'Dhaka', category: 'Music & Talk', stream_url: 'https://stream.dhakafm904.com/dhakafm', is_active: true, sort_order: 4 },
  { id: 5, name: 'Shadhin FM (স্বাধীন এফএম)', frequency: '92.4 FM', city: 'Dhaka', category: 'Bangla Music', stream_url: 'https://stream.shadhin.fm/live', is_active: true, sort_order: 5 },
  { id: 6, name: 'Jago FM (জাগো এফএম)', frequency: '94.4 FM', city: 'Dhaka', category: 'Youth & Hits', stream_url: 'https://streaming.jagofm.com/jagofm', is_active: true, sort_order: 6 },
  { id: 7, name: 'Peoples Radio (পিপলস রেডিও)', frequency: '91.6 FM', city: 'Dhaka', category: 'Talk & Music', stream_url: 'https://stream.peoplesradio.fm/live', is_active: true, sort_order: 7 },
  { id: 8, name: 'Radio Bhumi (রেডিও ভূমি)', frequency: '92.8 FM', city: 'Dhaka', category: 'Folk & News', stream_url: 'https://stream.radiobhumi.fm/live', is_active: true, sort_order: 8 }
];
let memoryCustomChannels = [
  { id: 1, name: 'RadioLink Hit Studio', frequency_tag: 'CH-101.8 RL', category: 'Music & Show', description: 'রেডিওলিংক অফিসিয়াল মিউজিক ও লাইভ শো চ্যানেল', live_stream_url: '', stream_started_at_ms: Date.now(), loop_queue: true, auto_ad_enabled: true, ad_announce_bn: 'আপনি শুনছেন রেডিওলিংক স্টুডিও। সাথেই থাকুন!', is_active: true, sort_order: 1 }
];
let memoryRadioPrograms = [];
const memoryRadioMedia = new Map();
let nextMemoryFmId = 9;
let nextMemoryChannelId = 2;
let nextMemoryProgramId = 1;
let nextMemoryMediaId = 1;

function getBdTimeHhMm() {
  try {
    const now = new Date(Date.now() + 6 * 3600 * 1000);
    const hh = String(now.getUTCHours()).padStart(2, '0');
    const mm = String(now.getUTCMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  } catch (_) {
    return '12:00';
  }
}

async function initDatabase() {
  if (!pool) {
    console.log('[DB] No DATABASE_URL provided; running in memory-only mode.');
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS radiolink_users (
      hardware_id TEXT PRIMARY KEY,
      callsign TEXT NOT NULL,
      district TEXT NOT NULL DEFAULT 'US',
      role TEXT NOT NULL DEFAULT 'user',
      channel_id INTEGER NOT NULL DEFAULT 1,
      is_private BOOLEAN NOT NULL DEFAULT FALSE,
      report_count INTEGER NOT NULL DEFAULT 0,
      is_banned BOOLEAN NOT NULL DEFAULT FALSE,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE radiolink_users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'user';
    ALTER TABLE radiolink_users ADD COLUMN IF NOT EXISTS muted_until_ms BIGINT NOT NULL DEFAULT 0;

    CREATE TABLE IF NOT EXISTS radiolink_activity_logs (
      id BIGSERIAL PRIMARY KEY,
      hardware_id TEXT NOT NULL,
      callsign TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'user',
      event_type TEXT NOT NULL,
      channel_id INTEGER NOT NULL DEFAULT 1,
      room_code TEXT NOT NULL DEFAULT '',
      is_private BOOLEAN NOT NULL DEFAULT FALSE,
      district TEXT NOT NULL DEFAULT '',
      details TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_radiolink_logs_created ON radiolink_activity_logs (created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_radiolink_logs_hw ON radiolink_activity_logs (hardware_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS radiolink_reports (
      id BIGSERIAL PRIMARY KEY,
      reported_hardware_id TEXT NOT NULL,
      reported_callsign TEXT NOT NULL,
      reported_district TEXT NOT NULL DEFAULT 'US',
      reporter_hardware_id TEXT NOT NULL,
      reporter_callsign TEXT NOT NULL DEFAULT '',
      channel_id INTEGER NOT NULL DEFAULT 1,
      reason TEXT NOT NULL DEFAULT 'abuse_or_spam',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (reported_hardware_id, reporter_hardware_id)
    );

    CREATE TABLE IF NOT EXISTS radiolink_servers (
      id SERIAL PRIMARY KEY,
      url TEXT UNIQUE NOT NULL,
      platform_type TEXT NOT NULL DEFAULT 'render',
      label TEXT NOT NULL DEFAULT '',
      priority INTEGER NOT NULL DEFAULT 100,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS radiolink_roles (
      id SERIAL PRIMARY KEY,
      hardware_id TEXT UNIQUE,
      role TEXT NOT NULL DEFAULT 'moderator',
      label TEXT NOT NULL DEFAULT '',
      pin_hash TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT 'super_admin',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_radiolink_users_last_seen
      ON radiolink_users (last_seen_at DESC);

    CREATE INDEX IF NOT EXISTS idx_radiolink_users_reports
      ON radiolink_users (report_count DESC, last_seen_at DESC);

    CREATE INDEX IF NOT EXISTS idx_radiolink_servers_priority
      ON radiolink_servers (is_active DESC, priority ASC, id ASC);

    CREATE TABLE IF NOT EXISTS radiolink_config (
      id INTEGER PRIMARY KEY DEFAULT 1,
      config_json JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS radiolink_fm_stations (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      frequency TEXT NOT NULL DEFAULT 'FM',
      city TEXT NOT NULL DEFAULT 'Dhaka',
      category TEXT NOT NULL DEFAULT 'Music',
      stream_url TEXT NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order INTEGER NOT NULL DEFAULT 10,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS radiolink_custom_channels (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      frequency_tag TEXT NOT NULL DEFAULT 'RL-CH1',
      category TEXT NOT NULL DEFAULT 'Music & Show',
      description TEXT NOT NULL DEFAULT '',
      live_stream_url TEXT NOT NULL DEFAULT '',
      stream_started_at_ms BIGINT NOT NULL DEFAULT 0,
      loop_queue BOOLEAN NOT NULL DEFAULT TRUE,
      auto_ad_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      ad_announce_bn TEXT NOT NULL DEFAULT 'আপনি শুনছেন রেডিওলিংক। সাথেই থাকুন!',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order INTEGER NOT NULL DEFAULT 10,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE radiolink_custom_channels ADD COLUMN IF NOT EXISTS live_stream_url TEXT NOT NULL DEFAULT '';
    ALTER TABLE radiolink_custom_channels ADD COLUMN IF NOT EXISTS stream_started_at_ms BIGINT NOT NULL DEFAULT 0;
    UPDATE radiolink_custom_channels SET stream_started_at_ms = (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT WHERE stream_started_at_ms <= 0;

    CREATE TABLE IF NOT EXISTS radiolink_radio_media (
      id SERIAL PRIMARY KEY,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'audio/mpeg',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      data_bytea BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS radiolink_radio_programs (
      id SERIAL PRIMARY KEY,
      channel_id INTEGER NOT NULL REFERENCES radiolink_custom_channels(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      item_type TEXT NOT NULL DEFAULT 'music',
      category TEXT NOT NULL DEFAULT 'Music',
      media_id INTEGER REFERENCES radiolink_radio_media(id) ON DELETE SET NULL,
      media_url TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 1,
      schedule_mode TEXT NOT NULL DEFAULT 'serial',
      start_time_hhmm TEXT NOT NULL DEFAULT '',
      end_time_hhmm TEXT NOT NULL DEFAULT '',
      duration_sec INTEGER NOT NULL DEFAULT 0,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_radiolink_programs_order
      ON radiolink_radio_programs (channel_id ASC, sort_order ASC, id ASC);

    CREATE TABLE IF NOT EXISTS radiolink_radio_listener_stats (
      target_key TEXT PRIMARY KEY,
      target_name TEXT NOT NULL DEFAULT '',
      station_type TEXT NOT NULL DEFAULT 'fm',
      current_listeners INTEGER NOT NULL DEFAULT 0,
      peak_listeners INTEGER NOT NULL DEFAULT 0,
      total_sessions BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS radiolink_active_radio_listeners (
      hardware_id TEXT PRIMARY KEY,
      callsign TEXT NOT NULL DEFAULT '',
      target_key TEXT NOT NULL DEFAULT '',
      district TEXT NOT NULL DEFAULT '',
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE radiolink_fm_stations ADD COLUMN IF NOT EXISTS current_listeners INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE radiolink_fm_stations ADD COLUMN IF NOT EXISTS peak_listeners INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE radiolink_custom_channels ADD COLUMN IF NOT EXISTS current_listeners INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE radiolink_custom_channels ADD COLUMN IF NOT EXISTS peak_listeners INTEGER NOT NULL DEFAULT 0;
  `);

  // Normalize existing staff callsigns and migrate non-tactical / duplicate user callsigns before enforcing unique index
  await pool.query(`UPDATE radiolink_users SET callsign = 'Admin' WHERE role = 'admin' AND callsign <> 'Admin'`);
  await pool.query(`UPDATE radiolink_users SET callsign = 'Moderator' WHERE role = 'moderator' AND callsign <> 'Moderator'`);

  const existingUsersRes = await pool.query(
    `SELECT hardware_id, callsign FROM radiolink_users WHERE role = 'user' ORDER BY first_seen_at ASC, hardware_id ASC`
  );
  const usedCallsignsLower = new Set();
  for (const row of existingUsersRes.rows) {
    const hw = String(row.hardware_id || '').trim();
    const cur = String(row.callsign || '').trim();
    if (isValidTacticalCallsign(cur) && !isLegacyNatoCallsign(cur) && !usedCallsignsLower.has(cur.toLowerCase())) {
      usedCallsignsLower.add(cur.toLowerCase());
      continue;
    }
    let attempt = 0;
    let candidate = computeTacticalCallsign(hw, attempt);
    while (usedCallsignsLower.has(candidate.toLowerCase())) {
      attempt++;
      candidate = computeTacticalCallsign(hw, attempt);
    }
    usedCallsignsLower.add(candidate.toLowerCase());
    await pool.query('UPDATE radiolink_users SET callsign = $2 WHERE hardware_id = $1', [hw, candidate]);
  }

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_radiolink_users_unique_callsign
      ON radiolink_users (LOWER(callsign))
      WHERE role = 'user';
  `);

  const res = await pool.query('SELECT config_json FROM radiolink_config WHERE id = 1');
  if (res.rows.length > 0 && res.rows[0].config_json) {
    memoryConfig = { ...memoryConfig, ...res.rows[0].config_json };
  } else {
    await pool.query(
      'INSERT INTO radiolink_config (id, config_json) VALUES (1, $1::jsonb) ON CONFLICT (id) DO NOTHING',
      [JSON.stringify(memoryConfig)]
    );
  }
  refreshCachedBannedHardwareIds(memoryConfig.banned_hardware_ids);

  const srvCount = await pool.query('SELECT COUNT(*)::int AS cnt FROM radiolink_servers');
  if ((srvCount.rows[0]?.cnt || 0) === 0) {
    const seedUrls = [memoryConfig.primary_relay_url, ...(memoryConfig.backup_relay_urls || [])]
      .map(normalizeUrl)
      .filter(Boolean);
    const uniqueSeeds = Array.from(new Set(seedUrls));
    for (let i = 0; i < uniqueSeeds.length; i++) {
      await pool.query(
        `INSERT INTO radiolink_servers (url, platform_type, label, priority, is_active)
         VALUES ($1, $2, $3, $4, TRUE)
         ON CONFLICT (url) DO NOTHING`,
        [uniqueSeeds[i], detectPlatform(uniqueSeeds[i]), i === 0 ? 'Primary Relay' : `Backup ${i}`, i + 1]
      );
    }
  }

  const fmCount = await pool.query('SELECT COUNT(*)::int AS cnt FROM radiolink_fm_stations');
  if ((fmCount.rows[0]?.cnt || 0) === 0) {
    for (const st of memoryFmStations) {
      await pool.query(
        `INSERT INTO radiolink_fm_stations (name, frequency, city, category, stream_url, is_active, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [st.name, st.frequency, st.city, st.category, st.stream_url, st.is_active, st.sort_order]
      );
    }
  }

  const chCount = await pool.query('SELECT COUNT(*)::int AS cnt FROM radiolink_custom_channels');
  if ((chCount.rows[0]?.cnt || 0) === 0) {
    const nowEpoch = Date.now();
    for (const ch of memoryCustomChannels) {
      await pool.query(
        `INSERT INTO radiolink_custom_channels (name, frequency_tag, category, description, live_stream_url, stream_started_at_ms, loop_queue, auto_ad_enabled, ad_announce_bn, is_active, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [ch.name, ch.frequency_tag, ch.category, ch.description, ch.live_stream_url || '', ch.stream_started_at_ms || nowEpoch, ch.loop_queue, ch.auto_ad_enabled, ch.ad_announce_bn, ch.is_active, ch.sort_order]
      );
    }
  }
  try {
    const statsRes = await pool.query(
      'SELECT target_key, current_listeners, peak_listeners FROM radiolink_radio_listener_stats'
    );
    for (const row of statsRes.rows) {
      const k = String(row.target_key || '').trim();
      const peak = Number(row.peak_listeners || 0);
      if (k === 'total') {
        memoryRadioListenerStats.peak_total = Math.max(memoryRadioListenerStats.peak_total || 0, peak);
      } else if (k) {
        memoryRadioListenerStats.peaks[k] = Math.max(memoryRadioListenerStats.peaks[k] || 0, peak);
      }
    }
  } catch (_) {}
  console.log('[DB] Neon PostgreSQL tables verified (users, reports, servers, roles, config, radio, listener_stats).');
}

async function getRoleForHardwareId(hardwareId) {
  const hw = String(hardwareId || '').trim();
  if (!hw || hw === '0') return 'user';
  if (pool) {
    const res = await pool.query(
      'SELECT role FROM radiolink_roles WHERE hardware_id = $1 AND is_active = TRUE LIMIT 1',
      [hw]
    );
    if (res.rows.length > 0) {
      const r = String(res.rows[0].role || '').toLowerCase();
      if (r === 'admin' || r === 'moderator') return r;
    }
    return 'user';
  }
  for (const r of memoryRoles.values()) {
    if (r.is_active && r.hardware_id === hw) return r.role;
  }
  return 'user';
}

async function getActiveRoleOverridesMap() {
  const overrides = {};
  if (pool) {
    const res = await pool.query(
      'SELECT hardware_id, role FROM radiolink_roles WHERE is_active = TRUE AND hardware_id IS NOT NULL'
    );
    for (const row of res.rows) {
      const hw = String(row.hardware_id || '').trim();
      const role = String(row.role || '').toLowerCase();
      if (hw && (role === 'admin' || role === 'moderator')) {
        overrides[hw] = role;
      }
    }
  } else {
    for (const r of memoryRoles.values()) {
      if (r.is_active && r.hardware_id) {
        overrides[r.hardware_id] = r.role;
      }
    }
  }
  return overrides;
}

async function getActiveCallsignOverridesMap(limit = 60) {
  const safeLimit = Math.min(Math.max(Number(limit) || 60, 1), 250);
  const overrides = {};
  if (pool) {
    const res = await pool.query(
      `SELECT hardware_id, callsign
       FROM radiolink_users
       WHERE role = 'user'
       ORDER BY last_seen_at DESC
       LIMIT $1`,
      [safeLimit]
    );
    for (const row of res.rows) {
      const hw = String(row.hardware_id || '').trim();
      const cs = String(row.callsign || '').trim();
      if (hw && isValidTacticalCallsign(cs)) {
        overrides[hw] = cs;
      }
    }
  } else {
    const sorted = Array.from(memoryUsers.values())
      .filter((u) => (u.role || 'user') === 'user' && u.hardware_id && isValidTacticalCallsign(u.callsign))
      .sort((a, b) => (b.last_seen_ms || 0) - (a.last_seen_ms || 0))
      .slice(0, safeLimit);
    for (const u of sorted) {
      overrides[u.hardware_id] = u.callsign;
    }
  }
  return overrides;
}

function getOnlineChannelCallsignsMap(channelId, roomCode = '') {
  const callsigns = {};
  for (const [client, meta] of clients.entries()) {
    if (!meta.isAdmin && client.readyState === 1 && meta.channel === channelId) {
      const sameScope = roomCode ? meta.roomCode === roomCode : !meta.roomCode;
      if (sameScope && (meta.role || 'user') === 'user' && meta.hardwareId && isValidTacticalCallsign(meta.callsign)) {
        callsigns[meta.hardwareId] = meta.callsign;
      }
    }
  }
  return callsigns;
}

async function sendChannelRolesToSocket(ws, meta, rolesOverride = null, force = false) {
  if (!ws || ws.readyState !== 1 || !meta) return;
  const roles = rolesOverride || await getActiveRoleOverridesMap();
  const callsigns = getOnlineChannelCallsignsMap(meta.channel, meta.roomCode);
  const json = JSON.stringify({ type: 'channel_roles', roles, callsigns, db_ok: Boolean(pool) });
  if (!force && meta.lastRolesJson === json) return;
  meta.lastRolesJson = json;
  try {
    ws.send(json);
  } catch (_) {}
}

async function allocateUniqueTacticalCallsign(hwId) {
  const hw = String(hwId || '').trim();
  if (!hw || hw === '0') return 'Alpha-101';

  if (pool) {
    const existing = await pool.query(
      'SELECT callsign, role FROM radiolink_users WHERE hardware_id = $1 LIMIT 1',
      [hw]
    );
    if (existing.rows.length > 0 && existing.rows[0].role === 'user') {
      const prevCs = String(existing.rows[0].callsign || '').trim();
      if (isValidTacticalCallsign(prevCs) && !isLegacyNatoCallsign(prevCs)) {
        const conflict = await pool.query(
          `SELECT 1 FROM radiolink_users WHERE LOWER(callsign) = LOWER($1) AND role = 'user' AND hardware_id <> $2 LIMIT 1`,
          [prevCs, hw]
        );
        if (conflict.rows.length === 0) return prevCs;
      }
    }
    for (let attempt = 0; attempt < 500; attempt++) {
      const candidate = computeTacticalCallsign(hw, attempt);
      const conflict = await pool.query(
        `SELECT 1 FROM radiolink_users WHERE LOWER(callsign) = LOWER($1) AND role = 'user' AND hardware_id <> $2 LIMIT 1`,
        [candidate, hw]
      );
      if (conflict.rows.length === 0) return candidate;
    }
    return computeTacticalCallsign(hw, Date.now() % 100000);
  }

  const memExisting = memoryUsers.get(hw);
  if (memExisting && (memExisting.role || 'user') === 'user' && isValidTacticalCallsign(memExisting.callsign) && !isLegacyNatoCallsign(memExisting.callsign)) {
    return memExisting.callsign;
  }
  const takenLower = new Set();
  for (const [k, u] of memoryUsers.entries()) {
    if (k !== hw && (u.role || 'user') === 'user' && u.callsign) {
      takenLower.add(String(u.callsign).toLowerCase());
    }
  }
  for (let attempt = 0; attempt < 500; attempt++) {
    const candidate = computeTacticalCallsign(hw, attempt);
    if (!takenLower.has(candidate.toLowerCase())) return candidate;
  }
  return computeTacticalCallsign(hw, 0);
}

const memoryActivityLogs = [];
let nextMemoryLogId = 1;
const memoryMutedUsers = new Map(); // hardwareId -> mutedUntilMs

async function recordActivityLog({
  hardwareId,
  callsign = '',
  role = 'user',
  eventType,
  channelId = 1,
  roomCode = '',
  isPrivate = false,
  district = '',
  details = ''
}) {
  const hw = String(hardwareId || '').trim();
  const evt = String(eventType || '').trim().toUpperCase();
  if (!hw || !evt) return;
  const cleanRoom = String(roomCode || '').trim().toUpperCase().slice(0, 24);
  const cleanDetails = String(details || '').trim().slice(0, 220);
  const cleanCallsign = String(callsign || '').trim().slice(0, 40);
  const cleanRole = String(role || 'user').trim().slice(0, 20);
  const cleanDist = String(district || '').trim().slice(0, 48);
  const ch = Number.isFinite(Number(channelId)) ? Number(channelId) : 1;
  const priv = Boolean(isPrivate || cleanRoom.length > 0);

  if (pool) {
    try {
      await pool.query(
        `INSERT INTO radiolink_activity_logs
          (hardware_id, callsign, role, event_type, channel_id, room_code, is_private, district, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [hw, cleanCallsign, cleanRole, evt, ch, cleanRoom, priv, cleanDist, cleanDetails]
      );
      if (Math.random() < 0.03) {
        pool.query(
          `DELETE FROM radiolink_activity_logs WHERE id IN (
             SELECT id FROM radiolink_activity_logs ORDER BY created_at DESC OFFSET 2500
           )`
        ).catch(() => {});
      }
    } catch (_) {}
  } else {
    memoryActivityLogs.unshift({
      id: nextMemoryLogId++,
      hardware_id: hw,
      callsign: cleanCallsign,
      role: cleanRole,
      event_type: evt,
      channel_id: ch,
      room_code: cleanRoom,
      is_private: priv,
      district: cleanDist,
      details: cleanDetails,
      created_at_ms: Date.now()
    });
    if (memoryActivityLogs.length > 600) memoryActivityLogs.length = 600;
  }
}

async function getHardwareMutedUntilMs(hardwareId) {
  const hw = String(hardwareId || '').trim();
  if (!hw) return 0;
  const memVal = memoryMutedUsers.get(hw);
  if (typeof memVal === 'number') {
    if (memVal > 0 && memVal < Date.now()) {
      memoryMutedUsers.set(hw, 0);
      return 0;
    }
    return memVal;
  }
  if (pool) {
    try {
      const r = await pool.query('SELECT muted_until_ms FROM radiolink_users WHERE hardware_id = $1 LIMIT 1', [hw]);
      const val = Number(r.rows[0]?.muted_until_ms || 0);
      const eff = val > Date.now() ? val : 0;
      memoryMutedUsers.set(hw, eff);
      return eff;
    } catch (_) {
      return 0;
    }
  }
  return 0;
}

async function getActiveServerPoolUrls() {
  if (pool) {
    const res = await pool.query(
      'SELECT url FROM radiolink_servers WHERE is_active = TRUE ORDER BY priority ASC, id ASC'
    );
    return res.rows.map((r) => normalizeUrl(r.url)).filter(Boolean);
  }
  return memoryServers
    .filter((s) => s.is_active)
    .sort((a, b) => a.priority - b.priority || a.id - b.id)
    .map((s) => normalizeUrl(s.url))
    .filter(Boolean);
}

async function upsertUserPresence({ hardwareId, district, channelId, isPrivate }) {
  const hw = String(hardwareId || '').trim();
  if (!hw || hw === '0') return { role: 'user', callsign: 'Arif-101' };

  const verifiedRole = await getRoleForHardwareId(hw);
  const dist = String(district || 'US').trim() || 'US';
  const ch = Number.isFinite(Number(channelId)) ? Number(channelId) : 1;
  const priv = Boolean(isPrivate);

  if (verifiedRole === 'admin' || verifiedRole === 'moderator') {
    const staffCallsign = verifiedRole === 'admin' ? 'Admin' : 'Moderator';
    if (pool) {
      await pool.query(
        `INSERT INTO radiolink_users (hardware_id, callsign, district, role, channel_id, is_private, first_seen_at, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
         ON CONFLICT (hardware_id) DO UPDATE SET
           callsign = EXCLUDED.callsign,
           district = EXCLUDED.district,
           role = EXCLUDED.role,
           channel_id = EXCLUDED.channel_id,
           is_private = EXCLUDED.is_private,
           last_seen_at = NOW()`,
        [hw, staffCallsign, dist, verifiedRole, ch, priv]
      );
    } else {
      const prev = memoryUsers.get(hw);
      memoryUsers.set(hw, {
        hardware_id: hw,
        callsign: staffCallsign,
        district: dist,
        role: verifiedRole,
        channel_id: ch,
        is_private: priv,
        report_count: prev ? prev.report_count : 0,
        is_banned: prev ? prev.is_banned : false,
        muted_until_ms: prev ? (prev.muted_until_ms || 0) : 0,
        first_seen_ms: prev ? prev.first_seen_ms : Date.now(),
        last_seen_ms: Date.now()
      });
    }
    return { role: verifiedRole, callsign: staffCallsign };
  }

  // Regular user: guarantee strictly unique Bangladeshi name callsign in Neon DB / memory
  if (pool) {
    let resolvedCallsign = await allocateUniqueTacticalCallsign(hw);
    for (let retry = 0; retry < 40; retry++) {
      try {
        await pool.query(
          `INSERT INTO radiolink_users (hardware_id, callsign, district, role, channel_id, is_private, first_seen_at, last_seen_at)
           VALUES ($1, $2, $3, 'user', $4, $5, NOW(), NOW())
           ON CONFLICT (hardware_id) DO UPDATE SET
             callsign = CASE
               WHEN radiolink_users.role = 'user'
                 AND LENGTH(TRIM(radiolink_users.callsign)) BETWEEN 2 AND 24
                 AND LOWER(TRIM(radiolink_users.callsign)) NOT IN ('admin', 'moderator')
                 AND radiolink_users.callsign !~* '^(Alpha|Bravo|Charlie|Delta|Echo|Foxtrot|Golf|Hotel|India|Kilo|Lima|Mike|Oscar|Papa|Romeo|Sierra|Tango|Victor|Whiskey|Yankee|Zulu|Falcon|Eagle|Viper|Ranger|Hawk|Cobra|Titan|Ghost|Spark|Apex|Nova)-[0-9]{3,5}$'
                 THEN radiolink_users.callsign
               ELSE EXCLUDED.callsign
             END,
             district = EXCLUDED.district,
             role = 'user',
             channel_id = EXCLUDED.channel_id,
             is_private = EXCLUDED.is_private,
             last_seen_at = NOW()`,
          [hw, resolvedCallsign, dist, ch, priv]
        );
        const checkRow = await pool.query('SELECT callsign FROM radiolink_users WHERE hardware_id = $1 LIMIT 1', [hw]);
        const finalCs = checkRow.rows[0]?.callsign || resolvedCallsign;
        return { role: 'user', callsign: finalCs };
      } catch (err) {
        if (err && err.code === '23505') {
          resolvedCallsign = computeTacticalCallsign(hw, retry + 1 + Math.floor(Math.random() * 50));
          continue;
        }
        throw err;
      }
    }
    return { role: 'user', callsign: resolvedCallsign };
  }

  const memCs = await allocateUniqueTacticalCallsign(hw);
  const prev = memoryUsers.get(hw);
  memoryUsers.set(hw, {
    hardware_id: hw,
    callsign: memCs,
    district: dist,
    role: 'user',
    channel_id: ch,
    is_private: priv,
    report_count: prev ? prev.report_count : 0,
    is_banned: prev ? prev.is_banned : false,
    first_seen_ms: prev ? prev.first_seen_ms : Date.now(),
    last_seen_ms: Date.now()
  });
  return { role: 'user', callsign: memCs };
}

async function recordUserReport({
  reportedHardwareId,
  reportedCallsign,
  reportedDistrict,
  reporterHardwareId,
  reporterCallsign,
  channelId,
  reason
}) {
  const targetHw = String(reportedHardwareId || '').trim();
  const reporterHw = String(reporterHardwareId || '').trim();
  if (!targetHw || targetHw === '0' || !reporterHw || targetHw === reporterHw) return null;

  const targetDist = String(reportedDistrict || 'US').trim() || 'US';
  const repCs = String(reporterCallsign || '').trim();
  const ch = Number.isFinite(Number(channelId)) ? Number(channelId) : 1;
  const cleanReason = String(reason || 'abuse_or_spam').trim().slice(0, 120);
  const targetCs = await allocateUniqueTacticalCallsign(targetHw);

  if (pool) {
    try {
      await pool.query(
        `INSERT INTO radiolink_users (hardware_id, callsign, district, role, channel_id, first_seen_at, last_seen_at)
         VALUES ($1, $2, $3, 'user', $4, NOW(), NOW())
         ON CONFLICT (hardware_id) DO NOTHING`,
        [targetHw, targetCs, targetDist, ch]
      );
    } catch (err) {
      if (!err || err.code !== '23505') throw err;
    }
    await pool.query(
      `INSERT INTO radiolink_reports (
         reported_hardware_id, reported_callsign, reported_district,
         reporter_hardware_id, reporter_callsign, channel_id, reason
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (reported_hardware_id, reporter_hardware_id) DO UPDATE SET
         created_at = NOW(),
         reason = EXCLUDED.reason`,
      [targetHw, isValidTacticalCallsign(reportedCallsign) ? String(reportedCallsign).trim() : targetCs, targetDist, reporterHw, repCs, ch, cleanReason]
    );
    const countRes = await pool.query(
      'SELECT COUNT(*)::int AS cnt FROM radiolink_reports WHERE reported_hardware_id = $1',
      [targetHw]
    );
    const cnt = countRes.rows[0]?.cnt || 1;
    await pool.query(
      'UPDATE radiolink_users SET report_count = $2 WHERE hardware_id = $1',
      [targetHw, cnt]
    );
    return cnt;
  } else {
    const prev = memoryUsers.get(targetHw) || {
      hardware_id: targetHw,
      callsign: targetCs,
      district: targetDist,
      role: 'user',
      channel_id: ch,
      is_private: false,
      report_count: 0,
      is_banned: false,
      first_seen_ms: Date.now(),
      last_seen_ms: Date.now(),
      reporters: new Set()
    };
    prev.reporters = prev.reporters || new Set();
    prev.reporters.add(reporterHw);
    prev.report_count = prev.reporters.size;
    memoryUsers.set(targetHw, prev);
    return prev.report_count;
  }
}

async function getMergedAppConfig() {
  let cfg = { ...memoryConfig };
  if (pool) {
    const cfgRes = await pool.query('SELECT config_json FROM radiolink_config WHERE id = 1');
    if (cfgRes.rows.length > 0 && cfgRes.rows[0].config_json) {
      cfg = { ...cfg, ...cfgRes.rows[0].config_json };
    }
    const banRes = await pool.query('SELECT hardware_id FROM radiolink_users WHERE is_banned = TRUE');
    const dbBanned = banRes.rows.map((r) => String(r.hardware_id));
    const existing = Array.isArray(cfg.banned_hardware_ids) ? cfg.banned_hardware_ids.map(String) : [];
    cfg.banned_hardware_ids = Array.from(new Set([...existing, ...dbBanned]));
  }
  const servers = await getActiveServerPoolUrls();
  if (servers.length > 0) {
    cfg.primary_relay_url = servers[0];
    cfg.backup_relay_urls = servers.slice(1);
  }
  cfg.role_overrides = await getActiveRoleOverridesMap();
  cfg.callsign_overrides = await getActiveCallsignOverridesMap(60);
  cfg.neon_db_connected = Boolean(pool);
  refreshCachedBannedHardwareIds(cfg.banned_hardware_ids);
  return cfg;
}

async function syncServersListToDb(urls) {
  const cleanUrls = Array.from(new Set((urls || []).map(normalizeUrl).filter(Boolean)));
  if (cleanUrls.length === 0) return;

  if (pool) {
    await pool.query('UPDATE radiolink_servers SET is_active = FALSE');
    for (let i = 0; i < cleanUrls.length; i++) {
      const u = cleanUrls[i];
      await pool.query(
        `INSERT INTO radiolink_servers (url, platform_type, label, priority, is_active, updated_at)
         VALUES ($1, $2, $3, $4, TRUE, NOW())
         ON CONFLICT (url) DO UPDATE SET
           priority = EXCLUDED.priority,
           is_active = TRUE,
           updated_at = NOW()`,
        [u, detectPlatform(u), i === 0 ? 'Primary Relay' : `Backup ${i}`, i + 1]
      );
    }
  } else {
    memoryServers.length = 0;
    cleanUrls.forEach((u, i) => {
      memoryServers.push({
        id: i + 1,
        url: u,
        platform_type: detectPlatform(u),
        label: i === 0 ? 'Primary Relay' : `Backup ${i}`,
        priority: i + 1,
        is_active: true
      });
    });
  }
}

async function saveConfigAndBroadcast(newConfig) {
  const merged = { ...memoryConfig, ...newConfig };
  const bannedList = Array.isArray(merged.banned_hardware_ids)
    ? merged.banned_hardware_ids.map((x) => String(x).trim()).filter(Boolean)
    : [];
  merged.banned_hardware_ids = Array.from(new Set(bannedList));

  // If caller provided relay URLs in policy push, keep radiolink_servers synchronized
  if (typeof newConfig.primary_relay_url === 'string' && newConfig.primary_relay_url.trim()) {
    const poolList = [
      newConfig.primary_relay_url,
      ...(Array.isArray(newConfig.backup_relay_urls) ? newConfig.backup_relay_urls : [])
    ];
    await syncServersListToDb(poolList);
  }

  merged.role_overrides = await getActiveRoleOverridesMap();
  merged.callsign_overrides = await getActiveCallsignOverridesMap(60);
  merged.neon_db_connected = Boolean(pool);
  refreshCachedBannedHardwareIds(merged.banned_hardware_ids);
  memoryConfig = merged;

  if (pool) {
    await pool.query(
      `INSERT INTO radiolink_config (id, config_json, updated_at)
       VALUES (1, $1::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET config_json = EXCLUDED.config_json, updated_at = NOW()`,
      [JSON.stringify(memoryConfig)]
    );
    await pool.query(
      'UPDATE radiolink_users SET is_banned = (hardware_id = ANY($1::text[]))',
      [memoryConfig.banned_hardware_ids]
    );
  }
  const latestCfg = await getMergedAppConfig();
  broadcastTextToAllUsers({
    type: 'admin_update_broadcast',
    payload: latestCfg
  });
}

async function resolveAdminSession(pin) {
  const provided = String(pin || '').trim();
  if (!provided) return null;
  if (provided === ADMIN_PIN) {
    return {
      role: 'super_admin',
      label: 'Master Admin',
      hardware_id: null
    };
  }
  const hash = hashRolePin(provided);
  if (pool) {
    const res = await pool.query(
      `SELECT id, hardware_id, role, label
       FROM radiolink_roles
       WHERE pin_hash = $1 AND pin_hash <> '' AND is_active = TRUE
       LIMIT 1`,
      [hash]
    );
    if (res.rows.length > 0) {
      const row = res.rows[0];
      return {
        role: String(row.role || 'moderator').toLowerCase(),
        label: row.label || (row.role === 'admin' ? 'Admin' : 'Moderator'),
        hardware_id: row.hardware_id || null
      };
    }
  } else {
    for (const r of memoryRoles.values()) {
      if (r.is_active && r.pin_hash && r.pin_hash === hash) {
        return { role: r.role, label: r.label, hardware_id: r.hardware_id };
      }
    }
  }
  return null;
}

function permissionsForRole(role) {
  const isFullAdmin = role === 'super_admin' || role === 'admin';
  return {
    manage_servers: isFullAdmin,
    manage_roles: isFullAdmin,
    manage_updates: isFullAdmin,
    manage_lockdown: isFullAdmin,
    ban_users: isFullAdmin || role === 'moderator'
  };
}

async function requireAnyStaffAuth(req, res, next) {
  try {
    const provided = String(req.headers['x-admin-pin'] || req.query.pin || req.body?.pin || '').trim();
    const session = await resolveAdminSession(provided);
    if (!session) {
      return res.status(401).json({ ok: false, error: 'Unauthorized: Invalid PIN' });
    }
    req.adminSession = session;
    return next();
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
}

async function requireAdminOnlyAuth(req, res, next) {
  await requireAnyStaffAuth(req, res, () => {
    const r = req.adminSession?.role;
    if (r !== 'super_admin' && r !== 'admin') {
      return res.status(403).json({ ok: false, error: 'Forbidden: Admin access required' });
    }
    return next();
  });
}

// Public Endpoints
app.get('/', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'RadioLink Universal Relay',
    platform: PLATFORM_HINT,
    neon_db: Boolean(pool),
    connected_clients: clients.size
  });
});

app.get('/health', async (_req, res) => {
  const t0 = Date.now();
  let dbOk = false;
  if (pool) {
    try {
      await pool.query('SELECT 1');
      dbOk = true;
    } catch (_) {
      dbOk = false;
    }
  }
  res.json({
    ok: true,
    service: 'RadioLink Universal Relay',
    platform: PLATFORM_HINT,
    neon_db: Boolean(pool),
    db_ok: dbOk,
    online_sockets: clients.size,
    latency_ms: Date.now() - t0
  });
});

app.get('/app-config.json', async (_req, res) => {
  try {
    const cfg = await getMergedAppConfig();
    res.setHeader('Cache-Control', 'no-store');
    res.json(cfg);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/presence', async (req, res) => {
  try {
    const info = await upsertUserPresence({
      hardwareId: req.body?.hardware_id,
      callsign: req.body?.callsign,
      district: req.body?.district,
      channelId: req.body?.channel,
      isPrivate: req.body?.is_private
    });
    res.json({
      ok: true,
      role: info.role,
      callsign: info.callsign,
      neon_db: Boolean(pool),
      db_ok: Boolean(pool)
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/report', async (req, res) => {
  try {
    const cnt = await recordUserReport({
      reportedHardwareId: req.body?.reported_hardware_id,
      reportedCallsign: req.body?.reported_callsign,
      reportedDistrict: req.body?.reported_district,
      reporterHardwareId: req.body?.reporter_hardware_id,
      reporterCallsign: req.body?.reporter_callsign,
      channelId: req.body?.channel,
      reason: req.body?.reason
    });
    res.json({ ok: true, report_count: cnt });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ==================== RADIO & BD FM STUDIO ENDPOINTS ====================
async function fetchRadioDirectoryData(includeInactive = false) {
  let fmStations = [];
  let channels = [];
  let programs = [];
  if (pool) {
    const fmRes = await pool.query(
      includeInactive
        ? 'SELECT id, name, frequency, city, category, stream_url, is_active, sort_order FROM radiolink_fm_stations ORDER BY sort_order ASC, id ASC'
        : 'SELECT id, name, frequency, city, category, stream_url, is_active, sort_order FROM radiolink_fm_stations WHERE is_active = TRUE ORDER BY sort_order ASC, id ASC'
    );
    fmStations = fmRes.rows;

    const chRes = await pool.query(
      includeInactive
        ? 'SELECT id, name, frequency_tag, category, description, live_stream_url, stream_started_at_ms, loop_queue, auto_ad_enabled, ad_announce_bn, is_active, sort_order FROM radiolink_custom_channels ORDER BY sort_order ASC, id ASC'
        : 'SELECT id, name, frequency_tag, category, description, live_stream_url, stream_started_at_ms, loop_queue, auto_ad_enabled, ad_announce_bn, is_active, sort_order FROM radiolink_custom_channels WHERE is_active = TRUE ORDER BY sort_order ASC, id ASC'
    );
    channels = chRes.rows;

    const progRes = await pool.query(
      includeInactive
        ? 'SELECT id, channel_id, title, item_type, category, media_id, media_url, sort_order, schedule_mode, start_time_hhmm, end_time_hhmm, duration_sec, is_active FROM radiolink_radio_programs ORDER BY channel_id ASC, sort_order ASC, id ASC'
        : 'SELECT id, channel_id, title, item_type, category, media_id, media_url, sort_order, schedule_mode, start_time_hhmm, end_time_hhmm, duration_sec, is_active FROM radiolink_radio_programs WHERE is_active = TRUE ORDER BY channel_id ASC, sort_order ASC, id ASC'
    );
    programs = progRes.rows;
  } else {
    fmStations = memoryFmStations
      .filter((s) => includeInactive || s.is_active)
      .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
    channels = memoryCustomChannels
      .filter((c) => includeInactive || c.is_active)
      .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
    programs = memoryRadioPrograms
      .filter((p) => includeInactive || p.is_active)
      .sort((a, b) => a.channel_id - b.channel_id || a.sort_order - b.sort_order || a.id - b.id);
  }

  const cfg = await getMergedAppConfig();
  return {
    ok: true,
    db_ok: Boolean(pool),
    server_now_ms: Date.now(),
    server_time_bd_hhmm: getBdTimeHhMm(),
    listeners: getRadioListenersSnapshot(),
    fm_stations: fmStations,
    custom_channels: channels,
    programs,
    default_ad: {
      url: String(cfg.radio_default_ad_url || ''),
      announce_bn: String(cfg.radio_default_ad_text || 'আপনি শুনছেন রেডিওলিংক। বর্তমান অনুষ্ঠান শেষ হয়েছে, সাথেই থাকুন!')
    }
  };
}

app.get('/radio/directory', async (_req, res) => {
  try {
    const data = await fetchRadioDirectoryData(false);
    res.setHeader('Cache-Control', 'no-store');
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/radio/media/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).send('Invalid media id');
    let row = null;
    if (pool) {
      const q = await pool.query(
        'SELECT filename, mime_type, data_bytea FROM radiolink_radio_media WHERE id = $1 LIMIT 1',
        [id]
      );
      row = q.rows[0] || null;
    } else {
      row = memoryRadioMedia.get(id) || null;
    }
    if (!row || !row.data_bytea) return res.status(404).send('Audio not found');
    const buf = Buffer.isBuffer(row.data_bytea) ? row.data_bytea : Buffer.from(row.data_bytea);
    const total = buf.length;
    const mime = String(row.mime_type || 'audio/mpeg');
    res.setHeader('Content-Type', mime);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=86400');

    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (m) {
        const start = m[1] ? Number(m[1]) : 0;
        const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
        if (start >= 0 && start <= end && end < total) {
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
          res.setHeader('Content-Length', String(end - start + 1));
          return res.end(buf.subarray(start, end + 1));
        }
      }
    }
    res.setHeader('Content-Length', String(total));
    return res.end(buf);
  } catch (err) {
    return res.status(500).send(err.message);
  }
});

// HTTPS stream proxy restricted exclusively to registered active FM stations (no open SSRF)
app.get('/radio/fm-proxy/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).send('Invalid station id');
    let streamUrl = '';
    if (pool) {
      const q = await pool.query('SELECT stream_url FROM radiolink_fm_stations WHERE id = $1 AND is_active = TRUE LIMIT 1', [id]);
      streamUrl = q.rows[0]?.stream_url || '';
    } else {
      streamUrl = memoryFmStations.find((s) => s.id === id && s.is_active)?.stream_url || '';
    }
    if (!streamUrl) return res.status(404).send('Station not found');

    const controller = new AbortController();
    req.on('close', () => controller.abort());
    const upstream = await fetch(streamUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'RadioLink-AudioRelay/2.1', 'Icy-MetaData': '0' }
    });
    if (!upstream.ok || !upstream.body) {
      return res.status(502).send('FM upstream offline');
    }
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    const reader = upstream.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.writableEnded) break;
      res.write(Buffer.from(value));
    }
    return res.end();
  } catch (_) {
    if (!res.headersSent) return res.status(502).send('FM stream unreachable');
    return res.end();
  }
});

app.get('/admin/radio/overview', requireAnyStaffAuth, async (_req, res) => {
  try {
    const data = await fetchRadioDirectoryData(true);
    let mediaFiles = [];
    if (pool) {
      const mRes = await pool.query(
        'SELECT id, filename, mime_type, size_bytes, EXTRACT(EPOCH FROM created_at) * 1000 AS created_ms FROM radiolink_radio_media ORDER BY id DESC LIMIT 100'
      );
      mediaFiles = mRes.rows;
    } else {
      mediaFiles = Array.from(memoryRadioMedia.values()).map((m) => ({
        id: m.id, filename: m.filename, mime_type: m.mime_type, size_bytes: m.size_bytes, created_ms: m.created_ms
      }));
    }
    let dbActiveListeners = [];
    if (pool) {
      try {
        const alRes = await pool.query(
          'SELECT hardware_id, callsign, target_key, district, EXTRACT(EPOCH FROM last_seen_at) * 1000 AS last_seen_ms FROM radiolink_active_radio_listeners ORDER BY last_seen_at DESC LIMIT 50'
        );
        dbActiveListeners = alRes.rows;
      } catch (_) {}
    }
    res.json({ ...data, media_files: mediaFiles, active_listeners_in_db: dbActiveListeners });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/radio/fm', requireAdminOnlyAuth, async (req, res) => {
  try {
    const id = Number(req.body?.id || 0);
    const name = String(req.body?.name || '').trim().slice(0, 80);
    const frequency = String(req.body?.frequency || 'FM').trim().slice(0, 24);
    const city = String(req.body?.city || 'Dhaka').trim().slice(0, 40);
    const category = String(req.body?.category || 'Music').trim().slice(0, 40);
    const streamUrl = String(req.body?.stream_url || '').trim();
    const isActive = req.body?.is_active !== false;
    const sortOrder = Number.isFinite(Number(req.body?.sort_order)) ? Number(req.body.sort_order) : 10;
    if (!name || !/^https?:\/\//i.test(streamUrl)) {
      return res.status(400).json({ ok: false, error: 'Valid station name and http/https stream_url required' });
    }
    let savedId = id;
    if (pool) {
      if (id > 0) {
        await pool.query(
          `UPDATE radiolink_fm_stations SET name=$2, frequency=$3, city=$4, category=$5, stream_url=$6, is_active=$7, sort_order=$8, updated_at=NOW() WHERE id=$1`,
          [id, name, frequency, city, category, streamUrl, isActive, sortOrder]
        );
      } else {
        const ins = await pool.query(
          `INSERT INTO radiolink_fm_stations (name, frequency, city, category, stream_url, is_active, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [name, frequency, city, category, streamUrl, isActive, sortOrder]
        );
        savedId = ins.rows[0].id;
      }
    } else {
      const idx = memoryFmStations.findIndex((s) => s.id === id);
      const item = { id: idx >= 0 ? id : nextMemoryFmId++, name, frequency, city, category, stream_url: streamUrl, is_active: isActive, sort_order: sortOrder };
      if (idx >= 0) memoryFmStations[idx] = item; else memoryFmStations.push(item);
      savedId = item.id;
    }
    broadcastTextToAllUsers({ type: 'radio_directory_updated' });
    res.json({ ok: true, id: savedId });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/admin/radio/fm', requireAdminOnlyAuth, async (req, res) => {
  try {
    const id = Number(req.query.id || req.body?.id || 0);
    if (id <= 0) return res.status(400).json({ ok: false, error: 'id required' });
    if (pool) {
      await pool.query('DELETE FROM radiolink_fm_stations WHERE id = $1', [id]);
    } else {
      memoryFmStations = memoryFmStations.filter((s) => s.id !== id);
    }
    broadcastTextToAllUsers({ type: 'radio_directory_updated' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/radio/channel', requireAdminOnlyAuth, async (req, res) => {
  try {
    const id = Number(req.body?.id || 0);
    const name = String(req.body?.name || '').trim().slice(0, 80);
    const frequencyTag = String(req.body?.frequency_tag || 'RL-CH').trim().slice(0, 24);
    const category = String(req.body?.category || 'Music & Show').trim().slice(0, 40);
    const description = String(req.body?.description || '').trim().slice(0, 180);
    const liveStreamUrl = String(req.body?.live_stream_url || '').trim().slice(0, 500);
    const resetStreamEpoch = req.body?.reset_stream_epoch === true;
    const loopQueue = req.body?.loop_queue !== false;
    const autoAdEnabled = req.body?.auto_ad_enabled !== false;
    const adAnnounceBn = String(req.body?.ad_announce_bn || 'আপনি শুনছেন রেডিওলিংক। সাথেই থাকুন!').trim().slice(0, 220);
    const isActive = req.body?.is_active !== false;
    const sortOrder = Number.isFinite(Number(req.body?.sort_order)) ? Number(req.body.sort_order) : 10;
    if (!name) return res.status(400).json({ ok: false, error: 'Channel name required' });

    const nowEpoch = Date.now();
    let savedId = id;
    if (pool) {
      if (id > 0) {
        if (resetStreamEpoch) {
          await pool.query(
            `UPDATE radiolink_custom_channels SET name=$2, frequency_tag=$3, category=$4, description=$5, live_stream_url=$6, stream_started_at_ms=$7, loop_queue=$8, auto_ad_enabled=$9, ad_announce_bn=$10, is_active=$11, sort_order=$12, updated_at=NOW() WHERE id=$1`,
            [id, name, frequencyTag, category, description, liveStreamUrl, nowEpoch, loopQueue, autoAdEnabled, adAnnounceBn, isActive, sortOrder]
          );
        } else {
          await pool.query(
            `UPDATE radiolink_custom_channels SET name=$2, frequency_tag=$3, category=$4, description=$5, live_stream_url=$6, loop_queue=$7, auto_ad_enabled=$8, ad_announce_bn=$9, is_active=$10, sort_order=$11, updated_at=NOW() WHERE id=$1`,
            [id, name, frequencyTag, category, description, liveStreamUrl, loopQueue, autoAdEnabled, adAnnounceBn, isActive, sortOrder]
          );
        }
      } else {
        const ins = await pool.query(
          `INSERT INTO radiolink_custom_channels (name, frequency_tag, category, description, live_stream_url, stream_started_at_ms, loop_queue, auto_ad_enabled, ad_announce_bn, is_active, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
          [name, frequencyTag, category, description, liveStreamUrl, nowEpoch, loopQueue, autoAdEnabled, adAnnounceBn, isActive, sortOrder]
        );
        savedId = ins.rows[0].id;
      }
    } else {
      const idx = memoryCustomChannels.findIndex((c) => c.id === id);
      const existingEpoch = idx >= 0 ? (memoryCustomChannels[idx].stream_started_at_ms || nowEpoch) : nowEpoch;
      const item = {
        id: idx >= 0 ? id : nextMemoryChannelId++,
        name,
        frequency_tag: frequencyTag,
        category,
        description,
        live_stream_url: liveStreamUrl,
        stream_started_at_ms: resetStreamEpoch ? nowEpoch : existingEpoch,
        loop_queue: loopQueue,
        auto_ad_enabled: autoAdEnabled,
        ad_announce_bn: adAnnounceBn,
        is_active: isActive,
        sort_order: sortOrder
      };
      if (idx >= 0) memoryCustomChannels[idx] = item; else memoryCustomChannels.push(item);
      savedId = item.id;
    }
    broadcastTextToAllUsers({ type: 'radio_directory_updated' });
    res.json({ ok: true, id: savedId });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/admin/radio/channel', requireAdminOnlyAuth, async (req, res) => {
  try {
    const id = Number(req.query.id || req.body?.id || 0);
    if (id <= 0) return res.status(400).json({ ok: false, error: 'id required' });
    if (pool) {
      await pool.query('DELETE FROM radiolink_custom_channels WHERE id = $1', [id]);
    } else {
      memoryCustomChannels = memoryCustomChannels.filter((c) => c.id !== id);
      memoryRadioPrograms = memoryRadioPrograms.filter((p) => p.channel_id !== id);
    }
    broadcastTextToAllUsers({ type: 'radio_directory_updated' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post(
  '/admin/radio/upload',
  express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '16mb' }),
  requireAdminOnlyAuth,
  async (req, res) => {
    try {
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (buf.length === 0) {
        return res.status(400).json({ ok: false, error: 'Empty audio payload' });
      }
      if (buf.length > 15 * 1024 * 1024) {
        return res.status(413).json({ ok: false, error: 'Audio file must be <= 15 MB for database hosting (use HTTPS URL for larger files)' });
      }
      const filename = String(req.headers['x-filename'] || req.query.filename || 'track.mp3').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
      const mimeType = String(req.headers['content-type'] || 'audio/mpeg').split(';')[0].trim() || 'audio/mpeg';
      let mediaId = 0;
      if (pool) {
        const ins = await pool.query(
          `INSERT INTO radiolink_radio_media (filename, mime_type, size_bytes, data_bytea) VALUES ($1, $2, $3, $4) RETURNING id`,
          [filename, mimeType, buf.length, buf]
        );
        mediaId = ins.rows[0].id;
      } else {
        mediaId = nextMemoryMediaId++;
        memoryRadioMedia.set(mediaId, { id: mediaId, filename, mime_type: mimeType, size_bytes: buf.length, data_bytea: buf, created_ms: Date.now() });
      }
      const mediaUrl = `/radio/media/${mediaId}`;
      res.json({ ok: true, media_id: mediaId, media_url: mediaUrl, filename, mime_type: mimeType, size_bytes: buf.length });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }
);

app.post('/admin/radio/program', requireAdminOnlyAuth, async (req, res) => {
  try {
    const id = Number(req.body?.id || 0);
    const channelId = Number(req.body?.channel_id || 0);
    const title = String(req.body?.title || '').trim().slice(0, 100);
    const itemTypeRaw = String(req.body?.item_type || 'music').toLowerCase();
    const itemType = (itemTypeRaw === 'show' || itemTypeRaw === 'ad') ? itemTypeRaw : 'music';
    const category = String(req.body?.category || (itemType === 'ad' ? 'Promo Ad' : 'Music')).trim().slice(0, 40);
    const mediaId = Number(req.body?.media_id || 0) > 0 ? Number(req.body.media_id) : null;
    const mediaUrl = String(req.body?.media_url || '').trim();
    const scheduleMode = String(req.body?.schedule_mode || 'serial').toLowerCase() === 'timed' ? 'timed' : 'serial';
    const startTime = String(req.body?.start_time_hhmm || '').trim().slice(0, 5);
    const endTime = String(req.body?.end_time_hhmm || '').trim().slice(0, 5);
    const durationSec = Math.max(0, Number(req.body?.duration_sec || 0) || 0);
    const sortOrder = Number.isFinite(Number(req.body?.sort_order)) ? Number(req.body.sort_order) : 10;
    const isActive = req.body?.is_active !== false;

    if (channelId <= 0 || !title || !mediaUrl) {
      return res.status(400).json({ ok: false, error: 'channel_id, title, and media_url are required' });
    }
    let savedId = id;
    if (pool) {
      if (id > 0) {
        await pool.query(
          `UPDATE radiolink_radio_programs SET title=$2, item_type=$3, category=$4, media_id=$5, media_url=$6, sort_order=$7, schedule_mode=$8, start_time_hhmm=$9, end_time_hhmm=$10, duration_sec=$11, is_active=$12 WHERE id=$1`,
          [id, title, itemType, category, mediaId, mediaUrl, sortOrder, scheduleMode, startTime, endTime, durationSec, isActive]
        );
      } else {
        const ins = await pool.query(
          `INSERT INTO radiolink_radio_programs (channel_id, title, item_type, category, media_id, media_url, sort_order, schedule_mode, start_time_hhmm, end_time_hhmm, duration_sec, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [channelId, title, itemType, category, mediaId, mediaUrl, sortOrder, scheduleMode, startTime, endTime, durationSec, isActive]
        );
        savedId = ins.rows[0].id;
      }
    } else {
      const idx = memoryRadioPrograms.findIndex((p) => p.id === id);
      const item = { id: idx >= 0 ? id : nextMemoryProgramId++, channel_id: channelId, title, item_type: itemType, category, media_id: mediaId, media_url: mediaUrl, sort_order: sortOrder, schedule_mode: scheduleMode, start_time_hhmm: startTime, end_time_hhmm: endTime, duration_sec: durationSec, is_active: isActive };
      if (idx >= 0) memoryRadioPrograms[idx] = item; else memoryRadioPrograms.push(item);
      savedId = item.id;
    }
    broadcastTextToAllUsers({ type: 'radio_directory_updated' });
    res.json({ ok: true, id: savedId });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/radio/program/reorder', requireAdminOnlyAuth, async (req, res) => {
  try {
    const channelId = Number(req.body?.channel_id || 0);
    const orderedIds = Array.isArray(req.body?.ordered_ids) ? req.body.ordered_ids.map(Number).filter((x) => x > 0) : [];
    if (channelId <= 0 || orderedIds.length === 0) {
      return res.status(400).json({ ok: false, error: 'channel_id and ordered_ids required' });
    }
    if (pool) {
      for (let i = 0; i < orderedIds.length; i++) {
        await pool.query('UPDATE radiolink_radio_programs SET sort_order = $1 WHERE id = $2 AND channel_id = $3', [i + 1, orderedIds[i], channelId]);
      }
    } else {
      orderedIds.forEach((pid, idx) => {
        const p = memoryRadioPrograms.find((x) => x.id === pid && x.channel_id === channelId);
        if (p) p.sort_order = idx + 1;
      });
    }
    broadcastTextToAllUsers({ type: 'radio_directory_updated' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/admin/radio/program', requireAdminOnlyAuth, async (req, res) => {
  try {
    const id = Number(req.query.id || req.body?.id || 0);
    if (id <= 0) return res.status(400).json({ ok: false, error: 'id required' });
    if (pool) {
      await pool.query('DELETE FROM radiolink_radio_programs WHERE id = $1', [id]);
    } else {
      memoryRadioPrograms = memoryRadioPrograms.filter((p) => p.id !== id);
    }
    broadcastTextToAllUsers({ type: 'radio_directory_updated' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/radio/default-ad', requireAdminOnlyAuth, async (req, res) => {
  try {
    const adUrl = String(req.body?.url || '').trim();
    const announceBn = String(req.body?.announce_bn || memoryConfig.radio_default_ad_text).trim().slice(0, 240);
    await saveConfigAndBroadcast({
      radio_default_ad_url: adUrl,
      radio_default_ad_text: announceBn
    });
    broadcastTextToAllUsers({ type: 'radio_directory_updated' });
    res.json({ ok: true, radio_default_ad_url: adUrl, radio_default_ad_text: announceBn });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Staff Auth Endpoint
app.post('/admin/login', async (req, res) => {
  try {
    const pin = String(req.body?.pin || req.headers['x-admin-pin'] || '').trim();
    const session = await resolveAdminSession(pin);
    if (!session) {
      return res.status(401).json({ ok: false, error: 'Invalid Admin/Moderator PIN' });
    }
    res.json({
      ok: true,
      role: session.role,
      label: session.label,
      hardware_id: session.hardware_id,
      permissions: permissionsForRole(session.role),
      neon_db: Boolean(pool)
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Server Pool Management Endpoints (Neon DB backed)
app.get('/admin/servers', requireAnyStaffAuth, async (_req, res) => {
  try {
    if (pool) {
      const result = await pool.query(
        'SELECT id, url, platform_type, label, priority, is_active FROM radiolink_servers ORDER BY is_active DESC, priority ASC, id ASC'
      );
      return res.json({ ok: true, db_connected: true, servers: result.rows });
    }
    return res.json({ ok: true, db_connected: false, servers: memoryServers });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/servers', requireAdminOnlyAuth, async (req, res) => {
  try {
    const cleanUrl = normalizeUrl(req.body?.url);
    if (!cleanUrl) return res.status(400).json({ ok: false, error: 'Valid http/https URL required' });
    const platformType = String(req.body?.platform_type || detectPlatform(cleanUrl)).toLowerCase();
    const label = String(req.body?.label || '').trim().slice(0, 64);
    const priority = Number.isFinite(Number(req.body?.priority)) ? Number(req.body.priority) : 10;
    const isActive = req.body?.is_active !== false;

    if (pool) {
      await pool.query(
        `INSERT INTO radiolink_servers (url, platform_type, label, priority, is_active, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         ON CONFLICT (url) DO UPDATE SET
           platform_type = EXCLUDED.platform_type,
           label = EXCLUDED.label,
           priority = EXCLUDED.priority,
           is_active = EXCLUDED.is_active,
           updated_at = NOW()`,
        [cleanUrl, platformType, label, priority, isActive]
      );
    } else {
      const idx = memoryServers.findIndex((s) => s.url === cleanUrl);
      const item = { id: idx >= 0 ? memoryServers[idx].id : memoryServers.length + 1, url: cleanUrl, platform_type: platformType, label, priority, is_active: isActive };
      if (idx >= 0) memoryServers[idx] = item; else memoryServers.push(item);
    }
    const cfg = await getMergedAppConfig();
    await saveConfigAndBroadcast(cfg);
    res.json({ ok: true, url: cleanUrl });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/servers/sync', requireAdminOnlyAuth, async (req, res) => {
  try {
    const list = Array.isArray(req.body?.servers) ? req.body.servers : [];
    const urls = list.map((item) => (typeof item === 'string' ? item : item?.url)).filter(Boolean);
    if (urls.length === 0) return res.status(400).json({ ok: false, error: 'servers array required' });
    await syncServersListToDb(urls);
    const cfg = await getMergedAppConfig();
    await saveConfigAndBroadcast(cfg);
    res.json({ ok: true, count: urls.length, primary_relay_url: cfg.primary_relay_url });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/admin/servers', requireAdminOnlyAuth, async (req, res) => {
  try {
    const cleanUrl = normalizeUrl(req.query.url || req.body?.url);
    if (!cleanUrl) return res.status(400).json({ ok: false, error: 'url required' });
    if (pool) {
      await pool.query('DELETE FROM radiolink_servers WHERE url = $1', [cleanUrl]);
    } else {
      const idx = memoryServers.findIndex((s) => s.url === cleanUrl);
      if (idx >= 0) memoryServers.splice(idx, 1);
    }
    const cfg = await getMergedAppConfig();
    await saveConfigAndBroadcast(cfg);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Role Management Endpoints (Create/List/Revoke Admin & Moderator)
app.get('/admin/roles', requireAnyStaffAuth, async (_req, res) => {
  try {
    if (pool) {
      const result = await pool.query(
        `SELECT id, hardware_id, role, label, (pin_hash <> '') AS has_pin, created_by, is_active,
                EXTRACT(EPOCH FROM created_at) * 1000 AS created_ms
         FROM radiolink_roles
         WHERE is_active = TRUE
         ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, id DESC`
      );
      return res.json({
        ok: true,
        db_connected: true,
        roles: result.rows.map((r) => ({
          id: r.id,
          hardware_id: r.hardware_id || '',
          role: r.role,
          label: r.label || '',
          has_pin: Boolean(r.has_pin),
          created_by: r.created_by || 'super_admin',
          created_ms: Math.round(Number(r.created_ms || 0))
        }))
      });
    }
    const list = Array.from(memoryRoles.values())
      .filter((r) => r.is_active)
      .map((r) => ({
        id: r.id,
        hardware_id: r.hardware_id || '',
        role: r.role,
        label: r.label,
        has_pin: Boolean(r.pin_hash),
        created_by: r.created_by,
        created_ms: r.created_ms
      }));
    return res.json({ ok: true, db_connected: false, roles: list });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/roles', requireAdminOnlyAuth, async (req, res) => {
  try {
    const hwId = String(req.body?.hardware_id || '').trim() || null;
    const roleRaw = String(req.body?.role || 'moderator').trim().toLowerCase();
    const role = roleRaw === 'admin' ? 'admin' : 'moderator';
    const label = String(req.body?.label || (role === 'admin' ? 'Admin' : 'Moderator')).trim().slice(0, 64);
    const rawPin = String(req.body?.pin || '').trim();
    const pinHash = rawPin ? hashRolePin(rawPin) : '';

    if (!hwId && !pinHash) {
      return res.status(400).json({ ok: false, error: 'Either hardware_id or pin is required' });
    }
    if (rawPin && rawPin === ADMIN_PIN) {
      return res.status(400).json({ ok: false, error: 'Cannot reuse Master Admin PIN for role entry' });
    }

    if (pool) {
      if (hwId) {
        await pool.query(
          `INSERT INTO radiolink_roles (hardware_id, role, label, pin_hash, created_by, is_active, updated_at)
           VALUES ($1, $2, $3, $4, $5, TRUE, NOW())
           ON CONFLICT (hardware_id) DO UPDATE SET
             role = EXCLUDED.role,
             label = EXCLUDED.label,
             pin_hash = CASE WHEN EXCLUDED.pin_hash <> '' THEN EXCLUDED.pin_hash ELSE radiolink_roles.pin_hash END,
             is_active = TRUE,
             updated_at = NOW()`,
          [hwId, role, label, pinHash, req.adminSession.role]
        );
        const cs = role === 'admin' ? 'Admin' : 'Moderator';
        await pool.query(
          `UPDATE radiolink_users SET role = $2, callsign = $3 WHERE hardware_id = $1`,
          [hwId, role, cs]
        );
      } else {
        await pool.query(
          `INSERT INTO radiolink_roles (hardware_id, role, label, pin_hash, created_by, is_active)
           VALUES (NULL, $1, $2, $3, $4, TRUE)`,
          [role, label, pinHash, req.adminSession.role]
        );
      }
    } else {
      let existing = hwId ? Array.from(memoryRoles.values()).find((r) => r.hardware_id === hwId) : null;
      if (existing) {
        existing.role = role;
        existing.label = label;
        if (pinHash) existing.pin_hash = pinHash;
        existing.is_active = true;
      } else {
        const id = nextMemoryRoleId++;
        memoryRoles.set(id, {
          id,
          hardware_id: hwId,
          role,
          label,
          pin_hash: pinHash,
          created_by: req.adminSession.role,
          is_active: true,
          created_ms: Date.now()
        });
      }
    }

    const affectedChannels = new Set();
    if (hwId) {
      for (const [, meta] of clients.entries()) {
        if (meta.hardwareId === hwId) {
          meta.role = role;
          meta.callsign = role === 'admin' ? 'Admin' : 'Moderator';
          affectedChannels.add(meta.channel);
        }
      }
    }
    const overrides = await getActiveRoleOverridesMap();
    memoryConfig.role_overrides = overrides;
    broadcastTextToAllUsers({ type: 'channel_roles', roles: overrides, callsigns: {}, db_ok: Boolean(pool) });
    if (hwId) {
      notifyUserRoleChange(hwId, role, role === 'admin' ? 'Admin' : 'Moderator');
    }
    for (const ch of affectedChannels) {
      broadcastChannelPeerCount(ch);
    }
    res.json({ ok: true, hardware_id: hwId || '', role, label });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/admin/roles', requireAdminOnlyAuth, async (req, res) => {
  try {
    const id = Number(req.query.id || req.body?.id || 0);
    const hwId = String(req.query.hardware_id || req.body?.hardware_id || '').trim();
    if (!id && !hwId) return res.status(400).json({ ok: false, error: 'id or hardware_id required' });

    let affectedHw = hwId;
    let restoredCallsign = '';
    if (pool) {
      if (id > 0) {
        const found = await pool.query('SELECT hardware_id FROM radiolink_roles WHERE id = $1', [id]);
        if (!affectedHw && found.rows[0]?.hardware_id) affectedHw = found.rows[0].hardware_id;
        await pool.query('DELETE FROM radiolink_roles WHERE id = $1', [id]);
      } else {
        await pool.query('DELETE FROM radiolink_roles WHERE hardware_id = $1', [hwId]);
      }
      if (affectedHw) {
        restoredCallsign = await allocateUniqueTacticalCallsign(affectedHw);
        await pool.query(
          `UPDATE radiolink_users SET role = 'user', callsign = $2 WHERE hardware_id = $1`,
          [affectedHw, restoredCallsign]
        );
      }
    } else {
      if (id > 0) {
        const row = memoryRoles.get(id);
        if (row && !affectedHw) affectedHw = row.hardware_id || '';
        memoryRoles.delete(id);
      } else {
        for (const [k, v] of memoryRoles.entries()) {
          if (v.hardware_id === hwId) memoryRoles.delete(k);
        }
      }
      if (affectedHw) {
        restoredCallsign = await allocateUniqueTacticalCallsign(affectedHw);
        const memUser = memoryUsers.get(affectedHw);
        if (memUser) {
          memUser.role = 'user';
          memUser.callsign = restoredCallsign;
        }
      }
    }

    const affectedChannels = new Set();
    const nextCallsign = affectedHw ? (restoredCallsign || computeTacticalCallsign(affectedHw)) : '';
    if (affectedHw) {
      for (const [, meta] of clients.entries()) {
        if (meta.hardwareId === affectedHw) {
          meta.role = 'user';
          meta.callsign = nextCallsign;
          affectedChannels.add(meta.channel);
        }
      }
    }
    const overrides = await getActiveRoleOverridesMap();
    memoryConfig.role_overrides = overrides;
    broadcastTextToAllUsers({
      type: 'channel_roles',
      roles: overrides,
      callsigns: affectedHw && nextCallsign ? { [affectedHw]: nextCallsign } : {},
      db_ok: Boolean(pool)
    });
    if (affectedHw) {
      notifyUserRoleChange(affectedHw, 'user', nextCallsign);
    }
    for (const ch of affectedChannels) {
      broadcastChannelPeerCount(ch);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// User Directory & Ban Endpoints
app.get('/admin/users', requireAnyStaffAuth, async (_req, res) => {
  try {
    const onlineHwIds = new Set();
    for (const meta of clients.values()) {
      if (meta.hardwareId) onlineHwIds.add(String(meta.hardwareId));
    }
    const roleMap = await getActiveRoleOverridesMap();
    const nowMs = Date.now();
    if (pool) {
      const result = await pool.query(`
        SELECT hardware_id, callsign, district, role, channel_id, is_private,
               report_count, is_banned, COALESCE(muted_until_ms, 0) AS muted_until_ms,
               EXTRACT(EPOCH FROM first_seen_at) * 1000 AS first_seen_ms,
               EXTRACT(EPOCH FROM last_seen_at) * 1000 AS last_seen_ms
        FROM radiolink_users
        ORDER BY first_seen_at ASC, hardware_id ASC
        LIMIT 500
      `);
      const users = result.rows.map((r) => {
        const hw = String(r.hardware_id);
        const effRole = roleMap[hw] || r.role || 'user';
        const displayCallsign =
          effRole === 'admin' ? 'Admin'
            : effRole === 'moderator' ? 'Moderator'
            : (isValidTacticalCallsign(r.callsign) ? r.callsign : computeTacticalCallsign(hw));
        const mutedUntil = Number(r.muted_until_ms || 0);
        if (mutedUntil > nowMs) memoryMutedUsers.set(hw, mutedUntil);
        return {
          hardware_id: hw,
          callsign: displayCallsign,
          district: r.district || 'US',
          role: effRole,
          channel_id: Number(r.channel_id || 1),
          is_private: Boolean(r.is_private),
          report_count: Number(r.report_count || 0),
          is_banned: Boolean(r.is_banned),
          muted_until_ms: mutedUntil > nowMs ? mutedUntil : 0,
          first_seen_ms: Math.round(Number(r.first_seen_ms || 0)),
          last_seen_ms: Math.round(Number(r.last_seen_ms || 0)),
          is_online: onlineHwIds.has(hw)
        };
      });
      return res.json({ ok: true, db_connected: true, users });
    } else {
      const users = Array.from(memoryUsers.values())
        .map((u) => {
          const effRole = roleMap[u.hardware_id] || u.role || 'user';
          const mutedUntil = Number(u.muted_until_ms || memoryMutedUsers.get(u.hardware_id) || 0);
          return {
            ...u,
            role: effRole,
            callsign: effRole === 'admin' ? 'Admin' : effRole === 'moderator' ? 'Moderator' : u.callsign,
            muted_until_ms: mutedUntil > nowMs ? mutedUntil : 0,
            is_online: onlineHwIds.has(String(u.hardware_id))
          };
        })
        .sort((a, b) => (a.first_seen_ms || 0) - (b.first_seen_ms || 0) || String(a.hardware_id).localeCompare(String(b.hardware_id)));
      return res.json({ ok: true, db_connected: false, users });
    }
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/users/rename', requireAdminOnlyAuth, async (req, res) => {
  try {
    const hwId = String(req.body?.hardware_id || '').trim();
    const newCallsign = String(req.body?.callsign || '').trim();
    if (!hwId) return res.status(400).json({ ok: false, error: 'hardware_id required' });
    if (!isValidTacticalCallsign(newCallsign)) {
      return res.status(400).json({ ok: false, error: 'Invalid callsign (2-24 English letters/numbers, cannot be Admin/Moderator)' });
    }
    const targetRole = await getRoleForHardwareId(hwId);
    if (targetRole === 'admin' || targetRole === 'moderator') {
      return res.status(403).json({ ok: false, error: 'Admin and Moderator callsigns are fixed and cannot be changed' });
    }

    if (pool) {
      const conflict = await pool.query(
        `SELECT 1 FROM radiolink_users WHERE LOWER(callsign) = LOWER($1) AND hardware_id <> $2 LIMIT 1`,
        [newCallsign, hwId]
      );
      if (conflict.rows.length > 0) {
        return res.status(409).json({ ok: false, error: 'Callsign already assigned to another user' });
      }
      await pool.query(
        `INSERT INTO radiolink_users (hardware_id, callsign, role, first_seen_at, last_seen_at)
         VALUES ($1, $2, 'user', NOW(), NOW())
         ON CONFLICT (hardware_id) DO UPDATE SET callsign = EXCLUDED.callsign`,
        [hwId, newCallsign]
      );
    } else {
      for (const [k, u] of memoryUsers.entries()) {
        if (k !== hwId && String(u.callsign || '').toLowerCase() === newCallsign.toLowerCase()) {
          return res.status(409).json({ ok: false, error: 'Callsign already assigned to another user' });
        }
      }
      const prev = memoryUsers.get(hwId) || {
        hardware_id: hwId,
        district: 'US',
        role: 'user',
        channel_id: 1,
        is_private: false,
        report_count: 0,
        is_banned: false,
        first_seen_ms: Date.now(),
        last_seen_ms: Date.now()
      };
      prev.callsign = newCallsign;
      memoryUsers.set(hwId, prev);
    }

    const affectedChannels = new Set();
    for (const [, meta] of clients.entries()) {
      if (meta.hardwareId === hwId) {
        meta.callsign = newCallsign;
        affectedChannels.add(meta.channel);
      }
    }
    const roles = await getActiveRoleOverridesMap();
    broadcastTextToAllUsers({
      type: 'channel_roles',
      roles,
      callsigns: { [hwId]: newCallsign },
      db_ok: Boolean(pool)
    });
    notifyUserRoleChange(hwId, 'user', newCallsign);
    for (const ch of affectedChannels) {
      broadcastChannelPeerCount(ch);
    }
    await recordActivityLog({
      hardwareId: hwId,
      callsign: newCallsign,
      role: 'user',
      eventType: 'ADMIN_RENAME',
      details: `Callsign renamed to ${newCallsign} by ${req.adminSession?.label || 'Admin'}`
    });
    res.json({ ok: true, hardware_id: hwId, callsign: newCallsign });
  } catch (err) {
    if (err && err.code === '23505') {
      return res.status(409).json({ ok: false, error: 'Callsign already taken' });
    }
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/users/mute', requireAnyStaffAuth, async (req, res) => {
  try {
    const hwId = String(req.body?.hardware_id || '').trim();
    const muteMinutes = Number(req.body?.mute_minutes ?? 0);
    if (!hwId) return res.status(400).json({ ok: false, error: 'hardware_id required' });
    const targetRole = await getRoleForHardwareId(hwId);
    if (targetRole === 'admin' && req.adminSession.role !== 'super_admin') {
      return res.status(403).json({ ok: false, error: 'Moderators cannot mute an Admin' });
    }
    const mutedUntilMs = muteMinutes > 0
      ? Date.now() + Math.min(muteMinutes, 525600) * 60 * 1000
      : 0;
    memoryMutedUsers.set(hwId, mutedUntilMs);
    if (pool) {
      await pool.query(
        'UPDATE radiolink_users SET muted_until_ms = $2 WHERE hardware_id = $1',
        [hwId, mutedUntilMs]
      );
    } else if (memoryUsers.has(hwId)) {
      memoryUsers.get(hwId).muted_until_ms = mutedUntilMs;
    }

    for (const [client, meta] of clients.entries()) {
      if (meta.hardwareId === hwId && client.readyState === 1) {
        if (mutedUntilMs > 0) {
          releasePublicFloorIfHeldBy(meta.channel, hwId, 'muted');
        }
        try {
          client.send(JSON.stringify({ type: 'user_muted', muted_until_ms: mutedUntilMs }));
        } catch (_) {}
      }
    }
    await recordActivityLog({
      hardwareId: hwId,
      role: targetRole,
      eventType: mutedUntilMs > 0 ? 'ADMIN_MUTE' : 'ADMIN_UNMUTE',
      details: mutedUntilMs > 0 ? `Muted for ${muteMinutes}m by ${req.adminSession?.label || 'Staff'}` : `Unmuted by ${req.adminSession?.label || 'Staff'}`
    });
    res.json({ ok: true, hardware_id: hwId, muted_until_ms: mutedUntilMs });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/users/kick', requireAnyStaffAuth, async (req, res) => {
  try {
    const hwId = String(req.body?.hardware_id || '').trim();
    const reason = String(req.body?.reason || 'Removed by Admin').trim().slice(0, 120);
    if (!hwId) return res.status(400).json({ ok: false, error: 'hardware_id required' });
    const targetRole = await getRoleForHardwareId(hwId);
    if (targetRole === 'admin' && req.adminSession.role !== 'super_admin') {
      return res.status(403).json({ ok: false, error: 'Moderators cannot kick an Admin' });
    }
    let kickedCount = 0;
    for (const [client, meta] of clients.entries()) {
      if (meta.hardwareId === hwId && client.readyState === 1) {
        releasePublicFloorIfHeldBy(meta.channel, hwId, 'kicked');
        kickedCount++;
        try {
          client.send(JSON.stringify({ type: 'kicked_from_room', reason }));
          setTimeout(() => {
            try { client.close(4008, 'kicked'); } catch (_) {}
          }, 150);
        } catch (_) {}
      }
    }
    await recordActivityLog({
      hardwareId: hwId,
      role: targetRole,
      eventType: 'ADMIN_KICK',
      details: `${reason} (by ${req.adminSession?.label || 'Staff'})`
    });
    res.json({ ok: true, hardware_id: hwId, kicked_sockets: kickedCount });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/admin/logs', requireAnyStaffAuth, async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit || 150) || 150, 10), 400);
    const eventFilter = String(req.query.event_type || '').trim().toUpperCase();
    const hwFilter = String(req.query.hardware_id || '').trim();
    const roomFilter = String(req.query.room_code || '').trim().toUpperCase();
    const qFilter = String(req.query.q || '').trim().toLowerCase();

    if (pool) {
      const clauses = [];
      const params = [];
      if (eventFilter) {
        params.push(eventFilter);
        clauses.push(`event_type = $${params.length}`);
      }
      if (hwFilter) {
        params.push(hwFilter);
        clauses.push(`hardware_id = $${params.length}`);
      }
      if (roomFilter) {
        params.push(roomFilter);
        clauses.push(`UPPER(room_code) = $${params.length}`);
      }
      if (qFilter) {
        params.push(`%${qFilter}%`);
        clauses.push(`(LOWER(callsign) LIKE $${params.length} OR LOWER(hardware_id) LIKE $${params.length} OR LOWER(room_code) LIKE $${params.length} OR LOWER(details) LIKE $${params.length})`);
      }
      params.push(limit);
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const r = await pool.query(
        `SELECT id, hardware_id, callsign, role, event_type, channel_id, room_code, is_private, district, details,
                ROUND(EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_at_ms
         FROM radiolink_activity_logs
         ${whereSql}
         ORDER BY created_at DESC
         LIMIT $${params.length}`,
        params
      );
      return res.json({ ok: true, db_connected: true, logs: r.rows });
    }

    const logs = memoryActivityLogs
      .filter((l) => {
        if (eventFilter && l.event_type !== eventFilter) return false;
        if (hwFilter && l.hardware_id !== hwFilter) return false;
        if (roomFilter && l.room_code !== roomFilter) return false;
        if (qFilter) {
          const hay = `${l.callsign} ${l.hardware_id} ${l.room_code} ${l.details}`.toLowerCase();
          if (!hay.includes(qFilter)) return false;
        }
        return true;
      })
      .slice(0, limit);
    return res.json({ ok: true, db_connected: false, logs });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/ban', requireAnyStaffAuth, async (req, res) => {
  try {
    const hwId = String(req.body?.hardware_id || '').trim();
    const shouldBan = req.body?.ban !== false;
    if (!hwId) return res.status(400).json({ ok: false, error: 'hardware_id required' });

    const targetRole = await getRoleForHardwareId(hwId);
    if (shouldBan && targetRole === 'admin' && req.adminSession.role !== 'super_admin') {
      return res.status(403).json({ ok: false, error: 'Moderators cannot ban an Admin' });
    }

    const cfg = await getMergedAppConfig();
    const set = new Set((cfg.banned_hardware_ids || []).map(String));
    if (shouldBan) {
      set.add(hwId);
    } else {
      set.delete(hwId);
    }

    if (pool) {
      await pool.query(
        'UPDATE radiolink_users SET is_banned = $2 WHERE hardware_id = $1',
        [hwId, shouldBan]
      );
    } else if (memoryUsers.has(hwId)) {
      memoryUsers.get(hwId).is_banned = shouldBan;
    }

    cfg.banned_hardware_ids = Array.from(set);
    await saveConfigAndBroadcast(cfg);
    await recordActivityLog({
      hardwareId: hwId,
      role: targetRole,
      eventType: shouldBan ? 'ADMIN_BAN' : 'ADMIN_UNBAN',
      details: `${shouldBan ? 'Banned' : 'Unbanned'} by ${req.adminSession?.label || 'Staff'}`
    });
    res.json({ ok: true, hardware_id: hwId, is_banned: shouldBan });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/policy', requireAdminOnlyAuth, async (req, res) => {
  try {
    if (!req.body || typeof req.body !== 'object') {
      return res.status(400).json({ ok: false, error: 'JSON body required' });
    }
    await saveConfigAndBroadcast(req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// WebSocket Relay Server
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const clients = new Map(); // ws -> { channel, isAdmin, isAdminAuthenticated, adminRole, hardwareId }

function broadcastTextToAllUsers(obj) {
  const payload = JSON.stringify(obj);
  for (const [client] of clients.entries()) {
    if (client.readyState === 1) {
      try {
        client.send(payload);
      } catch (_) {}
    }
  }
}

function notifyUserRoleChange(hwId, role, customCallsign = '') {
  const callsign = role === 'admin'
    ? 'Admin'
    : role === 'moderator'
    ? 'Moderator'
    : (isValidTacticalCallsign(customCallsign) ? customCallsign : computeTacticalCallsign(hwId));
  const payload = JSON.stringify({
    type: 'self_role',
    hardware_id: hwId,
    role,
    callsign,
    db_ok: Boolean(pool)
  });
  for (const [client, meta] of clients.entries()) {
    if (meta.hardwareId === hwId && client.readyState === 1) {
      try {
        client.send(payload);
      } catch (_) {}
    }
  }
}

function getChannelLiveRoster(channelId) {
  const byKey = new Map();
  let anonSeq = 0;
  for (const [client, meta] of clients.entries()) {
    if (!meta.isAdmin && meta.channel === channelId && client.readyState === 1) {
      const hw = meta.hardwareId ? String(meta.hardwareId).trim() : '';
      const dedupeKey = hw ? `hw:${hw}` : `sock:${++anonSeq}`;
      byKey.set(dedupeKey, {
        hardware_id: hw,
        callsign: meta.callsign || '',
        role: meta.role || 'user',
        district: meta.district || ''
      });
    }
  }
  const peers = [];
  for (const item of byKey.values()) {
    if (item.hardware_id) peers.push(item);
  }
  return { count: Math.max(byKey.size, 1), peers };
}

const channelPeerBroadcastTimers = new Map();

function flushChannelPeerCount(channelId) {
  channelPeerBroadcastTimers.delete(channelId);
  const roster = getChannelLiveRoster(channelId);
  const msg = JSON.stringify({ type: 'peers', channel: channelId, count: roster.count });
  const rosterMsg = JSON.stringify({ type: 'channel_roster', channel: channelId, peers: roster.peers });
  for (const [client, meta] of clients.entries()) {
    if (meta.channel === channelId && client.readyState === 1) {
      try {
        if (meta.lastPeersMsg !== msg) {
          meta.lastPeersMsg = msg;
          client.send(msg);
        }
        if ((!meta.roomCode || meta.isAdminAuthenticated) && meta.lastRosterMsg !== rosterMsg) {
          meta.lastRosterMsg = rosterMsg;
          client.send(rosterMsg);
        }
      } catch (_) {}
    }
  }
}

function broadcastChannelPeerCount(channelId) {
  if (channelPeerBroadcastTimers.has(channelId)) return;
  const timer = setTimeout(() => flushChannelPeerCount(channelId), 150);
  if (typeof timer.unref === 'function') timer.unref();
  channelPeerBroadcastTimers.set(channelId, timer);
}

function getRadioListenersSnapshot() {
  const uniqueListeners = new Map();
  let anonIndex = 0;
  for (const [client, meta] of clients.entries()) {
    if (!meta.isAdmin && meta.radioListeningKey && client.readyState === 1) {
      const hw = meta.hardwareId ? String(meta.hardwareId).trim() : '';
      const key = hw ? `hw:${hw}` : `sock:${++anonIndex}`;
      uniqueListeners.set(key, {
        targetKey: meta.radioListeningKey,
        hardwareId: hw,
        callsign: meta.callsign || '',
        district: meta.district || ''
      });
    }
  }

  let total = 0;
  const byTarget = {};
  for (const item of uniqueListeners.values()) {
    total += 1;
    byTarget[item.targetKey] = (byTarget[item.targetKey] || 0) + 1;
  }

  memoryRadioListenerStats.total = total;
  if (total > (memoryRadioListenerStats.peak_total || 0)) {
    memoryRadioListenerStats.peak_total = total;
  }
  memoryRadioListenerStats.by_target = byTarget;
  if (!memoryRadioListenerStats.peaks) memoryRadioListenerStats.peaks = {};
  for (const [targetKey, cnt] of Object.entries(byTarget)) {
    if (cnt > (memoryRadioListenerStats.peaks[targetKey] || 0)) {
      memoryRadioListenerStats.peaks[targetKey] = cnt;
    }
  }

  return {
    total,
    peak_total: memoryRadioListenerStats.peak_total || total,
    by_target: byTarget,
    peaks: { ...memoryRadioListenerStats.peaks },
    active_listeners: Array.from(uniqueListeners.values())
  };
}

let persistListenersTimer = null;
function schedulePersistRadioListeners(snap) {
  if (persistListenersTimer) return;
  persistListenersTimer = setTimeout(async () => {
    persistListenersTimer = null;
    await saveRadioListenersToDatabase(snap);
  }, 1000);
}

async function saveRadioListenersToDatabase(snap) {
  if (!pool) return;
  try {
    const total = Number(snap.total || 0);
    const peakTotal = Number(snap.peak_total || total);
    const byTarget = snap.by_target || {};
    const peaks = snap.peaks || {};

    // 1. Save total stat in Neon DB
    await pool.query(
      `INSERT INTO radiolink_radio_listener_stats
        (target_key, target_name, station_type, current_listeners, peak_listeners, updated_at)
       VALUES ('total', 'Total All Stations', 'total', $1, $2, NOW())
       ON CONFLICT (target_key) DO UPDATE SET
         current_listeners = EXCLUDED.current_listeners,
         peak_listeners = GREATEST(radiolink_radio_listener_stats.peak_listeners, EXCLUDED.peak_listeners),
         updated_at = NOW()`,
      [total, peakTotal]
    );

    // 2. Save stats for all stations / channels
    for (const [targetKey, count] of Object.entries(byTarget)) {
      const peak = peaks[targetKey] || count;
      const isFm = targetKey.startsWith('fm:');
      const isCh = targetKey.startsWith('ch:');
      const stnType = isFm ? 'fm' : (isCh ? 'channel' : 'other');
      await pool.query(
        `INSERT INTO radiolink_radio_listener_stats
          (target_key, target_name, station_type, current_listeners, peak_listeners, updated_at)
         VALUES ($1, $1, $2, $3, $4, NOW())
         ON CONFLICT (target_key) DO UPDATE SET
           current_listeners = EXCLUDED.current_listeners,
           peak_listeners = GREATEST(radiolink_radio_listener_stats.peak_listeners, EXCLUDED.peak_listeners),
           updated_at = NOW()`,
        [targetKey, stnType, count, peak]
      );

      const targetId = Number(targetKey.split(':')[1]) || 0;
      if (targetId > 0) {
        if (isFm) {
          await pool.query(
            `UPDATE radiolink_fm_stations
             SET current_listeners = $1, peak_listeners = GREATEST(peak_listeners, $1)
             WHERE id = $2`,
            [count, targetId]
          );
        } else if (isCh) {
          await pool.query(
            `UPDATE radiolink_custom_channels
             SET current_listeners = $1, peak_listeners = GREATEST(peak_listeners, $1)
             WHERE id = $2`,
            [count, targetId]
          );
        }
      }
    }

    // Zero out stations that no longer have active listeners
    const fmKeys = Object.keys(byTarget).filter(k => k.startsWith('fm:'));
    const chKeys = Object.keys(byTarget).filter(k => k.startsWith('ch:'));
    if (fmKeys.length > 0) {
      await pool.query(
        `UPDATE radiolink_fm_stations SET current_listeners = 0 WHERE ('fm:' || id::text) <> ALL($1::text[])`,
        [fmKeys]
      );
    } else {
      await pool.query(`UPDATE radiolink_fm_stations SET current_listeners = 0`);
    }

    if (chKeys.length > 0) {
      await pool.query(
        `UPDATE radiolink_custom_channels SET current_listeners = 0 WHERE ('ch:' || id::text) <> ALL($1::text[])`,
        [chKeys]
      );
    } else {
      await pool.query(`UPDATE radiolink_custom_channels SET current_listeners = 0`);
    }

    // 3. Save active listener details in DB
    const activeHwIds = (snap.active_listeners || []).map(l => l.hardwareId).filter(Boolean);
    if (activeHwIds.length > 0) {
      for (const listener of snap.active_listeners) {
        if (listener.hardwareId) {
          await pool.query(
            `INSERT INTO radiolink_active_radio_listeners
              (hardware_id, callsign, target_key, district, last_seen_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (hardware_id) DO UPDATE SET
               callsign = EXCLUDED.callsign,
               target_key = EXCLUDED.target_key,
               district = EXCLUDED.district,
               last_seen_at = NOW()`,
            [listener.hardwareId, listener.callsign, listener.targetKey, listener.district]
          );
        }
      }
      await pool.query(
        `DELETE FROM radiolink_active_radio_listeners WHERE hardware_id <> ALL($1::text[])`,
        [activeHwIds]
      );
    } else {
      await pool.query(`DELETE FROM radiolink_active_radio_listeners`);
    }
  } catch (err) {
    console.warn('[DB] Error saving radio listener stats:', err.message);
  }
}

let radioListenersBroadcastTimer = null;
let lastRadioListenersBroadcastJson = '';

function broadcastRadioListeners() {
  if (radioListenersBroadcastTimer) return;
  radioListenersBroadcastTimer = setTimeout(() => {
    radioListenersBroadcastTimer = null;
    const snap = getRadioListenersSnapshot();
    const json = JSON.stringify({
      type: 'radio_listeners',
      total: snap.total,
      peak_total: snap.peak_total,
      by_target: snap.by_target,
      peaks: snap.peaks
    });
    if (json !== lastRadioListenersBroadcastJson) {
      lastRadioListenersBroadcastJson = json;
      for (const [client] of clients.entries()) {
        if (client.readyState === 1) {
          try { client.send(json); } catch (_) {}
        }
      }
    }
    schedulePersistRadioListeners(snap);
  }, 1200);
  if (typeof radioListenersBroadcastTimer.unref === 'function') {
    radioListenersBroadcastTimer.unref();
  }
}

const activePublicFloorByChannel = new Map(); // channelId -> { hardwareId, callsign, role, startedAtMs, lastPacketAtMs, timer }
const PUBLIC_FLOOR_MAX_MS = 60000;

function broadcastPublicFloor(channelId) {
  const floor = activePublicFloorByChannel.get(channelId);
  const msg = JSON.stringify(floor ? {
    type: 'ptt_floor',
    channel: channelId,
    busy: true,
    hardware_id: floor.hardwareId,
    callsign: floor.callsign,
    role: floor.role
  } : {
    type: 'ptt_floor',
    channel: channelId,
    busy: false,
    hardware_id: '',
    callsign: '',
    role: ''
  });
  for (const [client, meta] of clients.entries()) {
    if (client.readyState === 1 && meta.channel === channelId && !meta.roomCode) {
      try { client.send(msg); } catch (_) {}
    }
  }
}

function releasePublicFloor(channelId, reason = 'released') {
  const floor = activePublicFloorByChannel.get(channelId);
  if (!floor) return;
  if (floor.timer) clearTimeout(floor.timer);
  activePublicFloorByChannel.delete(channelId);
  broadcastPublicFloor(channelId);
  const durationSec = Math.max(1, Math.round((Date.now() - floor.startedAtMs) / 1000));
  if (floor.hardwareId && durationSec >= 1) {
    recordActivityLog({
      hardwareId: floor.hardwareId,
      callsign: floor.callsign,
      role: floor.role,
      eventType: 'PTT_SPEAK',
      channelId,
      isPrivate: false,
      details: `Public CH-${channelId} talk ${durationSec}s (${reason})`
    }).catch(() => {});
  }
}

function releasePublicFloorIfHeldBy(channelId, hardwareId, reason = 'released') {
  const floor = activePublicFloorByChannel.get(channelId);
  if (floor && floor.hardwareId === String(hardwareId || '')) {
    releasePublicFloor(channelId, reason);
  }
}

function acquirePublicFloor(ws, meta, channelId) {
  if (meta.roomCode) return { granted: true }; // Private rooms allow 2-way full-duplex
  const hw = String(meta.hardwareId || '').trim();
  if (!hw) return { granted: true };

  const existing = activePublicFloorByChannel.get(channelId);
  const now = Date.now();
  const isStaffOverride = meta.role === 'admin' || meta.role === 'moderator';
  if (existing && existing.hardwareId !== hw) {
    const stale = (now - existing.lastPacketAtMs) > 3500 || (now - existing.startedAtMs) > PUBLIC_FLOOR_MAX_MS;
    if (!stale && !isStaffOverride) {
      return { granted: false, holder: existing };
    }
    releasePublicFloor(channelId, isStaffOverride ? 'staff_override' : 'timeout');
  }

  if (existing && existing.hardwareId === hw) {
    existing.lastPacketAtMs = now;
    return { granted: true };
  }

  const timer = setTimeout(() => {
    releasePublicFloorIfHeldBy(channelId, hw, 'max_timeout');
  }, PUBLIC_FLOOR_MAX_MS);
  if (typeof timer.unref === 'function') timer.unref();

  activePublicFloorByChannel.set(channelId, {
    hardwareId: hw,
    callsign: meta.callsign || computeTacticalCallsign(hw),
    role: meta.role || 'user',
    startedAtMs: now,
    lastPacketAtMs: now,
    timer
  });
  broadcastPublicFloor(channelId);
  return { granted: true };
}

function extractBinaryPacketType(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 4) return 0;
    const limit = Math.min(buf.length - 3, 16);
    for (let i = 0; i <= limit; i++) {
      if (buf[i] === 0x52 && buf[i + 1] === 0x4C) {
        return buf[i + 2];
      }
    }
  } catch (_) {}
  return 0;
}

function parseBinaryPacketInfo(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 36) return null;
    if (buf[0] !== 0x52 || buf[1] !== 0x4C) return null;
    const type = buf[2];
    const payloadLen = buf.readUInt16BE(31);
    const redLenOffset = 33 + payloadLen;
    const redundancyLen = (redLenOffset + 2 <= buf.length) ? buf.readUInt16BE(redLenOffset) : 0;
    return { type, payloadLen, redundancyLen, redLenOffset };
  } catch (_) {
    return null;
  }
}

function stripBinaryRedundancy(buf, info) {
  if (!info || info.redundancyLen <= 0 || info.redLenOffset + 2 + info.redundancyLen > buf.length) {
    return buf;
  }
  const hopOffset = info.redLenOffset + 2 + info.redundancyLen;
  const hopByte = hopOffset < buf.length ? buf[hopOffset] : 0;
  const out = Buffer.allocUnsafe(info.redLenOffset + 3);
  buf.copy(out, 0, 0, info.redLenOffset);
  out[info.redLenOffset] = 0;
  out[info.redLenOffset + 1] = 0;
  out[info.redLenOffset + 2] = hopByte;
  return out;
}

const wsDeadSocketReaper = setInterval(() => {
  for (const [client, meta] of clients.entries()) {
    if (meta.isAlive === false) {
      try { client.terminate(); } catch (_) {}
      continue;
    }
    meta.isAlive = false;
    try {
      if (client.readyState === 1) client.ping();
    } catch (_) {}
  }
}, 25000);
if (typeof wsDeadSocketReaper.unref === 'function') wsDeadSocketReaper.unref();

wss.on('connection', async (ws, req) => {
  const parsed = url.parse(req.url || '/', true);
  const initialCh = Number(parsed.query.ch || 1) || 1;
  const isAdmin = parsed.query.admin === '1';
  const providedPin = String(req.headers['x-admin-pin'] || parsed.query.pin || '').trim();
  const session = isAdmin && providedPin ? await resolveAdminSession(providedPin) : null;
  const isAdminAuthenticated = Boolean(session);

  const clientMeta = {
    channel: initialCh,
    roomCode: '',
    isPrivate: false,
    isAdmin,
    isAdminAuthenticated,
    adminRole: session?.role || null,
    hardwareId: null,
    callsign: '',
    role: 'user',
    district: '',
    isAlive: true,
    radioListeningKey: '',
    presenceLogged: false,
    lastRolesJson: '',
    lastPeersMsg: '',
    lastRosterMsg: ''
  };
  clients.set(ws, clientMeta);
  ws.on('pong', () => {
    const m = clients.get(ws);
    if (m) m.isAlive = true;
  });
  broadcastChannelPeerCount(initialCh);

  try {
    const roles = await getActiveRoleOverridesMap();
    if (ws.readyState === 1) {
      await sendChannelRolesToSocket(ws, clientMeta, roles);
      const snap = getRadioListenersSnapshot();
      if (snap.total > 0 || snap.peak_total > 0) {
        ws.send(JSON.stringify({
          type: 'radio_listeners',
          total: snap.total,
          peak_total: snap.peak_total,
          by_target: snap.by_target,
          peaks: snap.peaks
        }));
      }
      const floor = activePublicFloorByChannel.get(initialCh);
      if (floor) {
        ws.send(JSON.stringify({
          type: 'ptt_floor',
          channel: initialCh,
          busy: true,
          hardware_id: floor.hardwareId,
          callsign: floor.callsign,
          role: floor.role
        }));
      }
    }
  } catch (_) {}

  ws.on('message', async (data, isBinary) => {
    const meta = clients.get(ws);
    if (!meta) return;
    meta.isAlive = true;

    if (!isBinary) {
      try {
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'switch') {
          const oldCh = meta.channel;
          const oldRoom = meta.roomCode;
          if (meta.hardwareId) {
            releasePublicFloorIfHeldBy(oldCh, meta.hardwareId, 'channel_switch');
          }
          const nextCh = Number(msg.channel || 1) || 1;
          const nextRoom = String(msg.room_code || '').trim().toUpperCase().slice(0, 24);
          meta.channel = nextCh;
          meta.roomCode = nextRoom;
          meta.isPrivate = Boolean(nextRoom || msg.is_private);
          if (meta.hardwareId && (oldCh !== nextCh || oldRoom !== nextRoom)) {
            recordActivityLog({
              hardwareId: meta.hardwareId,
              callsign: meta.callsign,
              role: meta.role,
              eventType: nextRoom ? 'ROOM_JOIN' : (oldRoom ? 'ROOM_LEAVE' : 'CHANNEL_SWITCH'),
              channelId: nextCh,
              roomCode: nextRoom || oldRoom,
              isPrivate: Boolean(nextRoom),
              district: meta.district,
              details: nextRoom
                ? `Joined private room ${nextRoom}`
                : (oldRoom ? `Left room ${oldRoom} -> Public CH-${nextCh}` : `Switched CH-${oldCh} -> CH-${nextCh}`)
            }).catch(() => {});
          }
          meta.lastPeersMsg = '';
          meta.lastRosterMsg = '';
          meta.lastRolesJson = '';
          broadcastChannelPeerCount(oldCh);
          broadcastChannelPeerCount(nextCh);
          const roles = await getActiveRoleOverridesMap();
          if (ws.readyState === 1) {
            await sendChannelRolesToSocket(ws, meta, roles);
            if (!nextRoom) {
              const floor = activePublicFloorByChannel.get(nextCh);
              ws.send(JSON.stringify(floor ? {
                type: 'ptt_floor',
                channel: nextCh,
                busy: true,
                hardware_id: floor.hardwareId,
                callsign: floor.callsign,
                role: floor.role
              } : {
                type: 'ptt_floor',
                channel: nextCh,
                busy: false,
                hardware_id: '',
                callsign: '',
                role: ''
              }));
            }
          }
        } else if (msg.type === 'register_presence') {
          const prevCh = meta.channel;
          const prevRoom = meta.roomCode;
          const nextCh = Number(msg.channel || meta.channel || 1) || 1;
          const nextRoom = String(msg.room_code || '').trim().toUpperCase().slice(0, 24);
          const nextPriv = Boolean(msg.is_private || nextRoom);
          meta.hardwareId = msg.hardware_id ? String(msg.hardware_id) : meta.hardwareId;
          meta.district = msg.district ? String(msg.district) : meta.district;
          if (meta.hardwareId && (prevCh !== nextCh || prevRoom !== nextRoom)) {
            releasePublicFloorIfHeldBy(prevCh, meta.hardwareId, 'presence_move');
          }
          meta.channel = nextCh;
          meta.roomCode = nextRoom;
          meta.isPrivate = nextPriv;
          const info = await upsertUserPresence({
            hardwareId: msg.hardware_id,
            callsign: msg.callsign,
            district: msg.district,
            channelId: nextCh,
            isPrivate: nextPriv
          });
          meta.role = info.role || 'user';
          meta.callsign = info.callsign || String(msg.callsign || '');
          const mutedUntilMs = meta.hardwareId ? await getHardwareMutedUntilMs(meta.hardwareId) : 0;

          if (meta.hardwareId && (!meta.presenceLogged || prevCh !== nextCh || prevRoom !== nextRoom)) {
            meta.presenceLogged = true;
            recordActivityLog({
              hardwareId: meta.hardwareId,
              callsign: meta.callsign,
              role: meta.role,
              eventType: nextRoom ? 'ROOM_JOIN' : (prevRoom ? 'ROOM_LEAVE' : 'ROOM_JOIN'),
              channelId: nextCh,
              roomCode: nextRoom || prevRoom,
              isPrivate: nextPriv,
              district: meta.district,
              details: nextRoom
                ? `Entered private room ${nextRoom}`
                : (prevRoom ? `Left room ${prevRoom} -> Public CH-${nextCh}` : `Connected to Public CH-${nextCh}`)
            }).catch(() => {});
          }

          const roles = await getActiveRoleOverridesMap();
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({
              type: 'self_role',
              hardware_id: meta.hardwareId,
              role: info.role,
              callsign: info.callsign,
              db_ok: Boolean(pool)
            }));
            await sendChannelRolesToSocket(ws, meta, roles, true);
            if (mutedUntilMs > Date.now()) {
              ws.send(JSON.stringify({ type: 'user_muted', muted_until_ms: mutedUntilMs }));
            }
            if (!nextRoom) {
              const floor = activePublicFloorByChannel.get(nextCh);
              ws.send(JSON.stringify(floor ? {
                type: 'ptt_floor',
                channel: nextCh,
                busy: true,
                hardware_id: floor.hardwareId,
                callsign: floor.callsign,
                role: floor.role
              } : {
                type: 'ptt_floor',
                channel: nextCh,
                busy: false,
                hardware_id: '',
                callsign: '',
                role: ''
              }));
            }
          }
          broadcastChannelPeerCount(meta.channel);
          // Notify only peers in matching channel/scope about updated callsign (instead of global dump)
          if (info.role === 'user' && meta.hardwareId && info.callsign) {
            const deltaPayload = JSON.stringify({
              type: 'channel_roles',
              roles,
              callsigns: { [meta.hardwareId]: info.callsign },
              db_ok: Boolean(pool)
            });
            for (const [peer, peerMeta] of clients.entries()) {
              if (peer !== ws && peer.readyState === 1 && peerMeta.channel === meta.channel) {
                const sameScope = peerMeta.isAdminAuthenticated ||
                  (meta.roomCode ? peerMeta.roomCode === meta.roomCode : !peerMeta.roomCode);
                if (sameScope) {
                  try { peer.send(deltaPayload); } catch (_) {}
                }
              }
            }
          }
        } else if (msg.type === 'ptt_acquire') {
          if (meta.roomCode) {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ type: 'ptt_grant', channel: meta.channel, hardware_id: meta.hardwareId || '' }));
            }
            return;
          }
          const mutedUntil = meta.hardwareId ? await getHardwareMutedUntilMs(meta.hardwareId) : 0;
          if (mutedUntil > Date.now()) {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ type: 'user_muted', muted_until_ms: mutedUntil }));
            }
            return;
          }
          const res = acquirePublicFloor(ws, meta, meta.channel);
          if (ws.readyState === 1) {
            if (res.granted) {
              ws.send(JSON.stringify({ type: 'ptt_grant', channel: meta.channel, hardware_id: meta.hardwareId || '' }));
            } else {
              ws.send(JSON.stringify({
                type: 'ptt_busy',
                channel: meta.channel,
                hardware_id: res.holder.hardwareId,
                callsign: res.holder.callsign,
                role: res.holder.role
              }));
            }
          }
        } else if (msg.type === 'ptt_release') {
          if (meta.hardwareId) {
            releasePublicFloorIfHeldBy(meta.channel, meta.hardwareId, 'ptt_release');
          }
        } else if (msg.type === 'user_report') {
          await recordUserReport({
            reportedHardwareId: msg.reported_hardware_id,
            reportedCallsign: msg.reported_callsign,
            reportedDistrict: msg.reported_district,
            reporterHardwareId: msg.reporter_hardware_id,
            reporterCallsign: msg.reporter_callsign,
            channelId: msg.channel || meta.channel,
            reason: msg.reason
          });
          recordActivityLog({
            hardwareId: msg.reported_hardware_id || meta.hardwareId,
            callsign: msg.reported_callsign || '',
            eventType: 'USER_REPORT',
            channelId: msg.channel || meta.channel,
            roomCode: meta.roomCode,
            isPrivate: meta.isPrivate,
            district: msg.reported_district || '',
            details: `Reported by ${msg.reporter_callsign || msg.reporter_hardware_id}: ${msg.reason || ''}`
          }).catch(() => {});
        } else if (msg.type === 'radio_listening') {
          const nextKey = String(msg.target_key || '').trim().slice(0, 32);
          if (meta.radioListeningKey !== nextKey) {
            meta.radioListeningKey = nextKey;
            broadcastRadioListeners();
            if (meta.hardwareId && nextKey) {
              recordActivityLog({
                hardwareId: meta.hardwareId,
                callsign: meta.callsign,
                role: meta.role,
                eventType: 'RADIO_TUNE',
                channelId: meta.channel,
                district: meta.district,
                details: `Listening to ${nextKey}`
              }).catch(() => {});
            }
          }
        } else if (msg.type === 'admin_update_broadcast' && msg.payload) {
          const msgPin = String(msg.pin || '').trim();
          const msgSession = msgPin ? await resolveAdminSession(msgPin) : null;
          const effectiveRole = meta.adminRole || msgSession?.role;
          if (effectiveRole !== 'super_admin' && effectiveRole !== 'admin') {
            return;
          }
          await saveConfigAndBroadcast(msg.payload);
        }
      } catch (e) {
        console.warn('[WS] Text message error:', e.message);
      }
      return;
    }

    // Smart Binary Voice & Control Packet Routing (Bandwidth-optimized + Public PTT Floor Guard + Backpressure)
    if (meta.hardwareId && cachedBannedHardwareIds.has(meta.hardwareId)) {
      return;
    }

    const pktInfo = parseBinaryPacketInfo(data);
    const pktType = pktInfo ? pktInfo.type : extractBinaryPacketType(data);

    // Handle public PING/PONG at server edge so O(N^2) peer ping storms are eliminated on large channels
    if (!meta.roomCode && pktType === 0x07) {
      const isGoodbye = pktInfo && pktInfo.payloadLen === 1 && data.length > 33 && data[33] === 0x00;
      if (!isGoodbye && Buffer.isBuffer(data) && data.length >= 31) {
        const pongBuf = Buffer.alloc(36);
        data.copy(pongBuf, 0, 0, 23); // Magic 'RL', type placeholder, channelId, seq, timestamp
        pongBuf[2] = 0x08; // PacketType.PONG
        // senderId (23..30) and lengths/hopLimit (31..35) remain 0 so client computes RTT with zero phantom peer pollution
        if (ws.readyState === 1) {
          try {
            ws.send(pongBuf, { binary: true });
          } catch (_) {}
        }
      }
      return;
    }
    if (!meta.roomCode && pktType === 0x08) {
      return;
    }
    if (pktType === 0x03 && pktInfo && pktInfo.payloadLen === 0) {
      return;
    }
    if (pktType === 0x11 && pktInfo && pktInfo.payloadLen <= 4) {
      return;
    }

    if (!meta.roomCode && (pktType === 0x03 || pktType === 0x04)) {
      const mutedUntil = meta.hardwareId ? await getHardwareMutedUntilMs(meta.hardwareId) : 0;
      if (mutedUntil > Date.now()) {
        return;
      }
      const floorRes = acquirePublicFloor(ws, meta, meta.channel);
      if (!floorRes.granted) {
        return; // Drop colliding public speaker frame at server to protect Render bandwidth
      }
    } else if (!meta.roomCode && (pktType === 0x05 || pktType === 0x06)) {
      if (meta.hardwareId) {
        releasePublicFloorIfHeldBy(meta.channel, meta.hardwareId, 'binary_stop');
      }
    }

    const isAudioFrame = pktType === 0x03 || pktType === 0x11;
    const relayBuf = (isAudioFrame && pktInfo && pktInfo.redundancyLen > 0)
      ? stripBinaryRedundancy(data, pktInfo)
      : data;

    for (const [peer, peerMeta] of clients.entries()) {
      if (peer !== ws && peer.readyState === 1 && peerMeta.channel === meta.channel) {
        if (isAudioFrame && peer.bufferedAmount > 65536) {
          continue; // Skip slow/stalled sockets so audio queue never bloats Render bandwidth
        }
        // Scope relay strictly to matching roomCode (or admin monitor) so private & public traffic never leak across scopes
        const sameScope = peerMeta.isAdminAuthenticated ||
          (meta.roomCode ? peerMeta.roomCode === meta.roomCode : !peerMeta.roomCode);
        if (sameScope) {
          try {
            peer.send(relayBuf, { binary: true });
          } catch (_) {}
        }
      }
    }
  });

  ws.on('close', () => {
    const meta = clients.get(ws);
    clients.delete(ws);
    if (meta) {
      if (meta.hardwareId) {
        releasePublicFloorIfHeldBy(meta.channel, meta.hardwareId, 'disconnect');
        if (meta.presenceLogged) {
          recordActivityLog({
            hardwareId: meta.hardwareId,
            callsign: meta.callsign,
            role: meta.role,
            eventType: 'ROOM_LEAVE',
            channelId: meta.channel,
            roomCode: meta.roomCode,
            isPrivate: meta.isPrivate,
            district: meta.district,
            details: meta.roomCode ? `Disconnected from room ${meta.roomCode}` : `Disconnected from CH-${meta.channel}`
          }).catch(() => {});
        }
      }
      broadcastChannelPeerCount(meta.channel);
      if (meta.radioListeningKey) {
        broadcastRadioListeners();
      }
    }
  });
});

initDatabase()
  .then(() => {
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`RadioLink Universal Relay (${PLATFORM_HINT}) + Neon DB listening on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Database initialization failed:', err);
    process.exit(1);
  });
