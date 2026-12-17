const express = require('express');
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Pool } = require('pg');
const url = require('url');

const PORT = Number(process.env.PORT || 10000);
const SERVER_VERSION = '3.0.0';
const ADMIN_PIN = String(process.env.ADMIN_PIN || '7788').trim();
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const PLATFORM_HINT = String(
  process.env.RAILWAY_ENVIRONMENT ? 'railway'
    : process.env.KOYEB_APP_NAME ? 'koyeb'
    : process.env.RENDER ? 'render'
    : 'vps'
);
const PIN_SALT = 'RL_GNGTEC_ROLE_V2#';

function normalizeRoomCode(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12);
}

function roomChannelId(rawRoomCode) {
  const code = normalizeRoomCode(rawRoomCode);
  if (!code) return 1;
  const digest = crypto.createHash('sha256').update(`RL-CH-MAP|${code}`).digest();
  return (digest[0] % 16) + 1;
}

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
const memoryPayments = new Map(); // trx_id -> paymentObj
const memoryVouchers = new Map(); // code -> voucherObj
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
  latest_version_code: 16,
  latest_version_name: '3.0.0',
  force_update: false,
  block_offline_after_notice: true,
  apk_download_url: '',
  title_bn: 'নতুন আপডেট এসেছে! (Update Available)',
  message_bn: 'নতুন ফিচার এবং বাগ ফিক্স পেতে এখনই আপডেট করে নিন।',
  primary_relay_url: 'https://radiolink-c5fe.onrender.com/',
  backup_relay_urls: [],
  banned_hardware_ids: [],
  banned_reasons: {},
  role_overrides: {},
  callsign_overrides: {},
  neon_db_connected: Boolean(pool),
  system_shutdown: false,
  shutdown_message_bn: 'জরুরি রক্ষণাবেক্ষণের জন্য রেডিওলিংক সার্ভিস সাময়িকভাবে বন্ধ রাখা হয়েছে।',
  public_floor_mode: 'smart_fair',
  public_floor_max_sec: 22,
  public_floor_silence_ms: 2800,
  emergency_notice: { active: false, message: '', severity: 'critical', updated_at: 0 },
  radio_default_ad_url: '',
  radio_default_ad_text: 'আপনি শুনছেন রেডিওলিংক। বর্তমান অনুষ্ঠান শেষ হয়েছে, পরবর্তী শো শুরু না হওয়া পর্যন্ত সাথেই থাকুন!',
  radio_bandwidth_saver: true,
  radio_stream_bitrate_kbps: 48,
  app_free_mode: true,
  subscription_policy: {
    enabled: false,
    trial_hours: 24,
    payment_numbers: {
      bkash: '',
      nagad: '',
      rocket: ''
    },
    packages: {
      weekly: { price: 50, days: 7, title_bn: 'সাপ্তাহিক প্যাকেজ (৭ দিন)', enabled: false },
      monthly: { price: 150, days: 30, title_bn: 'মাসিক প্রো প্যাকেজ (৩০ দিন)', enabled: false },
      vip: { price: 500, days: 365, title_bn: 'ভিআইপি বাৎসরিক প্যাকেজ (৩৬৫ দিন)', enabled: false }
    },
    auto_sms_enabled: false
  },
  monetag_ads: {
    enabled: true,
    direct_link_url: '',
    secondary_link_url: '',
    zone_id: '',
    required_watch_sec: 12,
    auto_watch_sec: 8,
    unlock_duration_min: 60,
    bypass_when_app_free: false,
    rotate_links: true,
    smart_auto_enabled: true,
    smart_cooldown_sec: 90,
    screen_change_ad_every_n: 4,
    fm_switch_ad_every_n: 3,
    smart_action_ad_every_n: 5,
    gate_private_room: true,
    gate_fm_radio: true,
    gate_callsign_edit: true,
    gate_area_change: false,
    gate_audio_pro: true
  }
};

let memoryMasterPinHash = '';

let memoryRadioListenerStats = {
  total: 0,
  peak_total: 0,
  by_target: {},
  peaks: {}
};

let cachedBannedHardwareIds = new Set();
let cachedBanReasons = new Map();

function refreshCachedBannedHardwareIds(list, reasonsObj = null) {
  const next = new Set();
  if (Array.isArray(list)) {
    for (const item of list) {
      const clean = String(item || '').trim();
      if (clean) next.add(clean);
    }
  }
  cachedBannedHardwareIds = next;
  if (reasonsObj && typeof reasonsObj === 'object') {
    const nextReasons = new Map();
    for (const [k, v] of Object.entries(reasonsObj)) {
      const hw = String(k || '').trim();
      const rs = String(v || '').trim();
      if (hw && rs) nextReasons.set(hw, rs);
    }
    cachedBanReasons = nextReasons;
  }
}

async function getBanInfoForHardwareId(hwId) {
  const hw = String(hwId || '').trim();
  if (!hw) return { isBanned: false, reason: '' };
  let isBanned = cachedBannedHardwareIds.has(hw);
  let reason = cachedBanReasons.get(hw) || '';
  if (pool) {
    try {
      const q = await pool.query(
        `SELECT is_banned, COALESCE(ban_reason, '') AS ban_reason FROM radiolink_users WHERE hardware_id = $1 LIMIT 1`,
        [hw]
      );
      if (q.rows.length > 0) {
        if (q.rows[0].is_banned) isBanned = true;
        if (q.rows[0].ban_reason) reason = String(q.rows[0].ban_reason).trim();
      }
    } catch (_) {}
  } else if (memoryUsers.has(hw)) {
    const u = memoryUsers.get(hw);
    if (u && u.is_banned) isBanned = true;
    if (u && u.ban_reason) reason = String(u.ban_reason).trim();
  }
  if (isBanned && reason) {
    cachedBannedHardwareIds.add(hw);
    cachedBanReasons.set(hw, reason);
  }
  return { isBanned, reason };
}

function notifyDeviceBanned(hwId, reason = '') {
  const hw = String(hwId || '').trim();
  if (!hw) return;
  const cleanReason = String(reason || '').trim() || 'নীতিমালা লঙ্ঘনের কারণে অ্যাডমিন থেকে আপনার ডিভাইসটি পার্মানেন্ট ব্যান করা হয়েছে।';
  cachedBannedHardwareIds.add(hw);
  cachedBanReasons.set(hw, cleanReason);
  const payload = JSON.stringify({
    type: 'device_banned',
    hardware_id: hw,
    reason: cleanReason
  });
  const affectedScopes = new Map();
  for (const [client, meta] of clients.entries()) {
    if (meta.hardwareId === hw) {
      affectedScopes.set(`${meta.channel}:${meta.roomCode || ''}`, [meta.channel, meta.roomCode || '']);
      releasePublicFloorIfHeldBy(meta.channel, hw, 'device_banned');
      if (client.readyState === 1) {
        try { client.send(payload); } catch (_) {}
      }
    }
  }
  for (const [ch, room] of affectedScopes.values()) {
    broadcastChannelPeerCount(ch, room);
  }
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
    ALTER TABLE radiolink_users ADD COLUMN IF NOT EXISTS last_callsign_change_at TIMESTAMPTZ;
    ALTER TABLE radiolink_users ADD COLUMN IF NOT EXISTS ban_reason TEXT NOT NULL DEFAULT '';
    ALTER TABLE radiolink_users ADD COLUMN IF NOT EXISTS room_code TEXT NOT NULL DEFAULT '';
    ALTER TABLE radiolink_users ADD COLUMN IF NOT EXISTS subscription_tier TEXT NOT NULL DEFAULT 'trial';
    ALTER TABLE radiolink_users ADD COLUMN IF NOT EXISTS valid_until TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours');
    ALTER TABLE radiolink_users ADD COLUMN IF NOT EXISTS is_paid BOOLEAN NOT NULL DEFAULT FALSE;

    CREATE TABLE IF NOT EXISTS radiolink_payments (
      id SERIAL PRIMARY KEY,
      trx_id TEXT UNIQUE NOT NULL,
      sender_phone TEXT NOT NULL DEFAULT '',
      amount NUMERIC(10, 2) NOT NULL DEFAULT 0,
      gateway TEXT NOT NULL DEFAULT 'bkash',
      claimed_by_hw_id TEXT,
      claimed_by_callsign TEXT NOT NULL DEFAULT '',
      is_claimed BOOLEAN NOT NULL DEFAULT FALSE,
      package_type TEXT NOT NULL DEFAULT '',
      captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      claimed_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_radiolink_payments_trx ON radiolink_payments (trx_id, is_claimed);

    CREATE TABLE IF NOT EXISTS radiolink_vouchers (
      code TEXT PRIMARY KEY,
      duration_days INTEGER NOT NULL DEFAULT 7,
      package_type TEXT NOT NULL DEFAULT 'weekly',
      created_by TEXT NOT NULL DEFAULT 'admin',
      is_used BOOLEAN NOT NULL DEFAULT FALSE,
      used_by_hw_id TEXT,
      used_by_callsign TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      used_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_radiolink_vouchers_code ON radiolink_vouchers (code, is_used);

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
    const dbCfg = res.rows[0].config_json;
    memoryConfig = {
      ...memoryConfig,
      ...dbCfg,
      app_free_mode: typeof dbCfg.app_free_mode === 'boolean' ? dbCfg.app_free_mode : Boolean(memoryConfig.app_free_mode),
      subscription_policy: sanitizeSubscriptionPolicy(dbCfg.subscription_policy, memoryConfig.subscription_policy),
      monetag_ads: sanitizeMonetagAdsConfig(dbCfg.monetag_ads, memoryConfig.monetag_ads)
    };
  } else {
    await pool.query(
      'INSERT INTO radiolink_config (id, config_json) VALUES (1, $1::jsonb) ON CONFLICT (id) DO NOTHING',
      [JSON.stringify(memoryConfig)]
    );
  }
  const authRes = await pool.query('SELECT config_json FROM radiolink_config WHERE id = 2');
  if (authRes.rows.length > 0 && authRes.rows[0].config_json?.master_pin_hash) {
    memoryMasterPinHash = String(authRes.rows[0].config_json.master_pin_hash || '').trim();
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

  const memEntry = {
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
  };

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
      return;
    } catch (err) {
      console.warn('[DB] recordActivityLog error:', err.message);
    }
  }
  memoryActivityLogs.unshift(memEntry);
  if (memoryActivityLogs.length > 600) memoryActivityLogs.length = 600;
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

async function upsertUserPresence({ hardwareId, district, channelId, isPrivate, roomCode = '' }) {
  const hw = String(hardwareId || '').trim();
  if (!hw || hw === '0') return { role: 'user', callsign: 'Arif-101' };

  const verifiedRole = await getRoleForHardwareId(hw);
  const dist = String(district || 'US').trim() || 'US';
  const ch = Number.isFinite(Number(channelId)) ? Number(channelId) : 1;
  const cleanRoom = String(roomCode || '').trim().toUpperCase().slice(0, 24);
  const priv = Boolean(isPrivate || cleanRoom);

  const trialHours = Math.max(0, Math.min(720, Number(memoryConfig.subscription_policy?.trial_hours ?? 24) || 0));

  if (verifiedRole === 'admin' || verifiedRole === 'moderator') {
    const staffCallsign = verifiedRole === 'admin' ? 'Admin' : 'Moderator';
    if (pool) {
      await pool.query(
        `INSERT INTO radiolink_users (hardware_id, callsign, district, role, channel_id, is_private, room_code, subscription_tier, valid_until, is_paid, first_seen_at, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'vip', NOW() + INTERVAL '3650 days', TRUE, NOW(), NOW())
         ON CONFLICT (hardware_id) DO UPDATE SET
           callsign = EXCLUDED.callsign,
           district = EXCLUDED.district,
           role = EXCLUDED.role,
           channel_id = EXCLUDED.channel_id,
           is_private = EXCLUDED.is_private,
           room_code = EXCLUDED.room_code,
           last_seen_at = NOW()`,
        [hw, staffCallsign, dist, verifiedRole, ch, priv, cleanRoom]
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
        room_code: cleanRoom,
        report_count: prev ? prev.report_count : 0,
        is_banned: prev ? prev.is_banned : false,
        muted_until_ms: prev ? (prev.muted_until_ms || 0) : 0,
        subscription_tier: 'vip',
        valid_until: new Date(Date.now() + 3650 * 86400000).toISOString(),
        is_paid: true,
        first_seen_ms: prev ? prev.first_seen_ms : Date.now(),
        last_seen_ms: Date.now()
      });
    }
    const subInfo = await getUserSubscriptionInfo(hw);
    return { role: verifiedRole, callsign: staffCallsign, subscription: subInfo };
  }

  // Regular user: guarantee strictly unique Bangladeshi name callsign in Neon DB / memory
  if (pool) {
    let resolvedCallsign = await allocateUniqueTacticalCallsign(hw);
    for (let retry = 0; retry < 40; retry++) {
      try {
        await pool.query(
          `INSERT INTO radiolink_users (hardware_id, callsign, district, role, channel_id, is_private, room_code, subscription_tier, valid_until, is_paid, first_seen_at, last_seen_at)
           VALUES ($1, $2, $3, 'user', $4, $5, $6, 'trial', NOW() + ($7 * INTERVAL '1 hour'), FALSE, NOW(), NOW())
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
             room_code = EXCLUDED.room_code,
             last_seen_at = NOW()`,
          [hw, resolvedCallsign, dist, ch, priv, cleanRoom, trialHours]
        );
        const checkRow = await pool.query(
          `SELECT callsign, is_banned, COALESCE(ban_reason, '') AS ban_reason FROM radiolink_users WHERE hardware_id = $1 LIMIT 1`,
          [hw]
        );
        const finalCs = checkRow.rows[0]?.callsign || resolvedCallsign;
        const rowBanned = Boolean(checkRow.rows[0]?.is_banned) || cachedBannedHardwareIds.has(hw);
        const rowReason = String(checkRow.rows[0]?.ban_reason || cachedBanReasons.get(hw) || '').trim();
        const subInfo = await getUserSubscriptionInfo(hw);
        return { role: 'user', callsign: finalCs, isBanned: rowBanned, banReason: rowReason, subscription: subInfo };
      } catch (err) {
        if (err && err.code === '23505') {
          resolvedCallsign = computeTacticalCallsign(hw, retry + 1 + Math.floor(Math.random() * 50));
          continue;
        }
        throw err;
      }
    }
    return {
      role: 'user',
      callsign: resolvedCallsign,
      isBanned: cachedBannedHardwareIds.has(hw),
      banReason: cachedBanReasons.get(hw) || '',
      subscription: await getUserSubscriptionInfo(hw)
    };
  }

  const memCs = await allocateUniqueTacticalCallsign(hw);
  const prev = memoryUsers.get(hw);
  const isBanned = Boolean(prev?.is_banned) || cachedBannedHardwareIds.has(hw);
  const banReason = String(prev?.ban_reason || cachedBanReasons.get(hw) || '').trim();
  const initialValidUntil = prev?.valid_until || new Date(Date.now() + trialHours * 3600000).toISOString();
  memoryUsers.set(hw, {
    hardware_id: hw,
    callsign: memCs,
    district: dist,
    role: 'user',
    channel_id: ch,
    is_private: priv,
    room_code: cleanRoom,
    report_count: prev ? prev.report_count : 0,
    is_banned: isBanned,
    ban_reason: banReason,
    muted_until_ms: prev ? (prev.muted_until_ms || 0) : 0,
    subscription_tier: prev?.subscription_tier || 'trial',
    valid_until: initialValidUntil,
    is_paid: Boolean(prev?.is_paid),
    first_seen_ms: prev ? prev.first_seen_ms : Date.now(),
    last_seen_ms: Date.now()
  });
  return { role: 'user', callsign: memCs, isBanned, banReason, subscription: await getUserSubscriptionInfo(hw) };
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

  const targetRole = await getRoleForHardwareId(targetHw);
  if (targetRole === 'admin' || targetRole === 'moderator') {
    return {
      ok: false,
      protectedStaff: true,
      alreadyReported: false,
      reportCount: 0,
      autoMuted: false,
      mutedUntilMs: 0
    };
  }

  const targetDist = String(reportedDistrict || 'US').trim() || 'US';
  const repCs = String(reporterCallsign || '').trim();
  const ch = Number.isFinite(Number(channelId)) ? Number(channelId) : 1;
  const cleanReason = String(reason || 'abuse_or_spam').trim().slice(0, 120);
  const targetCs = await allocateUniqueTacticalCallsign(targetHw);
  const resolvedTargetCs = isValidTacticalCallsign(reportedCallsign) ? String(reportedCallsign).trim() : targetCs;

  let cnt = 0;
  let alreadyReported = false;
  let currentMutedUntil = await getHardwareMutedUntilMs(targetHw);
  let autoMuted = false;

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

    const insRes = await pool.query(
      `INSERT INTO radiolink_reports (
         reported_hardware_id, reported_callsign, reported_district,
         reporter_hardware_id, reporter_callsign, channel_id, reason
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (reported_hardware_id, reporter_hardware_id) DO NOTHING
       RETURNING id`,
      [targetHw, resolvedTargetCs, targetDist, reporterHw, repCs, ch, cleanReason]
    );
    alreadyReported = insRes.rows.length === 0;

    const countRes = await pool.query(
      'SELECT COUNT(DISTINCT reporter_hardware_id)::int AS cnt FROM radiolink_reports WHERE reported_hardware_id = $1',
      [targetHw]
    );
    cnt = Number(countRes.rows[0]?.cnt || 0);
    await pool.query(
      'UPDATE radiolink_users SET report_count = $2 WHERE hardware_id = $1',
      [targetHw, cnt]
    );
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
      muted_until_ms: 0,
      first_seen_ms: Date.now(),
      last_seen_ms: Date.now(),
      reporters: new Set()
    };
    prev.reporters = prev.reporters || new Set();
    if (prev.reporters.has(reporterHw)) {
      alreadyReported = true;
    } else {
      prev.reporters.add(reporterHw);
    }
    prev.report_count = prev.reporters.size;
    memoryUsers.set(targetHw, prev);
    cnt = prev.report_count;
  }

  if (alreadyReported) {
    return {
      ok: false,
      protectedStaff: false,
      alreadyReported: true,
      reportCount: cnt,
      autoMuted: false,
      mutedUntilMs: currentMutedUntil
    };
  }

  // Automatic temporary mute when 4 distinct devices report a regular user
  const nowMs = Date.now();
  if (cnt >= 4 && targetRole === 'user' && currentMutedUntil < nowMs + 15 * 60 * 1000) {
    const autoMuteUntil = nowMs + 20 * 60 * 1000;
    currentMutedUntil = autoMuteUntil;
    autoMuted = true;
    memoryMutedUsers.set(targetHw, autoMuteUntil);
    if (pool) {
      await pool.query(
        'UPDATE radiolink_users SET muted_until_ms = GREATEST(COALESCE(muted_until_ms, 0), $2) WHERE hardware_id = $1',
        [targetHw, autoMuteUntil]
      );
    } else if (memoryUsers.has(targetHw)) {
      memoryUsers.get(targetHw).muted_until_ms = autoMuteUntil;
    }
    for (const [client, meta] of clients.entries()) {
      if (meta.hardwareId === targetHw && client.readyState === 1) {
        releasePublicFloorIfHeldBy(meta.channel, targetHw, 'auto_muted_4_reports');
        try {
          client.send(JSON.stringify({ type: 'user_muted', muted_until_ms: autoMuteUntil }));
        } catch (_) {}
      }
    }
    recordActivityLog({
      hardwareId: targetHw,
      callsign: resolvedTargetCs,
      role: 'user',
      eventType: 'AUTO_TEMP_MUTE_4_REPORTS',
      channelId: ch,
      district: targetDist,
      details: `Auto temp-muted for 20m after ${cnt} unique device reports (reason: ${cleanReason})`
    }).catch(() => {});
  }

  return {
    ok: true,
    protectedStaff: false,
    alreadyReported: false,
    reportCount: cnt,
    autoMuted,
    mutedUntilMs: currentMutedUntil
  };
}

function sanitizeSubscriptionPolicy(raw, baseRaw = null) {
  const base = (baseRaw && typeof baseRaw === 'object') ? baseRaw : {
    enabled: true,
    trial_hours: 24,
    payment_numbers: {
      bkash: '01880582844',
      nagad: '01880582844',
      rocket: '01880582844'
    },
    packages: {
      weekly: { price: 50, days: 7, title_bn: 'সাপ্তাহিক প্যাকেজ (৭ দিন)', enabled: true },
      monthly: { price: 150, days: 30, title_bn: 'মাসিক প্রো প্যাকেজ (৩০ দিন)', enabled: true },
      vip: { price: 500, days: 365, title_bn: 'ভিআইপি বাৎসরিক প্যাকেজ (৩৬৫ দিন)', enabled: true }
    },
    auto_sms_enabled: true
  };
  if (!raw || typeof raw !== 'object') {
    return JSON.parse(JSON.stringify(base));
  }
  const numsIn = (raw.payment_numbers && typeof raw.payment_numbers === 'object') ? raw.payment_numbers : {};
  const baseNums = base.payment_numbers || {};
  const pkgsIn = (raw.packages && typeof raw.packages === 'object') ? raw.packages : {};
  const basePkgs = base.packages || {};
  const sanitizePkg = (key, defPkg) => {
    const src = (pkgsIn[key] && typeof pkgsIn[key] === 'object') ? pkgsIn[key] : {};
    const priceNum = Number(src.price);
    const daysNum = Number(src.days);
    return {
      price: Number.isFinite(priceNum) && priceNum >= 0 ? Math.round(priceNum) : defPkg.price,
      days: Number.isFinite(daysNum) && daysNum >= 1 ? Math.round(daysNum) : defPkg.days,
      title_bn: String(src.title_bn || defPkg.title_bn || key).trim().slice(0, 64),
      enabled: typeof src.enabled === 'boolean' ? src.enabled : (defPkg.enabled !== false)
    };
  };
  const trialNum = Number(raw.trial_hours);
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : Boolean(base.enabled),
    trial_hours: Number.isFinite(trialNum) ? Math.max(0, Math.min(720, Math.round(trialNum))) : Number(base.trial_hours ?? 24),
    payment_numbers: {
      bkash: String(numsIn.bkash ?? baseNums.bkash ?? '').trim().slice(0, 24),
      nagad: String(numsIn.nagad ?? baseNums.nagad ?? '').trim().slice(0, 24),
      rocket: String(numsIn.rocket ?? baseNums.rocket ?? '').trim().slice(0, 24)
    },
    packages: {
      weekly: sanitizePkg('weekly', basePkgs.weekly || { price: 50, days: 7, title_bn: 'সাপ্তাহিক প্যাকেজ (৭ দিন)', enabled: true }),
      monthly: sanitizePkg('monthly', basePkgs.monthly || { price: 150, days: 30, title_bn: 'মাসিক প্রো প্যাকেজ (৩০ দিন)', enabled: true }),
      vip: sanitizePkg('vip', basePkgs.vip || { price: 500, days: 365, title_bn: 'ভিআইপি বাৎসরিক প্যাকেজ (৩৬৫ দিন)', enabled: true })
    },
    auto_sms_enabled: typeof raw.auto_sms_enabled === 'boolean' ? raw.auto_sms_enabled : (base.auto_sms_enabled !== false)
  };
}

async function getMergedAppConfig() {
  let cfg = { ...memoryConfig };
  const reasonsMap = { ...(cfg.banned_reasons || {}) };
  if (pool) {
    const cfgRes = await pool.query('SELECT config_json FROM radiolink_config WHERE id = 1');
    if (cfgRes.rows.length > 0 && cfgRes.rows[0].config_json) {
      cfg = { ...cfg, ...cfgRes.rows[0].config_json };
    }
    const banRes = await pool.query(`SELECT hardware_id, COALESCE(ban_reason, '') AS ban_reason FROM radiolink_users WHERE is_banned = TRUE`);
    const dbBanned = banRes.rows.map((r) => String(r.hardware_id));
    for (const r of banRes.rows) {
      const hw = String(r.hardware_id || '').trim();
      const rs = String(r.ban_reason || '').trim();
      if (hw && rs) reasonsMap[hw] = rs;
    }
    const existing = Array.isArray(cfg.banned_hardware_ids) ? cfg.banned_hardware_ids.map(String) : [];
    cfg.banned_hardware_ids = Array.from(new Set([...existing, ...dbBanned]));
  } else {
    for (const u of memoryUsers.values()) {
      if (u && u.is_banned && u.hardware_id && u.ban_reason) {
        reasonsMap[String(u.hardware_id)] = String(u.ban_reason);
      }
    }
  }
  cfg.banned_reasons = reasonsMap;
  const servers = await getActiveServerPoolUrls();
  if (servers.length > 0) {
    cfg.primary_relay_url = servers[0];
    cfg.backup_relay_urls = servers.slice(1);
  }
  cfg.role_overrides = await getActiveRoleOverridesMap();
  cfg.callsign_overrides = await getActiveCallsignOverridesMap(60);
  cfg.neon_db_connected = Boolean(pool);
  if (!cfg.emergency_notice) {
    cfg.emergency_notice = { active: false, message: '', severity: 'critical' };
  }
  cfg.app_free_mode = typeof cfg.app_free_mode === 'boolean' ? cfg.app_free_mode : Boolean(memoryConfig.app_free_mode);
  cfg.subscription_policy = sanitizeSubscriptionPolicy(cfg.subscription_policy, memoryConfig.subscription_policy);
  cfg.monetag_ads = sanitizeMonetagAdsConfig(cfg.monetag_ads, memoryConfig.monetag_ads);
  refreshCachedBannedHardwareIds(cfg.banned_hardware_ids, reasonsMap);
  return cfg;
}

function sanitizeHttpAdUrl(raw) {
  const s = String(raw || '').trim().slice(0, 500);
  if (!s) return '';
  return /^https?:\/\/.+/i.test(s) ? s : '';
}

function sanitizeMonetagAdsConfig(raw, fallback = null) {
  const base = fallback && typeof fallback === 'object' ? fallback : {
    enabled: true,
    direct_link_url: '',
    secondary_link_url: '',
    zone_id: '',
    required_watch_sec: 12,
    auto_watch_sec: 8,
    unlock_duration_min: 60,
    bypass_when_app_free: false,
    rotate_links: true,
    smart_auto_enabled: true,
    smart_cooldown_sec: 90,
    screen_change_ad_every_n: 4,
    fm_switch_ad_every_n: 3,
    smart_action_ad_every_n: 5,
    gate_private_room: true,
    gate_fm_radio: true,
    gate_callsign_edit: true,
    gate_area_change: false,
    gate_audio_pro: true
  };
  if (!raw || typeof raw !== 'object') return { ...base };
  const clamp = (val, min, max, defVal) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : defVal;
  };
  const asBool = (val, defVal) => (typeof val === 'boolean' ? val : defVal);
  const cleanZone = String(raw.zone_id ?? base.zone_id ?? '')
    .trim()
    .replace(/[^0-9A-Za-z_-]/g, '')
    .slice(0, 32);
  return {
    enabled: asBool(raw.enabled, Boolean(base.enabled)),
    direct_link_url: raw.direct_link_url !== undefined ? sanitizeHttpAdUrl(raw.direct_link_url) : sanitizeHttpAdUrl(base.direct_link_url),
    secondary_link_url: raw.secondary_link_url !== undefined ? sanitizeHttpAdUrl(raw.secondary_link_url) : sanitizeHttpAdUrl(base.secondary_link_url),
    zone_id: cleanZone,
    required_watch_sec: clamp(raw.required_watch_sec, 5, 60, Number(base.required_watch_sec) || 12),
    auto_watch_sec: clamp(raw.auto_watch_sec, 5, 30, Number(base.auto_watch_sec) || 8),
    unlock_duration_min: clamp(raw.unlock_duration_min, 5, 1440, Number(base.unlock_duration_min) || 60),
    bypass_when_app_free: asBool(raw.bypass_when_app_free, Boolean(base.bypass_when_app_free)),
    rotate_links: asBool(raw.rotate_links, base.rotate_links !== false),
    smart_auto_enabled: asBool(raw.smart_auto_enabled, base.smart_auto_enabled !== false),
    smart_cooldown_sec: clamp(raw.smart_cooldown_sec, 20, 600, Number(base.smart_cooldown_sec) || 90),
    screen_change_ad_every_n: clamp(raw.screen_change_ad_every_n, 0, 30, Number(base.screen_change_ad_every_n ?? 4)),
    fm_switch_ad_every_n: clamp(raw.fm_switch_ad_every_n, 0, 30, Number(base.fm_switch_ad_every_n ?? 3)),
    smart_action_ad_every_n: clamp(raw.smart_action_ad_every_n, 0, 30, Number(base.smart_action_ad_every_n ?? 5)),
    gate_private_room: asBool(raw.gate_private_room, base.gate_private_room !== false),
    gate_fm_radio: asBool(raw.gate_fm_radio, base.gate_fm_radio !== false),
    gate_callsign_edit: asBool(raw.gate_callsign_edit, base.gate_callsign_edit !== false),
    gate_area_change: asBool(raw.gate_area_change, Boolean(base.gate_area_change)),
    gate_audio_pro: asBool(raw.gate_audio_pro, base.gate_audio_pro !== false)
  };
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
  if (typeof newConfig?.app_free_mode === 'boolean') {
    merged.app_free_mode = newConfig.app_free_mode;
  } else {
    merged.app_free_mode = Boolean(merged.app_free_mode);
  }
  if (newConfig && newConfig.monetag_ads && typeof newConfig.monetag_ads === 'object') {
    merged.monetag_ads = sanitizeMonetagAdsConfig(newConfig.monetag_ads, memoryConfig.monetag_ads);
  } else {
    merged.monetag_ads = sanitizeMonetagAdsConfig(merged.monetag_ads, memoryConfig.monetag_ads);
  }
  if (newConfig && newConfig.subscription_policy && typeof newConfig.subscription_policy === 'object') {
    merged.subscription_policy = sanitizeSubscriptionPolicy(newConfig.subscription_policy, memoryConfig.subscription_policy);
  } else {
    merged.subscription_policy = sanitizeSubscriptionPolicy(merged.subscription_policy, memoryConfig.subscription_policy);
  }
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

function parseDbCredentials(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (!/^postgres(ql)?:$/i.test(u.protocol)) return null;
    return {
      host: String(u.hostname || '').toLowerCase(),
      username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
      db: String(u.pathname || '').replace(/^\/+/, '')
    };
  } catch (_) {
    return null;
  }
}

async function resolveAdminSession(pin) {
  const provided = String(pin || '').trim();
  if (!provided) return null;
  if (memoryMasterPinHash) {
    if (hashRolePin(provided) === memoryMasterPinHash) {
      return {
        role: 'super_admin',
        label: 'Master Admin',
        hardware_id: null
      };
    }
  } else if (provided === ADMIN_PIN) {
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
    server_version: SERVER_VERSION,
    platform: PLATFORM_HINT,
    neon_db: Boolean(pool),
    has_app_ads: fs.existsSync(path.join(__dirname, 'app-ads.txt')),
    uptime_sec: Math.round(process.uptime()),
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
    server_version: SERVER_VERSION,
    platform: PLATFORM_HINT,
    neon_db: Boolean(pool),
    db_ok: dbOk,
    has_app_ads: fs.existsSync(path.join(__dirname, 'app-ads.txt')),
    uptime_sec: Math.round(process.uptime()),
    online_sockets: clients.size,
    latency_ms: Date.now() - t0
  });
});

// PingCall Isolated Relay State & HTTP Health/Policy Endpoints
const pingCallSockets = new Map(); // ws -> { uid, pingTag, displayName, roomId, callId, held, isAlive }
const pingCallRooms = new Map(); // roomId -> Set<ws>
const pingCallPolicy = {
  killSwitchActive: false,
  killSwitchMessage: '',
  maintenanceActive: false,
  updatedAtMs: 0,
  updatedByEmail: ''
};
const PINGCALL_MAX_ROOM_PEERS = 8;

function broadcastPingCallRoomPeers(roomId) {
  if (!roomId) return;
  const set = pingCallRooms.get(roomId);
  if (!set || set.size === 0) return;
  const peers = [];
  for (const peerWs of set) {
    const pm = pingCallSockets.get(peerWs);
    if (pm && peerWs.readyState === 1) {
      peers.push({
        uid: pm.uid || '',
        pingTag: pm.pingTag || '',
        displayName: pm.displayName || '',
        held: Boolean(pm.held)
      });
    }
  }
  const encoded = JSON.stringify({
    type: 'pingcall_room_peers',
    roomId,
    peerCount: peers.length,
    peers
  });
  for (const peerWs of set) {
    if (peerWs.readyState === 1) {
      try { peerWs.send(encoded); } catch (_) {}
    }
  }
}

function leavePingCallRoom(ws, meta) {
  if (!meta || !meta.roomId) return;
  const prevRoom = meta.roomId;
  const set = pingCallRooms.get(prevRoom);
  if (set) {
    set.delete(ws);
    if (set.size === 0) {
      pingCallRooms.delete(prevRoom);
    } else {
      broadcastPingCallRoomPeers(prevRoom);
    }
  }
  meta.roomId = '';
  meta.held = false;
}

function joinPingCallRoom(ws, meta, roomId) {
  const cleanRoom = String(roomId || '').trim().slice(0, 128);
  if (meta.roomId && meta.roomId !== cleanRoom) {
    leavePingCallRoom(ws, meta);
  }
  if (!cleanRoom) return true;
  let set = pingCallRooms.get(cleanRoom);
  if (set && !set.has(ws) && set.size >= PINGCALL_MAX_ROOM_PEERS) {
    if (ws.readyState === 1) {
      try {
        ws.send(JSON.stringify({ type: 'pingcall_room_full', roomId: cleanRoom, maxPeers: PINGCALL_MAX_ROOM_PEERS }));
      } catch (_) {}
    }
    return false;
  }
  meta.roomId = cleanRoom;
  if (!set) {
    set = new Set();
    pingCallRooms.set(cleanRoom, set);
  }
  set.add(ws);
  broadcastPingCallRoomPeers(cleanRoom);
  return true;
}

function sendPingCallJsonToUid(targetUid, payloadObj) {
  if (!targetUid) return 0;
  const text = JSON.stringify(payloadObj);
  let delivered = 0;
  for (const [peer, peerMeta] of pingCallSockets.entries()) {
    if (peer.readyState === 1 && peerMeta.uid === targetUid) {
      try {
        peer.send(text);
        delivered++;
      } catch (_) {}
    }
  }
  return delivered;
}

function broadcastPingCallPolicyToAll() {
  const text = JSON.stringify({
    type: 'pingcall_policy_sync',
    ...pingCallPolicy
  });
  for (const [peer] of pingCallSockets.entries()) {
    if (peer.readyState === 1) {
      try { peer.send(text); } catch (_) {}
    }
  }
}

function handlePingCallSocket(ws, _req, parsed) {
  const queryUid = String(parsed.query.uid || '').trim().slice(0, 128);
  const queryRoom = String(parsed.query.room || '').trim().slice(0, 128);
  const meta = {
    uid: queryUid,
    pingTag: String(parsed.query.tag || '').trim().slice(0, 32),
    displayName: String(parsed.query.name || '').trim().slice(0, 60),
    roomId: '',
    callId: String(parsed.query.callId || '').trim().slice(0, 128),
    held: false,
    isAlive: true
  };
  pingCallSockets.set(ws, meta);
  if (queryRoom) {
    joinPingCallRoom(ws, meta, queryRoom);
  }
  ws.on('pong', () => {
    const m = pingCallSockets.get(ws);
    if (m) m.isAlive = true;
  });

  if (ws.readyState === 1) {
    try {
      ws.send(JSON.stringify({
        type: 'pingcall_welcome',
        roomId: meta.roomId,
        killSwitchActive: pingCallPolicy.killSwitchActive,
        killSwitchMessage: pingCallPolicy.killSwitchMessage,
        maintenanceActive: pingCallPolicy.maintenanceActive
      }));
    } catch (_) {}
  }

  ws.on('message', (data, isBinary) => {
    const cur = pingCallSockets.get(ws);
    if (!cur) return;
    cur.isAlive = true;

    if (!isBinary) {
      try {
        const msg = JSON.parse(data.toString('utf8'));
        const type = String(msg.type || '');
        if (type === 'pingcall_auth') {
          if (msg.uid) cur.uid = String(msg.uid).trim().slice(0, 128);
          if (msg.pingTag) cur.pingTag = String(msg.pingTag).trim().slice(0, 32);
          if (msg.displayName) cur.displayName = String(msg.displayName).trim().slice(0, 60);
          if (msg.callId !== undefined) cur.callId = String(msg.callId || '').trim().slice(0, 128);
          if (msg.roomId) joinPingCallRoom(ws, cur, msg.roomId);
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({
              type: 'pingcall_auth_ok',
              uid: cur.uid,
              roomId: cur.roomId,
              killSwitchActive: pingCallPolicy.killSwitchActive,
              killSwitchMessage: pingCallPolicy.killSwitchMessage
            }));
          }
        } else if (type === 'pingcall_join_room') {
          if (msg.callId !== undefined) cur.callId = String(msg.callId || '').trim().slice(0, 128);
          joinPingCallRoom(ws, cur, msg.roomId);
        } else if (type === 'pingcall_leave_room') {
          leavePingCallRoom(ws, cur);
          cur.callId = '';
        } else if (type === 'pingcall_hold' || type === 'pingcall_resume') {
          cur.held = type === 'pingcall_hold';
          if (cur.roomId) {
            broadcastPingCallRoomPeers(cur.roomId);
            const roomSet = pingCallRooms.get(cur.roomId);
            if (roomSet) {
              const encoded = JSON.stringify({
                ...msg,
                fromUid: cur.uid || String(msg.fromUid || ''),
                fromName: cur.displayName || String(msg.fromName || ''),
                serverTsMs: Date.now()
              });
              for (const peer of roomSet) {
                if (peer !== ws && peer.readyState === 1) {
                  try { peer.send(encoded); } catch (_) {}
                }
              }
            }
          }
        } else if (
          type === 'pingcall_call_invite' ||
          type === 'pingcall_ringing' ||
          type === 'pingcall_answer' ||
          type === 'pingcall_decline' ||
          type === 'pingcall_cancel' ||
          type === 'pingcall_hangup' ||
          type === 'pingcall_busy' ||
          type === 'pingcall_chat' ||
          type === 'pingcall_mute_state' ||
          type === 'pingcall_game' ||
          type === 'pingcall_translate' ||
          type === 'pingcall_room_burn'
        ) {
          if (pingCallPolicy.killSwitchActive && type === 'pingcall_call_invite') {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({
                type: 'pingcall_policy_blocked',
                killSwitchActive: true,
                killSwitchMessage: pingCallPolicy.killSwitchMessage || 'Service locked by administrator'
              }));
            }
            return;
          }
          const targetUid = String(msg.targetUid || '').trim().slice(0, 128);
          const forwardPayload = {
            ...msg,
            fromUid: cur.uid || String(msg.fromUid || ''),
            fromTag: cur.pingTag || String(msg.fromTag || ''),
            fromName: cur.displayName || String(msg.fromName || ''),
            serverTsMs: Date.now()
          };
          if (targetUid) {
            sendPingCallJsonToUid(targetUid, forwardPayload);
          } else if (cur.roomId) {
            const roomSet = pingCallRooms.get(cur.roomId);
            if (roomSet) {
              const encoded = JSON.stringify(forwardPayload);
              for (const peer of roomSet) {
                if (peer !== ws && peer.readyState === 1) {
                  try { peer.send(encoded); } catch (_) {}
                }
              }
            }
          }
        } else if (type === 'pingcall_ping') {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'pingcall_pong', tsMs: msg.tsMs || Date.now() }));
          }
        }
      } catch (_) {}
      return;
    }

    if (pingCallPolicy.killSwitchActive || !cur.roomId || cur.held) {
      return;
    }
    const roomSet = pingCallRooms.get(cur.roomId);
    if (!roomSet) return;
    for (const peer of roomSet) {
      if (peer === ws || peer.readyState !== 1) continue;
      const peerMeta = pingCallSockets.get(peer);
      if (peerMeta && peerMeta.held) continue;
      if (peer.bufferedAmount > 65536) continue;
      try {
        peer.send(data, { binary: true });
      } catch (_) {}
    }
  });

  ws.on('close', () => {
    const m = pingCallSockets.get(ws);
    if (m) leavePingCallRoom(ws, m);
    pingCallSockets.delete(ws);
  });
}

app.get('/pingcall/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    service: 'PingCall Voice Relay',
    server_version: SERVER_VERSION,
    online_users: pingCallSockets.size,
    active_rooms: pingCallRooms.size,
    kill_switch_active: pingCallPolicy.killSwitchActive,
    maintenance_active: pingCallPolicy.maintenanceActive,
    uptime_sec: Math.round(process.uptime())
  });
});

app.get('/pingcall/policy', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    ...pingCallPolicy
  });
});

app.post('/pingcall/policy', requireAdminOnlyAuth, (req, res) => {
  const body = req.body || {};
  if (typeof body.killSwitchActive === 'boolean') {
    pingCallPolicy.killSwitchActive = body.killSwitchActive;
  }
  if (typeof body.killSwitchMessage === 'string') {
    pingCallPolicy.killSwitchMessage = body.killSwitchMessage.slice(0, 300);
  }
  if (typeof body.maintenanceActive === 'boolean') {
    pingCallPolicy.maintenanceActive = body.maintenanceActive;
  }
  if (typeof body.updatedByEmail === 'string') {
    pingCallPolicy.updatedByEmail = body.updatedByEmail.slice(0, 180);
  }
  pingCallPolicy.updatedAtMs = Date.now();
  broadcastPingCallPolicyToAll();
  res.json({ ok: true, ...pingCallPolicy });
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

app.get('/app-ads.txt', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  const adsTxtPath = path.join(__dirname, 'app-ads.txt');
  try {
    if (fs.existsSync(adsTxtPath)) {
      return res.send(fs.readFileSync(adsTxtPath, 'utf8'));
    }
  } catch (_) {}
  return res.send('# RadioLink app-ads.txt\n');
});

app.post('/api/presence', async (req, res) => {
  try {
    const info = await upsertUserPresence({
      hardwareId: req.body?.hardware_id,
      callsign: req.body?.callsign,
      district: req.body?.district,
      channelId: req.body?.channel,
      isPrivate: req.body?.is_private,
      roomCode: req.body?.room_code
    });
    const policy = sanitizeSubscriptionPolicy(memoryConfig.subscription_policy);
    res.json({
      ok: true,
      role: info.role,
      callsign: info.callsign,
      is_banned: Boolean(info.isBanned),
      ban_reason: info.banReason || '',
      app_free_mode: Boolean(memoryConfig.app_free_mode),
      subscription: info.subscription || null,
      subscription_policy: policy,
      monetag_ads: sanitizeMonetagAdsConfig(memoryConfig.monetag_ads),
      neon_db: Boolean(pool),
      db_ok: Boolean(pool)
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/report', async (req, res) => {
  try {
    const targetHw = String(req.body?.reported_hardware_id || '').trim();
    const targetRole = targetHw ? await getRoleForHardwareId(targetHw) : 'user';
    if (targetRole === 'admin' || targetRole === 'moderator') {
      return res.status(403).json({ ok: false, error: 'অ্যাডমিন বা মডারেটরকে রিপোর্ট করা যাবে না।' });
    }
    const result = await recordUserReport({
      reportedHardwareId: targetHw,
      reportedCallsign: req.body?.reported_callsign,
      reportedDistrict: req.body?.reported_district,
      reporterHardwareId: req.body?.reporter_hardware_id,
      reporterCallsign: req.body?.reporter_callsign,
      channelId: req.body?.channel,
      reason: req.body?.reason
    });
    if (!result) {
      return res.status(400).json({ ok: false, error: 'অবৈধ রিপোর্ট অনুরোধ।' });
    }
    if (result.alreadyReported) {
      return res.status(409).json({
        ok: false,
        already_reported: true,
        report_count: result.reportCount,
        message: 'আপনি ইতিমধ্যে এই ইউজারকে রিপোর্ট করেছেন।'
      });
    }
    res.json({
      ok: true,
      already_reported: false,
      report_count: result.reportCount,
      auto_muted: result.autoMuted,
      muted_until_ms: result.mutedUntilMs,
      message: result.autoMuted
        ? 'রিপোর্ট গৃহীত! ৪ জন ইউজারের রিপোর্টে ২০ মিনিটের জন্য সাময়িক মিউট করা হয়েছে।'
        : `রিপোর্ট জমা হয়েছে (${result.reportCount}/4)।`
    });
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
    bandwidth_saver: {
      enabled: cfg.radio_bandwidth_saver !== false,
      bitrate_kbps: Number(cfg.radio_stream_bitrate_kbps || 48)
    },
    default_ad: {
      url: String(cfg.radio_default_ad_url || ''),
      announce_bn: String(cfg.radio_default_ad_text || 'আপনি শুনছেন রেডিওলিংক। বর্তমান অনুষ্ঠান শেষ হয়েছে, সাথেই থাকুন!')
    }
  };
}

app.get('/radio/listeners', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, ...getRadioListenersSnapshot() });
});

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

app.post('/admin/radio/settings', requireAdminOnlyAuth, async (req, res) => {
  try {
    const enabled = req.body?.enabled !== false;
    const rawBitrate = Number(req.body?.bitrate_kbps || 48);
    const bitrateKbps = [24, 32, 48, 64, 96, 128].includes(rawBitrate) ? rawBitrate : 48;
    await saveConfigAndBroadcast({
      radio_bandwidth_saver: enabled,
      radio_stream_bitrate_kbps: bitrateKbps
    });
    broadcastTextToAllUsers({ type: 'radio_directory_updated' });
    res.json({ ok: true, enabled, bitrate_kbps: bitrateKbps });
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

// Master PIN Recovery via verified Neon DATABASE_URL proof
app.post('/admin/recover-pin', async (req, res) => {
  try {
    const submittedDbUrl = String(req.body?.database_url || '').trim();
    const newPin = String(req.body?.new_pin || '').trim();
    if (!/^[0-9]{4,8}$/.test(newPin)) {
      return res.status(400).json({ ok: false, error: 'New PIN must be 4 to 8 digits' });
    }
    const serverCreds = parseDbCredentials(DATABASE_URL);
    const userCreds = parseDbCredentials(submittedDbUrl);
    if (!serverCreds || !userCreds) {
      return res.status(403).json({
        ok: false,
        error: 'Neon DATABASE_URL configured on server is required for cryptographic recovery'
      });
    }
    const matched = serverCreds.host === userCreds.host &&
      serverCreds.username === userCreds.username &&
      serverCreds.password === userCreds.password &&
      serverCreds.db === userCreds.db;
    if (!matched) {
      return res.status(403).json({ ok: false, error: 'Neon DATABASE_URL does not match this server' });
    }
    const nextHash = hashRolePin(newPin);
    memoryMasterPinHash = nextHash;
    if (pool) {
      await pool.query(
        `INSERT INTO radiolink_config (id, config_json, updated_at)
         VALUES (2, $1::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE SET config_json = EXCLUDED.config_json, updated_at = NOW()`,
        [JSON.stringify({ master_pin_hash: nextHash, recovered_at: Date.now() })]
      );
    }
    res.json({ ok: true, role: 'super_admin', label: 'Master Admin', neon_db: Boolean(pool) });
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

app.post('/admin/servers/edit', requireAdminOnlyAuth, async (req, res) => {
  try {
    const serverId = Number(req.body?.id || 0);
    const oldUrl = normalizeUrl(req.body?.old_url || '');
    const nextUrl = normalizeUrl(req.body?.url || req.body?.new_url || '');
    if (!nextUrl) return res.status(400).json({ ok: false, error: 'Valid http/https URL required' });
    const platformType = String(req.body?.platform_type || detectPlatform(nextUrl)).toLowerCase();
    const label = String(req.body?.label || '').trim().slice(0, 64);
    const makePrimary = Boolean(req.body?.make_primary);
    const priority = makePrimary
      ? 1
      : (Number.isFinite(Number(req.body?.priority)) ? Math.max(1, Number(req.body?.priority)) : 10);
    const isActive = req.body?.is_active !== false;

    if (pool) {
      if (makePrimary) {
        await pool.query('UPDATE radiolink_servers SET priority = GREATEST(priority + 1, 2) WHERE priority <= 1');
      }
      let updatedRows = 0;
      if (serverId > 0) {
        const upd = await pool.query(
          `UPDATE radiolink_servers SET
             url = $2, platform_type = $3, label = $4, priority = $5, is_active = $6, updated_at = NOW()
           WHERE id = $1`,
          [serverId, nextUrl, platformType, label, priority, isActive]
        );
        updatedRows = upd.rowCount || 0;
      } else if (oldUrl) {
        const upd = await pool.query(
          `UPDATE radiolink_servers SET
             url = $2, platform_type = $3, label = $4, priority = $5, is_active = $6, updated_at = NOW()
           WHERE url = $1`,
          [oldUrl, nextUrl, platformType, label, priority, isActive]
        );
        updatedRows = upd.rowCount || 0;
      }
      if (updatedRows === 0) {
        await pool.query(
          `INSERT INTO radiolink_servers (url, platform_type, label, priority, is_active, updated_at)
           VALUES ($1, $2, $3, $4, $5, NOW())
           ON CONFLICT (url) DO UPDATE SET
             platform_type = EXCLUDED.platform_type,
             label = EXCLUDED.label,
             priority = EXCLUDED.priority,
             is_active = EXCLUDED.is_active,
             updated_at = NOW()`,
          [nextUrl, platformType, label, priority, isActive]
        );
      }
    } else {
      if (makePrimary) {
        for (const s of memoryServers) {
          if (s.priority <= 1) s.priority += 1;
        }
      }
      const idx = serverId > 0
        ? memoryServers.findIndex((s) => s.id === serverId)
        : memoryServers.findIndex((s) => s.url === (oldUrl || nextUrl));
      const item = {
        id: idx >= 0 ? memoryServers[idx].id : memoryServers.length + 1,
        url: nextUrl,
        platform_type: platformType,
        label,
        priority,
        is_active: isActive
      };
      if (idx >= 0) memoryServers[idx] = item; else memoryServers.push(item);
    }

    const cfg = await getMergedAppConfig();
    await saveConfigAndBroadcast(cfg);
    await recordActivityLog({
      hardwareId: req.adminSession?.hardware_id || 'admin',
      callsign: req.adminSession?.label || 'Admin',
      role: req.adminSession?.role || 'admin',
      eventType: 'SERVER_EDIT',
      details: `Server updated: ${nextUrl} (${label || 'No label'}, priority=${priority}, primary=${makePrimary})`
    });
    res.json({ ok: true, url: nextUrl });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/floor-policy', requireAdminOnlyAuth, async (req, res) => {
  try {
    const rawMode = String(req.body?.public_floor_mode || 'smart_fair').trim().toLowerCase();
    const mode = rawMode === 'open_multi' ? 'open_multi' : 'smart_fair';
    const maxSec = Math.min(Math.max(Number(req.body?.public_floor_max_sec || 22) || 22, 10), 60);
    const silenceMs = Math.min(Math.max(Number(req.body?.public_floor_silence_ms || 2800) || 2800, 1500), 10000);

    const cfg = await getMergedAppConfig();
    cfg.public_floor_mode = mode;
    cfg.public_floor_max_sec = maxSec;
    cfg.public_floor_silence_ms = silenceMs;
    await saveConfigAndBroadcast(cfg);

    if (mode === 'open_multi') {
      for (const ch of Array.from(activePublicFloorByChannel.keys())) {
        releasePublicFloor(ch, 'mode_open_multi');
      }
    }
    await recordActivityLog({
      hardwareId: req.adminSession?.hardware_id || 'admin',
      callsign: req.adminSession?.label || 'Admin',
      role: req.adminSession?.role || 'admin',
      eventType: 'FLOOR_POLICY_UPDATE',
      details: `Public floor mode=${mode}, max=${maxSec}s, silence=${silenceMs}ms`
    });
    res.json({
      ok: true,
      public_floor_mode: mode,
      public_floor_max_sec: maxSec,
      public_floor_silence_ms: silenceMs
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/admin/dashboard-stats', requireAnyStaffAuth, async (_req, res) => {
  try {
    const onlineHwIds = new Set();
    let publicClients = 0;
    let privateClients = 0;
    const activeChannelsSet = new Set();
    for (const meta of clients.values()) {
      if (!meta.isAdmin) {
        if (meta.hardwareId) onlineHwIds.add(String(meta.hardwareId));
        if (meta.roomCode) privateClients++; else publicClients++;
        activeChannelsSet.add(meta.channel || 1);
      }
    }
    const radioSnap = getRadioListenersSnapshot();
    const cfg = await getMergedAppConfig();
    const nowMs = Date.now();

    let totalUsers = memoryUsers.size;
    let reportedUsers = 0;
    let mutedUsers = 0;
    let paidUsers = 0;
    let expiredUsers = 0;
    let totalPaymentsAmount = 0;
    let unclaimedPayments = 0;
    let unusedVouchers = 0;
    let bannedUsers = (cfg.banned_hardware_ids || []).length;
    let totalServers = memoryServers.filter((s) => s.is_active).length;

    if (pool) {
      const uStats = await pool.query(`
        SELECT
          COUNT(*)::int AS total_users,
          COUNT(*) FILTER (WHERE report_count > 0)::int AS reported_users,
          COUNT(*) FILTER (WHERE muted_until_ms > $1)::int AS muted_users,
          COUNT(*) FILTER (WHERE is_banned = TRUE)::int AS banned_users,
          COUNT(*) FILTER (WHERE is_paid = TRUE AND valid_until > NOW())::int AS paid_users,
          COUNT(*) FILTER (WHERE role = 'user' AND (valid_until IS NULL OR valid_until <= NOW()))::int AS expired_users
        FROM radiolink_users
      `, [nowMs]);
      const row = uStats.rows[0] || {};
      totalUsers = Number(row.total_users || 0);
      reportedUsers = Number(row.reported_users || 0);
      mutedUsers = Number(row.muted_users || 0);
      paidUsers = Number(row.paid_users || 0);
      expiredUsers = Number(row.expired_users || 0);
      bannedUsers = Math.max(Number(row.banned_users || 0), (cfg.banned_hardware_ids || []).length);
      const sCount = await pool.query('SELECT COUNT(*)::int AS cnt FROM radiolink_servers WHERE is_active = TRUE');
      totalServers = Number(sCount.rows[0]?.cnt || 0);
      const pStats = await pool.query(`
        SELECT
          COALESCE(SUM(amount), 0)::numeric(12,2) AS total_amount,
          COUNT(*) FILTER (WHERE is_claimed = FALSE)::int AS unclaimed_cnt
        FROM radiolink_payments
      `);
      totalPaymentsAmount = Number(pStats.rows[0]?.total_amount || 0);
      unclaimedPayments = Number(pStats.rows[0]?.unclaimed_cnt || 0);
      const vStats = await pool.query(`SELECT COUNT(*)::int AS unused_cnt FROM radiolink_vouchers WHERE is_used = FALSE`);
      unusedVouchers = Number(vStats.rows[0]?.unused_cnt || 0);
    } else {
      for (const u of memoryUsers.values()) {
        if ((u.report_count || 0) > 0) reportedUsers++;
        if ((u.muted_until_ms || 0) > nowMs) mutedUsers++;
        const expMs = u.valid_until ? new Date(u.valid_until).getTime() : (nowMs + 86400000);
        if (u.is_paid && expMs > nowMs) paidUsers++;
        if ((u.role || 'user') === 'user' && expMs <= nowMs) expiredUsers++;
      }
      for (const p of memoryPayments.values()) {
        totalPaymentsAmount += Number(p.amount || 0);
        if (!p.is_claimed) unclaimedPayments++;
      }
      for (const v of memoryVouchers.values()) {
        if (!v.is_used) unusedVouchers++;
      }
    }

    const floorPolicy = getPublicFloorPolicy();
    res.json({
      ok: true,
      db_connected: Boolean(pool),
      online_sockets: clients.size,
      online_unique_users: onlineHwIds.size,
      public_sockets: publicClients,
      private_room_sockets: privateClients,
      radio_listeners: radioSnap.total || 0,
      active_channels: activeChannelsSet.size,
      total_users: totalUsers,
      reported_users: reportedUsers,
      muted_users: mutedUsers,
      banned_users: bannedUsers,
      paid_users: paidUsers,
      expired_users: expiredUsers,
      total_payments_amount: totalPaymentsAmount,
      unclaimed_payments: unclaimedPayments,
      unused_vouchers: unusedVouchers,
      app_free_mode: Boolean(cfg.app_free_mode),
      subscription_enabled: Boolean(cfg.subscription_policy?.enabled),
      monetag_enabled: Boolean(cfg.monetag_ads?.enabled),
      monetag_ads: sanitizeMonetagAdsConfig(cfg.monetag_ads),
      total_servers: totalServers,
      system_shutdown: Boolean(cfg.system_shutdown),
      public_floor_mode: floorPolicy.mode,
      public_floor_max_sec: floorPolicy.maxSec,
      public_floor_silence_ms: floorPolicy.silenceMs,
      emergency_notice: cfg.emergency_notice || { active: false, message: '', severity: 'critical', updated_at: 0 }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/emergency-notice', requireAnyStaffAuth, async (req, res) => {
  try {
    const active = Boolean(req.body?.active);
    const message = String(req.body?.message || '').trim();
    const severity = String(req.body?.severity || 'critical').trim();
    const updatedAt = Date.now();

    const cfg = await getMergedAppConfig();
    cfg.emergency_notice = {
      active,
      message,
      severity,
      updated_at: updatedAt
    };
    await saveConfigAndBroadcast(cfg);

    broadcastTextToAllUsers({
      type: 'emergency_notice',
      active,
      message,
      severity,
      updated_at: updatedAt,
      emergency_notice: cfg.emergency_notice
    });

    await recordActivityLog({
      hardwareId: req.adminSession?.hardware_id || 'admin',
      callsign: req.adminSession?.label || 'Admin',
      role: req.adminSession?.role || 'admin',
      eventType: 'EMERGENCY_NOTICE',
      details: active ? `Emergency Notice Broadcast: ${message} (${severity})` : 'Emergency Notice Cleared'
    });

    res.json({ ok: true, emergency_notice: cfg.emergency_notice });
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
    const roleId = Number(req.body?.id || 0);
    const hwId = String(req.body?.hardware_id || '').trim() || null;
    const roleRaw = String(req.body?.role || 'moderator').trim().toLowerCase();
    const role = roleRaw === 'admin' ? 'admin' : 'moderator';
    const label = String(req.body?.label || (role === 'admin' ? 'Admin' : 'Moderator')).trim().slice(0, 64);
    const rawPin = String(req.body?.pin || '').trim();
    const pinHash = rawPin ? hashRolePin(rawPin) : '';
    const isActive = req.body?.is_active !== false;

    if (roleId <= 0 && !hwId && !pinHash) {
      return res.status(400).json({ ok: false, error: 'Either id, hardware_id, or pin is required' });
    }
    if (rawPin && ((memoryMasterPinHash && hashRolePin(rawPin) === memoryMasterPinHash) || (!memoryMasterPinHash && rawPin === ADMIN_PIN))) {
      return res.status(400).json({ ok: false, error: 'Cannot reuse Master Admin PIN for role entry' });
    }

    let resolvedHwId = hwId;
    if (pool) {
      if (roleId > 0) {
        const upd = await pool.query(
          `UPDATE radiolink_roles SET
             hardware_id = CASE WHEN $6 IS NOT NULL THEN $6 ELSE hardware_id END,
             role = $2,
             label = $3,
             pin_hash = CASE WHEN $4 <> '' THEN $4 ELSE pin_hash END,
             is_active = $5,
             updated_at = NOW()
           WHERE id = $1
           RETURNING hardware_id`,
          [roleId, role, label, pinHash, isActive, hwId]
        );
        if (upd.rows.length > 0 && upd.rows[0].hardware_id) {
          resolvedHwId = String(upd.rows[0].hardware_id).trim();
        }
      } else if (hwId) {
        await pool.query(
          `INSERT INTO radiolink_roles (hardware_id, role, label, pin_hash, created_by, is_active, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, NOW())
           ON CONFLICT (hardware_id) DO UPDATE SET
             role = EXCLUDED.role,
             label = EXCLUDED.label,
             pin_hash = CASE WHEN EXCLUDED.pin_hash <> '' THEN EXCLUDED.pin_hash ELSE radiolink_roles.pin_hash END,
             is_active = EXCLUDED.is_active,
             updated_at = NOW()`,
          [hwId, role, label, pinHash, req.adminSession.role, isActive]
        );
      } else {
        await pool.query(
          `INSERT INTO radiolink_roles (hardware_id, role, label, pin_hash, created_by, is_active)
           VALUES (NULL, $1, $2, $3, $4, $5)`,
          [role, label, pinHash, req.adminSession.role, isActive]
        );
      }
      if (resolvedHwId) {
        const cs = isActive ? (role === 'admin' ? 'Admin' : 'Moderator') : await allocateUniqueTacticalCallsign(resolvedHwId);
        const effRole = isActive ? role : 'user';
        await pool.query(
          `UPDATE radiolink_users SET role = $2, callsign = $3 WHERE hardware_id = $1`,
          [resolvedHwId, effRole, cs]
        );
      }
    } else {
      let existing = roleId > 0
        ? memoryRoles.get(roleId)
        : (hwId ? Array.from(memoryRoles.values()).find((r) => r.hardware_id === hwId) : null);
      if (existing) {
        if (hwId) existing.hardware_id = hwId;
        existing.role = role;
        existing.label = label;
        if (pinHash) existing.pin_hash = pinHash;
        existing.is_active = isActive;
        if (existing.hardware_id) resolvedHwId = existing.hardware_id;
      } else {
        const id = nextMemoryRoleId++;
        memoryRoles.set(id, {
          id,
          hardware_id: hwId,
          role,
          label,
          pin_hash: pinHash,
          created_by: req.adminSession.role,
          is_active: isActive,
          created_ms: Date.now()
        });
      }
    }

    const affectedChannels = new Set();
    if (resolvedHwId) {
      for (const [, meta] of clients.entries()) {
        if (meta.hardwareId === resolvedHwId) {
          meta.role = isActive ? role : 'user';
          meta.callsign = isActive ? (role === 'admin' ? 'Admin' : 'Moderator') : computeTacticalCallsign(resolvedHwId);
          affectedChannels.add(meta.channel);
        }
      }
    }
    const overrides = await getActiveRoleOverridesMap();
    memoryConfig.role_overrides = overrides;
    broadcastTextToAllUsers({ type: 'channel_roles', roles: overrides, callsigns: {}, db_ok: Boolean(pool) });
    if (resolvedHwId) {
      notifyUserRoleChange(
        resolvedHwId,
        isActive ? role : 'user',
        isActive ? (role === 'admin' ? 'Admin' : 'Moderator') : computeTacticalCallsign(resolvedHwId)
      );
    }
    for (const ch of affectedChannels) {
      broadcastChannelPeerCount(ch);
    }
    res.json({ ok: true, id: roleId, hardware_id: resolvedHwId || '', role, label, is_active: isActive });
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
app.get('/admin/users', requireAnyStaffAuth, async (req, res) => {
  try {
    const rawLimit = Number.parseInt(String(req.query?.limit || '5000'), 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 10000) : 5000;
    const rawOffset = Number.parseInt(String(req.query?.offset || '0'), 10);
    const offset = Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0;
    const q = String(req.query?.q || '').trim().toLowerCase();

    const onlineMetaByHw = new Map();
    for (const meta of clients.values()) {
      if (!meta.isAdmin && !meta.isStealthMonitor && meta.hardwareId) {
        onlineMetaByHw.set(String(meta.hardwareId), meta);
      }
    }
    const roleMap = await getActiveRoleOverridesMap();
    const nowMs = Date.now();
    if (pool) {
      const hasSearch = q.length > 0;
      const likeParam = `%${q}%`;
      const countRes = hasSearch
        ? await pool.query(
            `SELECT COUNT(*)::int AS total
             FROM radiolink_users
             WHERE LOWER(COALESCE(callsign, '')) LIKE $1
                OR LOWER(hardware_id) LIKE $1
                OR LOWER(COALESCE(district, '')) LIKE $1
                OR LOWER(COALESCE(room_code, '')) LIKE $1
                OR LOWER(COALESCE(ban_reason, '')) LIKE $1`,
            [likeParam]
          )
        : await pool.query(`SELECT COUNT(*)::int AS total FROM radiolink_users`);
      const totalCount = Number(countRes.rows?.[0]?.total || 0);

      const querySql = hasSearch
        ? `SELECT hardware_id, callsign, district, role, channel_id, is_private, COALESCE(room_code, '') AS room_code,
                  report_count, is_banned, COALESCE(ban_reason, '') AS ban_reason,
                  COALESCE(muted_until_ms, 0) AS muted_until_ms,
                  COALESCE(subscription_tier, 'trial') AS subscription_tier,
                  valid_until,
                  COALESCE(is_paid, FALSE) AS is_paid,
                  EXTRACT(EPOCH FROM first_seen_at) * 1000 AS first_seen_ms,
                  EXTRACT(EPOCH FROM last_seen_at) * 1000 AS last_seen_ms
           FROM radiolink_users
           WHERE LOWER(COALESCE(callsign, '')) LIKE $1
              OR LOWER(hardware_id) LIKE $1
              OR LOWER(COALESCE(district, '')) LIKE $1
              OR LOWER(COALESCE(room_code, '')) LIKE $1
              OR LOWER(COALESCE(ban_reason, '')) LIKE $1
           ORDER BY last_seen_at DESC NULLS LAST, first_seen_at DESC, hardware_id ASC
           LIMIT $2 OFFSET $3`
        : `SELECT hardware_id, callsign, district, role, channel_id, is_private, COALESCE(room_code, '') AS room_code,
                  report_count, is_banned, COALESCE(ban_reason, '') AS ban_reason,
                  COALESCE(muted_until_ms, 0) AS muted_until_ms,
                  COALESCE(subscription_tier, 'trial') AS subscription_tier,
                  valid_until,
                  COALESCE(is_paid, FALSE) AS is_paid,
                  EXTRACT(EPOCH FROM first_seen_at) * 1000 AS first_seen_ms,
                  EXTRACT(EPOCH FROM last_seen_at) * 1000 AS last_seen_ms
           FROM radiolink_users
           ORDER BY last_seen_at DESC NULLS LAST, first_seen_at DESC, hardware_id ASC
           LIMIT $1 OFFSET $2`;
      const queryParams = hasSearch ? [likeParam, limit, offset] : [limit, offset];
      const result = await pool.query(querySql, queryParams);

      const users = result.rows.map((r) => {
        const hw = String(r.hardware_id);
        const effRole = roleMap[hw] || r.role || 'user';
        const displayCallsign =
          effRole === 'admin' ? 'Admin'
            : effRole === 'moderator' ? 'Moderator'
            : (isValidTacticalCallsign(r.callsign) ? r.callsign : computeTacticalCallsign(hw));
        const mutedUntil = Number(r.muted_until_ms || 0);
        if (mutedUntil > nowMs) memoryMutedUsers.set(hw, mutedUntil);
        const liveMeta = onlineMetaByHw.get(hw);
        const effChannelId = liveMeta ? Number(liveMeta.channel || 1) : Number(r.channel_id || 1);
        const effRoomCode = liveMeta ? String(liveMeta.roomCode || '') : String(r.room_code || '');
        const effPrivate = liveMeta ? Boolean(liveMeta.isPrivate || effRoomCode) : Boolean(r.is_private || effRoomCode);
        const isStaffUser = effRole === 'admin' || effRole === 'moderator';
        const validUntilMs = r.valid_until ? new Date(r.valid_until).getTime() : (nowMs + 86400000);
        const isValid = isStaffUser || validUntilMs > nowMs;
        const daysLeft = isStaffUser ? 9999 : Math.max(0, Math.ceil((validUntilMs - nowMs) / 86400000));
        return {
          hardware_id: hw,
          callsign: displayCallsign,
          district: (liveMeta && liveMeta.district) ? liveMeta.district : (r.district || 'US'),
          role: effRole,
          channel_id: effChannelId,
          is_private: effPrivate,
          room_code: effRoomCode,
          report_count: Number(r.report_count || 0),
          is_banned: Boolean(r.is_banned),
          ban_reason: String(r.ban_reason || ''),
          muted_until_ms: mutedUntil > nowMs ? mutedUntil : 0,
          subscription_tier: isStaffUser ? 'vip' : String(r.subscription_tier || 'trial'),
          valid_until_ms: validUntilMs,
          is_paid: isStaffUser || Boolean(r.is_paid),
          is_valid: isValid,
          days_left: daysLeft,
          first_seen_ms: Math.round(Number(r.first_seen_ms || 0)),
          last_seen_ms: Math.round(Number(r.last_seen_ms || 0)),
          is_online: Boolean(liveMeta)
        };
      });
      return res.json({
        ok: true,
        db_connected: true,
        total_count: totalCount,
        limit,
        offset,
        has_more: offset + users.length < totalCount,
        users
      });
    } else {
      const allUsers = Array.from(memoryUsers.values())
        .map((u) => {
          const effRole = roleMap[u.hardware_id] || u.role || 'user';
          const mutedUntil = Number(u.muted_until_ms || memoryMutedUsers.get(u.hardware_id) || 0);
          const liveMeta = onlineMetaByHw.get(String(u.hardware_id));
          const effRoomCode = liveMeta ? String(liveMeta.roomCode || '') : String(u.room_code || '');
          const effChannelId = liveMeta ? Number(liveMeta.channel || 1) : Number(u.channel_id || 1);
          const effPrivate = liveMeta ? Boolean(liveMeta.isPrivate || effRoomCode) : Boolean(u.is_private || effRoomCode);
          const isStaffUser = effRole === 'admin' || effRole === 'moderator';
          const validUntilMs = u.valid_until ? new Date(u.valid_until).getTime() : (nowMs + 86400000);
          const isValid = isStaffUser || validUntilMs > nowMs;
          const daysLeft = isStaffUser ? 9999 : Math.max(0, Math.ceil((validUntilMs - nowMs) / 86400000));
          return {
            ...u,
            channel_id: effChannelId,
            is_private: effPrivate,
            room_code: effRoomCode,
            role: effRole,
            callsign: effRole === 'admin' ? 'Admin' : effRole === 'moderator' ? 'Moderator' : u.callsign,
            ban_reason: String(u.ban_reason || ''),
            muted_until_ms: mutedUntil > nowMs ? mutedUntil : 0,
            subscription_tier: isStaffUser ? 'vip' : String(u.subscription_tier || 'trial'),
            valid_until_ms: validUntilMs,
            is_paid: isStaffUser || Boolean(u.is_paid),
            is_valid: isValid,
            days_left: daysLeft,
            is_online: Boolean(liveMeta)
          };
        })
        .filter((u) => {
          if (!q) return true;
          return (
            String(u.callsign || '').toLowerCase().includes(q) ||
            String(u.hardware_id || '').toLowerCase().includes(q) ||
            String(u.district || '').toLowerCase().includes(q) ||
            String(u.room_code || '').toLowerCase().includes(q) ||
            String(u.ban_reason || '').toLowerCase().includes(q)
          );
        })
        .sort((a, b) => (b.last_seen_ms || 0) - (a.last_seen_ms || 0) || (b.first_seen_ms || 0) - (a.first_seen_ms || 0) || String(a.hardware_id).localeCompare(String(b.hardware_id)));
      const totalCount = allUsers.length;
      const users = allUsers.slice(offset, offset + limit);
      return res.json({
        ok: true,
        db_connected: false,
        total_count: totalCount,
        limit,
        offset,
        has_more: offset + users.length < totalCount,
        users
      });
    }
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/admin/live-rooms', requireAnyStaffAuth, (_req, res) => {
  try {
    const nowMs = Date.now();
    const scopeMap = new Map();
    for (const [client, meta] of clients.entries()) {
      if (meta.isAdmin || meta.isStealthMonitor || client.readyState !== 1) continue;
      const roomCode = normalizeRoomCode(meta.roomCode);
      const isPrivate = Boolean(roomCode || meta.isPrivate);
      const rawCh = Number(meta.channel || 1);
      const ch = isPrivate && roomCode
        ? (rawCh >= 1 && rawCh <= 16 ? rawCh : roomChannelId(roomCode))
        : (rawCh >= 1 ? rawCh : 1);
      const roomType = isPrivate ? 'private' : (ch >= 10001 ? 'area_postal' : 'global_public');
      const postalCode = (!isPrivate && ch >= 10001) ? String(ch - 10000).padStart(4, '0') : '';
      const scopeKey = isPrivate ? `PRIV:${roomCode || ch}` : `PUB:${ch}`;
      if (!scopeMap.has(scopeKey)) {
        scopeMap.set(scopeKey, {
          channel_id: ch,
          room_code: roomCode,
          is_private: isPrivate,
          room_type: roomType,
          postal_code: postalCode,
          usersByHw: new Map(),
          anonCount: 0
        });
      }
      const bucket = scopeMap.get(scopeKey);
      const hw = meta.hardwareId ? String(meta.hardwareId).trim() : '';
      if (hw) {
        bucket.usersByHw.set(hw, {
          hardware_id: hw,
          callsign: meta.callsign || hw,
          role: meta.role || 'user',
          district: meta.district || 'অজানা এলাকা'
        });
      } else {
        bucket.anonCount += 1;
      }
    }
    const rooms = Array.from(scopeMap.values())
      .map((b) => {
        const users = Array.from(b.usersByHw.values());
        const districtsSet = Array.from(new Set(users.map(u => u.district).filter(Boolean)));
        const areaSummary = b.postal_code
          ? `পোস্টাল ${b.postal_code}${districtsSet.length > 0 ? ` (${districtsSet.join(', ')})` : ''}`
          : (districtsSet.length > 0 ? districtsSet.join(', ') : (b.room_type === 'global_public' ? 'গ্লোবাল পাবলিক' : 'সাধারণ এলাকা'));

        let activeSpeaker = null;
        if (b.is_private && b.room_code) {
          const privSpk = activePrivateSpeakerByRoom.get(b.room_code);
          if (privSpk && (nowMs - privSpk.lastPacketAtMs) <= 3000) {
            activeSpeaker = {
              hardware_id: privSpk.hardwareId,
              callsign: privSpk.callsign,
              role: privSpk.role,
              started_at_ms: privSpk.startedAtMs
            };
          } else if (privSpk) {
            activePrivateSpeakerByRoom.delete(b.room_code);
          }
        } else {
          const floor = activePublicFloorByChannel.get(b.channel_id);
          if (floor && (nowMs - floor.lastPacketAtMs) <= 3500) {
            activeSpeaker = {
              hardware_id: floor.hardwareId,
              callsign: floor.callsign,
              role: floor.role,
              started_at_ms: floor.startedAtMs
            };
          }
        }

        return {
          channel_id: b.channel_id,
          room_code: b.room_code,
          is_private: b.is_private,
          room_type: b.room_type,
          postal_code: b.postal_code,
          area_summary: areaSummary,
          user_count: users.length + b.anonCount,
          active_speaker: activeSpeaker,
          users
        };
      })
      .sort((a, b) => {
        const rank = (r) => (r.room_type === 'global_public' ? 0 : r.room_type === 'area_postal' ? 1 : 2);
        if (rank(a) !== rank(b)) return rank(a) - rank(b);
        return b.user_count - a.user_count || a.channel_id - b.channel_id;
      });
    res.json({ ok: true, rooms, total_rooms: rooms.length });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/users/edit', requireAnyStaffAuth, async (req, res) => {
  try {
    const hwId = String(req.body?.hardware_id || '').trim();
    if (!hwId) return res.status(400).json({ ok: false, error: 'hardware_id required' });

    const targetRole = await getRoleForHardwareId(hwId);
    const callerRole = req.adminSession.role;
    if (targetRole === 'admin' && callerRole !== 'super_admin') {
      return res.status(403).json({ ok: false, error: 'Only Master Admin can edit an Admin account' });
    }
    if (targetRole === 'moderator' && callerRole !== 'super_admin' && callerRole !== 'admin') {
      return res.status(403).json({ ok: false, error: 'Only Admin can edit a Moderator account' });
    }

    const reqCallsign = req.body?.callsign !== undefined ? String(req.body.callsign).trim() : null;
    const reqDistrict = req.body?.district !== undefined ? String(req.body.district).trim() : null;
    const resetReports = Boolean(req.body?.reset_reports);
    const hasMuteChange = req.body?.mute_minutes !== undefined || req.body?.permanent_mute !== undefined;
    const hasBanChange = req.body?.is_banned !== undefined;
    const banReason = String(req.body?.ban_reason || '').trim().slice(0, 140);

    let updatedCallsign = null;
    if (reqCallsign !== null && reqCallsign.length > 0 && targetRole === 'user') {
      if (!isValidTacticalCallsign(reqCallsign)) {
        return res.status(400).json({ ok: false, error: 'Invalid callsign (2-24 English letters/numbers)' });
      }
      const lower = reqCallsign.toLowerCase();
      if (lower.includes('admin') || lower.includes('moderator') || /\bmod\b/.test(lower)) {
        return res.status(400).json({ ok: false, error: 'Cannot use Admin/Moderator callsign' });
      }
      if (pool) {
        const conflict = await pool.query(
          `SELECT 1 FROM radiolink_users WHERE LOWER(callsign) = LOWER($1) AND hardware_id <> $2 LIMIT 1`,
          [reqCallsign, hwId]
        );
        if (conflict.rows.length > 0) {
          return res.status(409).json({ ok: false, error: 'Callsign already taken by another user' });
        }
        await pool.query('UPDATE radiolink_users SET callsign = $2 WHERE hardware_id = $1', [hwId, reqCallsign]);
      } else {
        for (const [k, u] of memoryUsers.entries()) {
          if (k !== hwId && String(u.callsign || '').toLowerCase() === lower) {
            return res.status(409).json({ ok: false, error: 'Callsign already taken by another user' });
          }
        }
        if (memoryUsers.has(hwId)) memoryUsers.get(hwId).callsign = reqCallsign;
      }
      updatedCallsign = reqCallsign;
    }

    if (reqDistrict !== null && reqDistrict.length > 0) {
      if (pool) {
        await pool.query('UPDATE radiolink_users SET district = $2 WHERE hardware_id = $1', [hwId, reqDistrict]);
      } else if (memoryUsers.has(hwId)) {
        memoryUsers.get(hwId).district = reqDistrict;
      }
    }

    if (resetReports) {
      if (pool) {
        await pool.query('DELETE FROM radiolink_reports WHERE reported_hardware_id = $1', [hwId]);
        await pool.query('UPDATE radiolink_users SET report_count = 0 WHERE hardware_id = $1', [hwId]);
      } else if (memoryUsers.has(hwId)) {
        const u = memoryUsers.get(hwId);
        u.report_count = 0;
        if (u.reporters) u.reporters.clear();
      }
    }

    if (hasMuteChange) {
      const perm = Boolean(req.body?.permanent_mute) || Number(req.body?.mute_minutes) === -1;
      const mins = Number(req.body?.mute_minutes ?? 0);
      const mutedUntilMs = perm
        ? Date.now() + 100 * 365 * 24 * 60 * 60 * 1000
        : (mins > 0 ? Date.now() + Math.min(mins, 525600) * 60 * 1000 : 0);
      memoryMutedUsers.set(hwId, mutedUntilMs);
      if (pool) {
        await pool.query('UPDATE radiolink_users SET muted_until_ms = $2 WHERE hardware_id = $1', [hwId, mutedUntilMs]);
      } else if (memoryUsers.has(hwId)) {
        memoryUsers.get(hwId).muted_until_ms = mutedUntilMs;
      }
      for (const [client, meta] of clients.entries()) {
        if (meta.hardwareId === hwId && client.readyState === 1) {
          if (mutedUntilMs > 0) releasePublicFloorIfHeldBy(meta.channel, hwId, 'admin_edit_mute');
          try { client.send(JSON.stringify({ type: 'user_muted', muted_until_ms: mutedUntilMs })); } catch (_) {}
        }
      }
    }

    if (hasBanChange) {
      const shouldBan = Boolean(req.body?.is_banned);
      const cfg = await getMergedAppConfig();
      const set = new Set((cfg.banned_hardware_ids || []).map(String));
      if (shouldBan) set.add(hwId); else set.delete(hwId);
      if (pool) {
        await pool.query(
          `UPDATE radiolink_users SET is_banned = $2, ban_reason = CASE WHEN $2 THEN $3 ELSE '' END WHERE hardware_id = $1`,
          [hwId, shouldBan, banReason]
        );
      } else if (memoryUsers.has(hwId)) {
        memoryUsers.get(hwId).is_banned = shouldBan;
        memoryUsers.get(hwId).ban_reason = shouldBan ? banReason : '';
      }
      cfg.banned_hardware_ids = Array.from(set);
      if (!cfg.banned_reasons || typeof cfg.banned_reasons !== 'object') cfg.banned_reasons = {};
      if (shouldBan && banReason) cfg.banned_reasons[hwId] = banReason;
      else if (!shouldBan) delete cfg.banned_reasons[hwId];
      await saveConfigAndBroadcast(cfg);
      if (shouldBan) {
        notifyDeviceBanned(hwId, banReason);
      }
    }

    if (updatedCallsign || reqDistrict) {
      const affectedChannels = new Set();
      for (const [, meta] of clients.entries()) {
        if (meta.hardwareId === hwId) {
          if (updatedCallsign) meta.callsign = updatedCallsign;
          if (reqDistrict) meta.district = reqDistrict;
          affectedChannels.add(meta.channel);
        }
      }
      if (updatedCallsign) {
        const roles = await getActiveRoleOverridesMap();
        broadcastTextToAllUsers({
          type: 'channel_roles',
          roles,
          callsigns: { [hwId]: updatedCallsign },
          db_ok: Boolean(pool)
        });
        notifyUserRoleChange(hwId, targetRole, updatedCallsign);
      }
      for (const ch of affectedChannels) broadcastChannelPeerCount(ch);
    }

    await recordActivityLog({
      hardwareId: hwId,
      callsign: updatedCallsign || '',
      role: targetRole,
      eventType: 'ADMIN_USER_EDIT',
      details: `Edited by ${req.adminSession?.label || 'Staff'}`
    });

    res.json({ ok: true, hardware_id: hwId });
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

app.post('/api/user/change-callsign', async (req, res) => {
  try {
    const hwId = String(req.body?.hardware_id || '').trim();
    const newCallsign = String(req.body?.callsign || '').trim();
    if (!hwId) return res.status(400).json({ ok: false, error: 'hardware_id required' });
    if (!isValidTacticalCallsign(newCallsign)) {
      return res.status(400).json({ ok: false, error: 'অবৈধ নাম (২-২৪ ইংরেজি অক্ষর ও সংখ্যা দিন)' });
    }
    const lower = newCallsign.toLowerCase();
    if (lower.includes('admin') || lower.includes('moderator') || /\bmod\b/.test(lower)) {
      return res.status(400).json({ ok: false, error: 'অ্যাডমিন বা মডারেটর সংক্রান্ত নাম ব্যবহার নিষিদ্ধ।' });
    }

    if (pool) {
      const userRow = await pool.query(
        `SELECT last_callsign_change_at, role FROM radiolink_users WHERE hardware_id = $1 LIMIT 1`,
        [hwId]
      );
      if (userRow.rows.length > 0) {
        if (userRow.rows[0].role === 'admin' || userRow.rows[0].role === 'moderator') {
          return res.status(403).json({ ok: false, error: 'অ্যাডমিন বা মডারেটর অ্যাকাউন্ট এই পদ্ধতিতে নাম পরিবর্তন করতে পারে না।' });
        }
      }

      const conflict = await pool.query(
        `SELECT 1 FROM radiolink_users WHERE LOWER(callsign) = LOWER($1) AND hardware_id <> $2 LIMIT 1`,
        [newCallsign, hwId]
      );
      if (conflict.rows.length > 0) {
        return res.status(409).json({ ok: false, error: 'এই নামটি ইতিমধ্যে অন্য কোনো ইউজারের দ্বারা ব্যবহৃত হচ্ছে। অন্য নাম দিন।' });
      }

      await pool.query(
        `INSERT INTO radiolink_users (hardware_id, callsign, role, first_seen_at, last_seen_at, last_callsign_change_at)
         VALUES ($1, $2, 'user', NOW(), NOW(), NOW())
         ON CONFLICT (hardware_id) DO UPDATE SET 
           callsign = EXCLUDED.callsign, 
           last_callsign_change_at = NOW(),
           last_seen_at = NOW()`,
        [hwId, newCallsign]
      );
    } else {
      const prev = memoryUsers.get(hwId);
      if (prev) {
        if (prev.role === 'admin' || prev.role === 'moderator') {
          return res.status(403).json({ ok: false, error: 'অ্যাডমিন বা মডারেটর অ্যাকাউন্ট এই পদ্ধতিতে নাম পরিবর্তন করতে পারে না।' });
        }
      }
      for (const [k, u] of memoryUsers.entries()) {
        if (k !== hwId && String(u.callsign || '').toLowerCase() === newCallsign.toLowerCase()) {
          return res.status(409).json({ ok: false, error: 'এই নামটি ইতিমধ্যে অন্য কোনো ইউজারের দ্বারা ব্যবহৃত হচ্ছে। অন্য নাম দিন।' });
        }
      }
      const userRecord = prev || {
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
      userRecord.callsign = newCallsign;
      userRecord.lastChangeMs = Date.now();
      memoryUsers.set(hwId, userRecord);
    }

    const affectedScopes = new Map();
    for (const [, meta] of clients.entries()) {
      if (meta.hardwareId === hwId) {
        meta.callsign = newCallsign;
        affectedScopes.set(`${meta.channel}:${meta.roomCode || ''}`, [meta.channel, meta.roomCode || '']);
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
    for (const [ch, room] of affectedScopes.values()) {
      broadcastChannelPeerCount(ch, room);
    }
    await recordActivityLog({
      hardwareId: hwId,
      callsign: newCallsign,
      role: 'user',
      eventType: 'USER_RENAME',
      details: `User self-renamed to ${newCallsign}`
    });
    res.json({ ok: true, hardware_id: hwId, callsign: newCallsign });
  } catch (err) {
    if (err && err.code === '23505') {
      return res.status(409).json({ ok: false, error: 'এই নামটি ইতিমধ্যে ব্যবহৃত হচ্ছে।' });
    }
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/users/mute', requireAnyStaffAuth, async (req, res) => {
  try {
    const hwId = String(req.body?.hardware_id || '').trim();
    const muteMinutes = Number(req.body?.mute_minutes ?? 0);
    const permanent = Boolean(req.body?.permanent) || muteMinutes === -1;
    if (!hwId) return res.status(400).json({ ok: false, error: 'hardware_id required' });
    const targetRole = await getRoleForHardwareId(hwId);
    const callerRole = req.adminSession.role;
    if (targetRole === 'admin' && callerRole !== 'super_admin') {
      return res.status(403).json({ ok: false, error: 'Only Master Admin can mute an Admin' });
    }
    if (targetRole === 'moderator' && callerRole !== 'super_admin' && callerRole !== 'admin') {
      return res.status(403).json({ ok: false, error: 'Only Admin can mute a Moderator' });
    }
    const mutedUntilMs = permanent
      ? Date.now() + 100 * 365 * 24 * 60 * 60 * 1000
      : (muteMinutes > 0 ? Date.now() + Math.min(muteMinutes, 525600) * 60 * 1000 : 0);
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
      eventType: mutedUntilMs > 0 ? (permanent ? 'ADMIN_PERM_MUTE' : 'ADMIN_MUTE') : 'ADMIN_UNMUTE',
      details: mutedUntilMs > 0
        ? (permanent ? `Permanently muted by ${req.adminSession?.label || 'Staff'}` : `Muted for ${muteMinutes}m by ${req.adminSession?.label || 'Staff'}`)
        : `Unmuted by ${req.adminSession?.label || 'Staff'}`
    });
    res.json({ ok: true, hardware_id: hwId, muted_until_ms: mutedUntilMs, permanent });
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
    const callerRole = req.adminSession.role;
    if (targetRole === 'admin' && callerRole !== 'super_admin') {
      return res.status(403).json({ ok: false, error: 'Only Master Admin can kick an Admin' });
    }
    if (targetRole === 'moderator' && callerRole !== 'super_admin' && callerRole !== 'admin') {
      return res.status(403).json({ ok: false, error: 'Only Admin can kick a Moderator' });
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
    const banReason = String(req.body?.reason || '').trim().slice(0, 140);
    if (!hwId) return res.status(400).json({ ok: false, error: 'hardware_id required' });

    const targetRole = await getRoleForHardwareId(hwId);
    const callerRole = req.adminSession.role;
    if (shouldBan && targetRole === 'admin' && callerRole !== 'super_admin') {
      return res.status(403).json({ ok: false, error: 'Only Master Admin can ban an Admin' });
    }
    if (shouldBan && targetRole === 'moderator' && callerRole !== 'super_admin' && callerRole !== 'admin') {
      return res.status(403).json({ ok: false, error: 'Only Admin can ban a Moderator' });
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
        `UPDATE radiolink_users
         SET is_banned = $2,
             ban_reason = CASE WHEN $2 THEN $3 ELSE '' END
         WHERE hardware_id = $1`,
        [hwId, shouldBan, banReason]
      );
    } else if (memoryUsers.has(hwId)) {
      memoryUsers.get(hwId).is_banned = shouldBan;
      memoryUsers.get(hwId).ban_reason = shouldBan ? banReason : '';
    }

    cfg.banned_hardware_ids = Array.from(set);
    if (!cfg.banned_reasons || typeof cfg.banned_reasons !== 'object') cfg.banned_reasons = {};
    if (shouldBan && banReason) cfg.banned_reasons[hwId] = banReason;
    else if (!shouldBan) delete cfg.banned_reasons[hwId];
    await saveConfigAndBroadcast(cfg);
    if (shouldBan) {
      notifyDeviceBanned(hwId, banReason);
    }
    await recordActivityLog({
      hardwareId: hwId,
      role: targetRole,
      eventType: shouldBan ? 'ADMIN_BAN' : 'ADMIN_UNBAN',
      details: `${shouldBan ? 'Banned' : 'Unbanned'}${banReason ? ` (${banReason})` : ''} by ${req.adminSession?.label || 'Staff'}`
    });
    res.json({ ok: true, hardware_id: hwId, is_banned: shouldBan, reason: shouldBan ? banReason : '' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/ban/edit', requireAnyStaffAuth, async (req, res) => {
  try {
    const oldHwId = String(req.body?.old_hardware_id || req.body?.hardware_id || '').trim();
    const newHwId = String(req.body?.hardware_id || oldHwId).trim();
    const banReason = String(req.body?.reason || '').trim().slice(0, 140);
    const shouldBan = req.body?.is_banned !== false;
    if (!newHwId) return res.status(400).json({ ok: false, error: 'hardware_id required' });

    const targetRole = await getRoleForHardwareId(newHwId);
    const callerRole = req.adminSession.role;
    if (shouldBan && targetRole === 'admin' && callerRole !== 'super_admin') {
      return res.status(403).json({ ok: false, error: 'Only Master Admin can ban an Admin' });
    }
    if (shouldBan && targetRole === 'moderator' && callerRole !== 'super_admin' && callerRole !== 'admin') {
      return res.status(403).json({ ok: false, error: 'Only Admin can ban a Moderator' });
    }

    const cfg = await getMergedAppConfig();
    const set = new Set((cfg.banned_hardware_ids || []).map(String));
    if (oldHwId && oldHwId !== newHwId) {
      set.delete(oldHwId);
      if (pool) {
        await pool.query("UPDATE radiolink_users SET is_banned = FALSE, ban_reason = '' WHERE hardware_id = $1", [oldHwId]);
      } else if (memoryUsers.has(oldHwId)) {
        memoryUsers.get(oldHwId).is_banned = false;
        memoryUsers.get(oldHwId).ban_reason = '';
      }
    }
    if (shouldBan) set.add(newHwId); else set.delete(newHwId);

    if (pool) {
      await pool.query(
        `UPDATE radiolink_users
         SET is_banned = $2,
             ban_reason = CASE WHEN $2 THEN $3 ELSE '' END
         WHERE hardware_id = $1`,
        [newHwId, shouldBan, banReason]
      );
    } else if (memoryUsers.has(newHwId)) {
      memoryUsers.get(newHwId).is_banned = shouldBan;
      memoryUsers.get(newHwId).ban_reason = shouldBan ? banReason : '';
    }

    cfg.banned_hardware_ids = Array.from(set);
    if (!cfg.banned_reasons || typeof cfg.banned_reasons !== 'object') cfg.banned_reasons = {};
    if (oldHwId && oldHwId !== newHwId) delete cfg.banned_reasons[oldHwId];
    if (shouldBan && banReason) cfg.banned_reasons[newHwId] = banReason;
    else if (!shouldBan) delete cfg.banned_reasons[newHwId];
    await saveConfigAndBroadcast(cfg);
    if (shouldBan) {
      notifyDeviceBanned(newHwId, banReason);
    }
    await recordActivityLog({
      hardwareId: newHwId,
      role: targetRole,
      eventType: 'ADMIN_BAN_EDIT',
      details: `Ban updated (banned=${shouldBan}, reason=${banReason}) by ${req.adminSession?.label || 'Staff'}`
    });
    res.json({ ok: true, hardware_id: newHwId, is_banned: shouldBan, reason: banReason });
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

// ==================== PAYMENT & SUBSCRIPTION SYSTEM ====================

const subscriptionValidityCache = new Map(); // hwId -> { validUntilMs, isPaid, tier }

function cacheSubscriptionInfo(hwId, info) {
  const hw = String(hwId || '').trim();
  if (!hw || !info) return;
  const validUntilMs = info.valid_until ? new Date(info.valid_until).getTime() : (Date.now() + 86400000);
  subscriptionValidityCache.set(hw, {
    validUntilMs,
    isPaid: Boolean(info.is_paid),
    tier: info.tier || 'trial'
  });
}

function isSubscriptionExpiredFast(hwId) {
  if (memoryConfig.app_free_mode) return false;
  if (!memoryConfig.subscription_policy?.enabled) return false;
  const hw = String(hwId || '').trim();
  if (!hw) return false;
  const cached = subscriptionValidityCache.get(hw);
  if (cached) return cached.validUntilMs <= Date.now();
  const memU = memoryUsers.get(hw);
  if (memU && memU.valid_until) {
    const ms = new Date(memU.valid_until).getTime();
    subscriptionValidityCache.set(hw, { validUntilMs: ms, isPaid: Boolean(memU.is_paid), tier: memU.subscription_tier || 'trial' });
    return ms <= Date.now();
  }
  return false;
}

function notifyUserSubscriptionUpdate(hwId, subInfo) {
  const hw = String(hwId || '').trim();
  if (!hw || !subInfo) return;
  cacheSubscriptionInfo(hw, subInfo);
  const payload = JSON.stringify({
    type: 'subscription_updated',
    hardware_id: hw,
    subscription: subInfo
  });
  for (const [client, meta] of clients.entries()) {
    if (meta.hardwareId === hw && client.readyState === 1) {
      try { client.send(payload); } catch (_) {}
    }
  }
}

async function getUserSubscriptionInfo(hwId) {
  const hw = String(hwId || '').trim();
  if (!hw) return { tier: 'trial', is_paid: false, is_valid: true, days_left: 1, valid_until: null, valid_until_ms: null };
  const staffRole = await getRoleForHardwareId(hw);
  if (staffRole === 'admin' || staffRole === 'moderator') {
    const exp = new Date(Date.now() + 3650 * 86400000);
    const info = {
      tier: 'vip',
      is_paid: true,
      is_valid: true,
      days_left: 9999,
      valid_until: exp.toISOString(),
      valid_until_ms: exp.getTime()
    };
    cacheSubscriptionInfo(hw, info);
    return info;
  }
  if (pool) {
    try {
      const res = await pool.query(
        `SELECT subscription_tier, valid_until, is_paid,
                GREATEST(0, CEIL(EXTRACT(EPOCH FROM (valid_until - NOW())) / 86400)) AS days_remaining
         FROM radiolink_users WHERE hardware_id = $1 LIMIT 1`,
        [hw]
      );
      if (res.rows.length > 0) {
        const r = res.rows[0];
        const validUntil = r.valid_until ? new Date(r.valid_until) : null;
        const isValid = validUntil ? validUntil.getTime() > Date.now() : true;
        const daysLeft = Number(r.days_remaining) || 0;
        const info = {
          tier: r.subscription_tier || 'trial',
          is_paid: Boolean(r.is_paid),
          is_valid: isValid,
          days_left: daysLeft,
          valid_until: validUntil ? validUntil.toISOString() : null,
          valid_until_ms: validUntil ? validUntil.getTime() : null
        };
        cacheSubscriptionInfo(hw, info);
        return info;
      }
    } catch (_) {}
  }
  const trialHours = Math.max(0, Math.min(720, Number(memoryConfig.subscription_policy?.trial_hours ?? 24) || 0));
  const u = memoryUsers.get(hw);
  const validUntil = u?.valid_until ? new Date(u.valid_until) : new Date(Date.now() + trialHours * 3600000);
  const isValid = validUntil.getTime() > Date.now();
  const daysLeft = Math.max(0, Math.ceil((validUntil.getTime() - Date.now()) / 86400000));
  const info = {
    tier: u?.subscription_tier || 'trial',
    is_paid: Boolean(u?.is_paid),
    is_valid: isValid,
    days_left: daysLeft,
    valid_until: validUntil.toISOString(),
    valid_until_ms: validUntil.getTime()
  };
  cacheSubscriptionInfo(hw, info);
  return info;
}

async function applyUserSubscriptionExtensionPg(hwId, callsignHint, days, tier) {
  const cleanHw = String(hwId || '').trim();
  const numDays = Math.max(1, Number(days) || 7);
  const fallbackCs = (callsignHint && isValidTacticalCallsign(callsignHint))
    ? String(callsignHint).trim()
    : await allocateUniqueTacticalCallsign(cleanHw);
  await pool.query(
    `INSERT INTO radiolink_users (hardware_id, callsign, role, subscription_tier, valid_until, is_paid, first_seen_at, last_seen_at)
     VALUES ($1, $2, 'user', $4, NOW() + ($3 * INTERVAL '1 day'), TRUE, NOW(), NOW())
     ON CONFLICT (hardware_id) DO UPDATE SET
       valid_until = (CASE WHEN radiolink_users.valid_until > NOW() THEN radiolink_users.valid_until ELSE NOW() END) + ($3 * INTERVAL '1 day'),
       subscription_tier = $4,
       is_paid = TRUE,
       last_seen_at = NOW()`,
    [cleanHw, fallbackCs, numDays, tier]
  );
}

async function claimPaymentTrx({ hwId, callsign, trxId, packageType, requiredPrice, durationDays }) {
  const cleanTrx = String(trxId || '').trim().toUpperCase();
  const reqPrice = Math.max(0, Number(requiredPrice) || 0);
  const days = Math.max(1, Number(durationDays) || 7);

  if (pool) {
    const res = await pool.query(
      `SELECT * FROM radiolink_payments WHERE UPPER(trx_id) = UPPER($1) LIMIT 1`,
      [cleanTrx]
    );
    if (res.rows.length === 0) {
      return {
        ok: false,
        error: 'ট্রানজেকশন আইডি পাওয়া যায়নি। সঠিক TrxID দিন বা পেমেন্ট মেসেজ আসা পর্যন্ত কয়েক সেকেন্ড অপেক্ষা করে আবার চেষ্টা করুন।'
      };
    }
    const pay = res.rows[0];
    if (pay.is_claimed) {
      return {
        ok: false,
        error: `এই ট্রানজেকশন আইডি (${cleanTrx}) আগেই ব্যবহার করা হয়েছে।`
      };
    }
    const paidAmt = Number(pay.amount) || 0;
    if (paidAmt < reqPrice) {
      return {
        ok: false,
        error: `প্রদত্ত টাকা (৳${paidAmt}) প্যাকেজ মূল্যের (৳${reqPrice}) চেয়ে কম।`
      };
    }

    await applyUserSubscriptionExtensionPg(hwId, callsign, days, packageType);
    await pool.query(
      `UPDATE radiolink_payments
       SET is_claimed = TRUE,
           claimed_by_hw_id = $1,
           claimed_by_callsign = $2,
           package_type = $3,
           claimed_at = NOW()
       WHERE UPPER(trx_id) = UPPER($4)`,
      [hwId, callsign, packageType, cleanTrx]
    );

    const updated = await getUserSubscriptionInfo(hwId);
    notifyUserSubscriptionUpdate(hwId, updated);
    await recordActivityLog({
      hardwareId: hwId,
      callsign: callsign || '',
      eventType: 'PAYMENT_CLAIMED',
      details: `Claimed TrxID ${cleanTrx} (৳${paidAmt}) -> ${packageType} (+${days}d)`
    });
    return {
      ok: true,
      message: `অভিনন্দন! আপনার ${packageType} প্যাকেজ (${days} দিন) সফলভাবে সক্রিয় হয়েছে।`,
      subscription: updated
    };
  }

  const pay = memoryPayments.get(cleanTrx);
  if (!pay) {
    return {
      ok: false,
      error: 'ট্রানজেকশন আইডি পাওয়া যায়নি। সঠিক TrxID দিন বা পেমেন্ট মেসেজ আসা পর্যন্ত কয়েক সেকেন্ড অপেক্ষা করে আবার চেষ্টা করুন।'
    };
  }
  if (pay.is_claimed) {
    return { ok: false, error: `এই ট্রানজেকশন আইডি (${cleanTrx}) আগেই ব্যবহার করা হয়েছে।` };
  }
  const paidAmt = Number(pay.amount) || 0;
  if (paidAmt < reqPrice) {
    return {
      ok: false,
      error: `প্রদত্ত টাকা (৳${paidAmt}) প্যাকেজ মূল্যের (৳${reqPrice}) চেয়ে কম।`
    };
  }
  pay.is_claimed = true;
  pay.claimed_by_hw_id = hwId;
  pay.claimed_by_callsign = callsign;
  pay.claimed_at = new Date().toISOString();
  pay.package_type = packageType;

  const u = memoryUsers.get(hwId) || {
    hardware_id: hwId,
    callsign: callsign || await allocateUniqueTacticalCallsign(hwId),
    role: 'user',
    first_seen_ms: Date.now(),
    last_seen_ms: Date.now()
  };
  const currentExp = u.valid_until ? new Date(u.valid_until).getTime() : Date.now();
  const base = Math.max(Date.now(), currentExp);
  const newExp = new Date(base + days * 86400000);
  u.valid_until = newExp.toISOString();
  u.subscription_tier = packageType;
  u.is_paid = true;
  memoryUsers.set(hwId, u);

  const updated = await getUserSubscriptionInfo(hwId);
  notifyUserSubscriptionUpdate(hwId, updated);
  await recordActivityLog({
    hardwareId: hwId,
    callsign: u.callsign || '',
    eventType: 'PAYMENT_CLAIMED',
    details: `Claimed TrxID ${cleanTrx} (৳${paidAmt}) -> ${packageType} (+${days}d)`
  });
  return {
    ok: true,
    message: `অভিনন্দন! আপনার ${packageType} প্যাকেজ (${days} দিন) সফলভাবে সক্রিয় হয়েছে।`,
    subscription: updated
  };
}

async function redeemVoucherCode({ hwId, callsign, code }) {
  const cleanCode = String(code || '').trim().toUpperCase();
  if (pool) {
    const res = await pool.query(
      `SELECT * FROM radiolink_vouchers WHERE UPPER(code) = UPPER($1) LIMIT 1`,
      [cleanCode]
    );
    if (res.rows.length === 0) {
      return { ok: false, error: 'ভাউচার কোডটি সঠিক নয়।' };
    }
    const v = res.rows[0];
    if (v.is_used) {
      return { ok: false, error: 'এই ভাউচার কোডটি ইতিমধ্যে ব্যবহৃত হয়ে গেছে।' };
    }
    const days = Math.max(1, Number(v.duration_days) || 7);
    const tier = v.package_type || 'weekly';
    await applyUserSubscriptionExtensionPg(hwId, callsign, days, tier);
    await pool.query(
      `UPDATE radiolink_vouchers
       SET is_used = TRUE,
           used_by_hw_id = $1,
           used_by_callsign = $2,
           used_at = NOW()
       WHERE UPPER(code) = UPPER($3)`,
      [hwId, callsign, cleanCode]
    );
    const updated = await getUserSubscriptionInfo(hwId);
    notifyUserSubscriptionUpdate(hwId, updated);
    await recordActivityLog({
      hardwareId: hwId,
      callsign: callsign || '',
      eventType: 'VOUCHER_REDEEMED',
      details: `Redeemed voucher ${cleanCode} (+${days}d, ${tier})`
    });
    return {
      ok: true,
      message: `ভাউচার সফল হয়েছে! আপনার একাউন্টে +${days} দিন মেয়াদ যোগ হয়েছে।`,
      days_added: days,
      subscription: updated
    };
  }

  const v = memoryVouchers.get(cleanCode);
  if (!v || v.is_used) {
    return { ok: false, error: 'ভাউচার কোডটি সঠিক নয় বা ইতিমধ্যে ব্যবহৃত।' };
  }
  const days = Math.max(1, Number(v.duration_days) || 7);
  v.is_used = true;
  v.used_by_hw_id = hwId;
  v.used_by_callsign = callsign;
  v.used_at = new Date().toISOString();

  const u = memoryUsers.get(hwId) || {
    hardware_id: hwId,
    callsign: callsign || await allocateUniqueTacticalCallsign(hwId),
    role: 'user',
    first_seen_ms: Date.now(),
    last_seen_ms: Date.now()
  };
  const currentExp = u.valid_until ? new Date(u.valid_until).getTime() : Date.now();
  const base = Math.max(Date.now(), currentExp);
  const newExp = new Date(base + days * 86400000);
  u.valid_until = newExp.toISOString();
  u.subscription_tier = v.package_type || 'weekly';
  u.is_paid = true;
  memoryUsers.set(hwId, u);

  const updated = await getUserSubscriptionInfo(hwId);
  notifyUserSubscriptionUpdate(hwId, updated);
  return {
    ok: true,
    message: `ভাউচার সফল হয়েছে (+${days} দিন)।`,
    days_added: days,
    subscription: updated
  };
}

async function recordIncomingPayment({ trxId, amount, senderPhone, gateway, rawSms }) {
  const cleanTrx = String(trxId || '').trim().toUpperCase();
  const amt = Number(amount) || 0;
  if (!cleanTrx || amt <= 0) return false;

  if (pool) {
    const res = await pool.query(
      `INSERT INTO radiolink_payments (trx_id, sender_phone, amount, gateway, is_claimed, captured_at)
       VALUES ($1, $2, $3, $4, FALSE, NOW())
       ON CONFLICT (trx_id) DO NOTHING
       RETURNING id`,
      [cleanTrx, senderPhone || '', amt, gateway || 'bkash']
    );
    return (res.rowCount || 0) > 0;
  }
  if (memoryPayments.has(cleanTrx)) return false;
  memoryPayments.set(cleanTrx, {
    trx_id: cleanTrx,
    sender_phone: senderPhone || '',
    amount: amt,
    gateway: gateway || 'bkash',
    raw_sms: rawSms || '',
    is_claimed: false,
    captured_at: new Date().toISOString()
  });
  return true;
}

async function fetchAdminPayments() {
  if (pool) {
    const res = await pool.query(
      `SELECT id, trx_id, sender_phone, amount, gateway, is_claimed, claimed_by_callsign, claimed_by_hw_id, package_type, captured_at, claimed_at
       FROM radiolink_payments ORDER BY captured_at DESC LIMIT 100`
    );
    return res.rows;
  }
  return Array.from(memoryPayments.values()).reverse().slice(0, 100);
}

async function fetchAdminVouchers() {
  if (pool) {
    const res = await pool.query(
      `SELECT code, duration_days, package_type, created_by, is_used, used_by_callsign, used_by_hw_id, created_at, used_at
       FROM radiolink_vouchers ORDER BY created_at DESC LIMIT 100`
    );
    return res.rows;
  }
  return Array.from(memoryVouchers.values()).reverse().slice(0, 100);
}

async function generateVoucherBatch({ durationDays = 7, count = 5, packageType = 'weekly', createdBy = 'admin' }) {
  const list = [];
  const safeCount = Math.min(Math.max(1, count), 50);
  const prefix = durationDays >= 365 ? 'RL-VIP' : (durationDays >= 30 ? 'RL-30D' : 'RL-7D');
  for (let i = 0; i < safeCount; i++) {
    let code = '';
    for (let t = 0; t < 10; t++) {
      const rand = Math.floor(1000 + Math.random() * 9000);
      const candidate = `${prefix}-${rand}`;
      if (!memoryVouchers.has(candidate)) {
        code = candidate;
        break;
      }
    }
    if (!code) code = `${prefix}-${Date.now().toString().slice(-5)}`;
    if (pool) {
      await pool.query(
        `INSERT INTO radiolink_vouchers (code, duration_days, package_type, created_by, is_used, created_at)
         VALUES ($1, $2, $3, $4, FALSE, NOW())
         ON CONFLICT (code) DO NOTHING`,
        [code, durationDays, packageType, createdBy]
      );
    } else {
      memoryVouchers.set(code, {
        code,
        duration_days: durationDays,
        package_type: packageType,
        created_by: createdBy,
        is_used: false,
        created_at: new Date().toISOString()
      });
    }
    list.push({ code, duration_days: durationDays, package_type: packageType });
  }
  return list;
}

async function grantUserSubscription({ hwId, days = 30, tier = 'monthly', trxId = '' }) {
  const cleanHw = String(hwId || '').trim();
  if (!cleanHw) return false;
  const numDays = Math.max(1, Number(days) || 30);
  const cleanTrx = String(trxId || '').trim().toUpperCase();

  if (pool) {
    await applyUserSubscriptionExtensionPg(cleanHw, '', numDays, tier);
    if (cleanTrx) {
      await pool.query(
        `UPDATE radiolink_payments SET is_claimed = TRUE, claimed_by_hw_id = $1, claimed_at = NOW(), package_type = $2
         WHERE UPPER(trx_id) = UPPER($3)`,
        [cleanHw, tier, cleanTrx]
      );
    }
    const updated = await getUserSubscriptionInfo(cleanHw);
    notifyUserSubscriptionUpdate(cleanHw, updated);
    return true;
  }

  const u = memoryUsers.get(cleanHw) || {
    hardware_id: cleanHw,
    callsign: await allocateUniqueTacticalCallsign(cleanHw),
    role: 'user',
    first_seen_ms: Date.now(),
    last_seen_ms: Date.now()
  };
  const currentExp = u.valid_until ? new Date(u.valid_until).getTime() : Date.now();
  const base = Math.max(Date.now(), currentExp);
  const newExp = new Date(base + numDays * 86400000);
  u.valid_until = newExp.toISOString();
  u.subscription_tier = tier;
  u.is_paid = true;
  memoryUsers.set(cleanHw, u);

  if (cleanTrx && memoryPayments.has(cleanTrx)) {
    const p = memoryPayments.get(cleanTrx);
    p.is_claimed = true;
    p.claimed_by_hw_id = cleanHw;
    p.claimed_by_callsign = u.callsign || '';
    p.package_type = tier;
    p.claimed_at = new Date().toISOString();
  }

  const updated = await getUserSubscriptionInfo(cleanHw);
  notifyUserSubscriptionUpdate(cleanHw, updated);
  return true;
}

// Public Subscription & Payment Endpoints
app.get('/api/subscription/status', async (req, res) => {
  try {
    const hw = String(req.query.hw_id || '').trim();
    if (!hw) return res.status(400).json({ ok: false, error: 'hardware_id required' });
    const cfg = await getMergedAppConfig();
    const policy = sanitizeSubscriptionPolicy(cfg.subscription_policy);
    const sub = await getUserSubscriptionInfo(hw);
    res.json({
      ok: true,
      ...sub,
      subscription_policy: policy,
      packages: policy.packages,
      payment_numbers: policy.payment_numbers
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/payment/claim-trx', async (req, res) => {
  try {
    const hw = String(req.body?.hw_id || '').trim();
    const callsign = String(req.body?.callsign || '').trim();
    const rawTrx = String(req.body?.trx_id || '').trim().toUpperCase();
    const tier = String(req.body?.package_type || 'weekly').trim().toLowerCase();

    if (!hw || !rawTrx) {
      return res.status(400).json({ ok: false, error: 'হার্ডওয়্যার আইডি ও TrxID আবশ্যক' });
    }

    const cfg = await getMergedAppConfig();
    const policy = sanitizeSubscriptionPolicy(cfg.subscription_policy);
    const pkg = policy.packages?.[tier] || policy.packages?.weekly || { price: 50, days: 7 };
    const result = await claimPaymentTrx({
      hwId: hw,
      callsign: callsign,
      trxId: rawTrx,
      packageType: tier,
      requiredPrice: pkg.price,
      durationDays: pkg.days
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/payment/redeem-voucher', async (req, res) => {
  try {
    const hw = String(req.body?.hw_id || '').trim();
    const callsign = String(req.body?.callsign || '').trim();
    const code = String(req.body?.code || '').trim().toUpperCase();

    if (!hw || !code) {
      return res.status(400).json({ ok: false, error: 'ভাউচার কোড দিন' });
    }

    const result = await redeemVoucherCode({ hwId: hw, callsign: callsign, code: code });
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Admin Payment Endpoints & User Direct Warning
app.post('/admin/users/warn', requireAnyStaffAuth, async (req, res) => {
  try {
    const hwId = String(req.body?.hardware_id || '').trim();
    const message = String(req.body?.message || '').trim().slice(0, 240);
    if (!hwId || !message) {
      return res.status(400).json({ ok: false, error: 'hardware_id and message required' });
    }
    let delivered = 0;
    const warnPayload = JSON.stringify({
      type: 'admin_warning',
      hardware_id: hwId,
      message,
      from_role: req.adminSession?.role || 'admin',
      from_label: req.adminSession?.label || 'Admin',
      ts: Date.now()
    });
    for (const [client, meta] of clients.entries()) {
      if (meta.hardwareId === hwId && client.readyState === 1) {
        try {
          client.send(warnPayload);
          delivered++;
        } catch (_) {}
      }
    }
    await recordActivityLog({
      hardwareId: hwId,
      role: await getRoleForHardwareId(hwId),
      eventType: 'ADMIN_WARNING',
      details: `Warning from ${req.adminSession?.label || 'Admin'}: ${message}`
    });
    res.json({ ok: true, hardware_id: hwId, delivered });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/payment/incoming-sms', requireAnyStaffAuth, async (req, res) => {
  try {
    const trxId = String(req.body?.trx_id || '').trim().toUpperCase();
    const amount = Number(req.body?.amount) || 0;
    const phone = String(req.body?.sender_phone || '').trim();
    const gateway = String(req.body?.gateway || 'bkash').trim().toLowerCase();
    const rawSms = String(req.body?.raw_sms || '').trim();

    if (!trxId || amount <= 0) {
      return res.status(400).json({ ok: false, error: 'TrxID and amount > 0 required' });
    }

    const inserted = await recordIncomingPayment({
      trxId,
      amount,
      senderPhone: phone,
      gateway,
      rawSms
    });

    if (inserted) {
      await recordActivityLog({
        hardwareId: req.adminSession?.hardware_id || 'auto_sms',
        callsign: req.adminSession?.label || 'Auto-SMS',
        role: req.adminSession?.role || 'admin',
        eventType: 'PAYMENT_SMS_CAPTURED',
        details: `${gateway.toUpperCase()} TrxID ${trxId} • ৳${amount}${phone ? ` from ${phone}` : ''}`
      });
    }

    res.json({ ok: true, inserted });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/admin/payments', requireAnyStaffAuth, async (_req, res) => {
  try {
    const list = await fetchAdminPayments();
    res.json({ ok: true, payments: list });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/payments/manual-approve', requireAnyStaffAuth, async (req, res) => {
  try {
    const hw = String(req.body?.hardware_id || '').trim();
    const days = Number(req.body?.days) || 30;
    const tier = String(req.body?.tier || 'monthly').trim();
    const trxId = String(req.body?.trx_id || '').trim().toUpperCase();
    if (!hw) return res.status(400).json({ ok: false, error: 'hardware_id required' });

    const ok = await grantUserSubscription({ hwId: hw, days, tier, trxId });
    await recordActivityLog({
      hardwareId: hw,
      role: 'user',
      eventType: 'PAYMENT_MANUAL_APPROVE',
      details: `Approved +${days}d (${tier})${trxId ? ` Trx:${trxId}` : ''} by ${req.adminSession?.label || 'Admin'}`
    });
    res.json({ ok, message: `${days} দিন মেয়াদ সফলভাবে যুক্ত হয়েছে।`, subscription: await getUserSubscriptionInfo(hw) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/admin/vouchers', requireAnyStaffAuth, async (_req, res) => {
  try {
    const list = await fetchAdminVouchers();
    res.json({ ok: true, vouchers: list });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/vouchers/generate', requireAdminOnlyAuth, async (req, res) => {
  try {
    const days = Number(req.body?.duration_days) || 7;
    const count = Number(req.body?.count) || 5;
    const pkg = String(req.body?.package_type || (days >= 365 ? 'vip' : (days >= 30 ? 'monthly' : 'weekly'))).trim();
    const createdBy = req.adminSession?.role || 'super_admin';

    const generated = await generateVoucherBatch({ durationDays: days, count, packageType: pkg, createdBy });
    await recordActivityLog({
      hardwareId: req.adminSession?.hardware_id || 'admin',
      callsign: req.adminSession?.label || 'Admin',
      role: createdBy,
      eventType: 'VOUCHERS_GENERATED',
      details: `Generated ${generated.length} vouchers (${days}d / ${pkg})`
    });
    res.json({ ok: true, vouchers: generated });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/users/extend-validity', requireAnyStaffAuth, async (req, res) => {
  try {
    const hw = String(req.body?.hardware_id || '').trim();
    const days = Number(req.body?.days) || 30;
    const tier = String(req.body?.tier || (days >= 365 ? 'vip' : (days >= 30 ? 'monthly' : 'weekly'))).trim();
    if (!hw) return res.status(400).json({ ok: false, error: 'hardware_id required' });

    const ok = await grantUserSubscription({ hwId: hw, days, tier });
    await recordActivityLog({
      hardwareId: hw,
      role: 'user',
      eventType: 'SUBSCRIPTION_EXTENDED',
      details: `Extended +${days}d (${tier}) by ${req.adminSession?.label || 'Staff'}`
    });
    res.json({ ok, message: `${days} দিন মেয়াদ সফলভাবে যুক্ত হয়েছে।`, subscription: await getUserSubscriptionInfo(hw) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/payment-settings', requireAdminOnlyAuth, async (req, res) => {
  try {
    const cfg = await getMergedAppConfig();
    const updatedPolicy = sanitizeSubscriptionPolicy(req.body, cfg.subscription_policy);
    const patch = { subscription_policy: updatedPolicy };
    if (typeof req.body?.app_free_mode === 'boolean') {
      patch.app_free_mode = req.body.app_free_mode;
    } else if (typeof req.body?.enabled === 'boolean') {
      patch.app_free_mode = !req.body.enabled;
    }
    await saveConfigAndBroadcast(patch);
    await recordActivityLog({
      hardwareId: req.adminSession?.hardware_id || 'admin',
      callsign: req.adminSession?.label || 'Admin',
      role: req.adminSession?.role || 'admin',
      eventType: 'PAYMENT_POLICY_UPDATE',
      details: `PaidMode=${updatedPolicy.enabled ? 'ON' : 'OFF'}, FreeMode=${Boolean(patch.app_free_mode) ? 'ON' : 'OFF'}, Trial=${updatedPolicy.trial_hours}h`
    });
    res.json({ ok: true, app_free_mode: Boolean(memoryConfig.app_free_mode), subscription_policy: updatedPolicy });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/admin/app-free-mode', requireAdminOnlyAuth, async (req, res) => {
  try {
    const cfg = await getMergedAppConfig();
    const freeMode = Boolean(req.body?.app_free_mode);
    const updatedPolicy = sanitizeSubscriptionPolicy(
      { ...cfg.subscription_policy, enabled: !freeMode },
      cfg.subscription_policy
    );
    const patch = {
      app_free_mode: freeMode,
      subscription_policy: updatedPolicy
    };
    if (req.body?.monetag_ads && typeof req.body.monetag_ads === 'object') {
      patch.monetag_ads = sanitizeMonetagAdsConfig(req.body.monetag_ads, cfg.monetag_ads);
    }
    await saveConfigAndBroadcast(patch);
    await recordActivityLog({
      hardwareId: req.adminSession?.hardware_id || 'admin',
      callsign: req.adminSession?.label || 'Admin',
      role: req.adminSession?.role || 'admin',
      eventType: 'MASTER_FREE_MODE_UPDATE',
      details: `AppFreeMode=${freeMode ? '100%_FREE' : 'PAID_ADS_ACTIVE'} by ${req.adminSession?.label || 'Admin'}`
    });
    res.json({
      ok: true,
      app_free_mode: freeMode,
      subscription_policy: updatedPolicy,
      monetag_ads: sanitizeMonetagAdsConfig(memoryConfig.monetag_ads)
    });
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

function getChannelLiveRoster(channelId, roomCode = '') {
  const cleanRoom = normalizeRoomCode(roomCode);
  const byKey = new Map();
  const nowMs = Date.now();
  for (const [client, meta] of clients.entries()) {
    if (!meta.isAdmin && !meta.isStealthMonitor && client.readyState === 1) {
      const sameScope = cleanRoom
        ? normalizeRoomCode(meta.roomCode) === cleanRoom
        : (!meta.roomCode && meta.channel === channelId);
      if (!sameScope) continue;
      const hw = meta.hardwareId ? String(meta.hardwareId).trim() : '';
      // Exclude unauthenticated/pre-presence handshake sockets and stale dead connections
      if (!hw) continue;
      if (cachedBannedHardwareIds.has(hw)) continue;
      if (meta.lastSeenAtMs && (nowMs - meta.lastSeenAtMs > 28000)) continue;
      const dedupeKey = `hw:${hw}`;
      const existing = byKey.get(dedupeKey);
      if (!existing || (meta.lastSeenAtMs || 0) >= (existing.lastSeenAtMs || 0)) {
        byKey.set(dedupeKey, {
          hardware_id: hw,
          callsign: meta.callsign || '',
          role: meta.role || 'user',
          district: meta.district || '',
          lastSeenAtMs: meta.lastSeenAtMs || nowMs
        });
      }
    }
  }
  const peers = [];
  for (const item of byKey.values()) {
    peers.push({
      hardware_id: item.hardware_id,
      callsign: item.callsign,
      role: item.role,
      district: item.district
    });
  }
  return { count: Math.max(peers.length, 1), peers };
}

const channelPeerBroadcastTimers = new Map();
const lastEmittedScopePeerCount = new Map();

function flushChannelPeerCount(scopeKey, channelId, roomCode = '', forceRoster = false) {
  channelPeerBroadcastTimers.delete(scopeKey);
  const cleanRoom = normalizeRoomCode(roomCode);
  const roster = getChannelLiveRoster(channelId, cleanRoom);
  lastEmittedScopePeerCount.set(scopeKey, roster.count);
  const msg = JSON.stringify({
    type: 'peers',
    channel: channelId,
    room_code: cleanRoom,
    count: roster.count
  });
  const rosterMsg = JSON.stringify({
    type: 'channel_roster',
    channel: channelId,
    room_code: cleanRoom,
    peers: roster.peers
  });
  for (const [client, meta] of clients.entries()) {
    const sameScope = cleanRoom
      ? normalizeRoomCode(meta.roomCode) === cleanRoom
      : (!meta.roomCode && meta.channel === channelId);
    if (sameScope && client.readyState === 1) {
      try {
        if (forceRoster || meta.lastPeersMsg !== msg) {
          meta.lastPeersMsg = msg;
          client.send(msg);
        }
        if (forceRoster || meta.lastRosterMsg !== rosterMsg) {
          meta.lastRosterMsg = rosterMsg;
          client.send(rosterMsg);
        }
      } catch (_) {}
    }
  }
}

function broadcastChannelPeerCount(channelId, roomCode = '') {
  const cleanRoom = String(roomCode || '').trim().toUpperCase();
  const scopeKey = `${channelId}:${cleanRoom}`;
  const currentRoster = getChannelLiveRoster(channelId, cleanRoom);
  const prevCount = lastEmittedScopePeerCount.get(scopeKey) || 1;
  const delayMs = currentRoster.count >= prevCount ? 180 : 800;
  const existing = channelPeerBroadcastTimers.get(scopeKey);
  if (existing) {
    if (currentRoster.count >= prevCount && existing.delayMs > 250) {
      clearTimeout(existing.timer);
      channelPeerBroadcastTimers.delete(scopeKey);
    } else {
      return;
    }
  }
  const timer = setTimeout(() => flushChannelPeerCount(scopeKey, channelId, cleanRoom), delayMs);
  if (typeof timer.unref === 'function') timer.unref();
  channelPeerBroadcastTimers.set(scopeKey, { timer, delayMs });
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

const activePublicFloorByChannel = new Map(); // channelId -> { hardwareId, callsign, role, startedAtMs, lastPacketAtMs, lastSpeechAtMs, timer }
const activePrivateSpeakerByRoom = new Map(); // roomCode -> { hardwareId, callsign, role, startedAtMs, lastPacketAtMs }
const recentFloorCooldownByChannel = new Map(); // channelId -> Map<hardwareId, blockedUntilMs>

function getPublicFloorPolicy() {
  const mode = String(memoryConfig.public_floor_mode || 'smart_fair').trim().toLowerCase() === 'open_multi'
    ? 'open_multi'
    : 'smart_fair';
  const maxSec = Math.min(Math.max(Number(memoryConfig.public_floor_max_sec || 22) || 22, 10), 60);
  const silenceMs = Math.min(Math.max(Number(memoryConfig.public_floor_silence_ms || 2800) || 2800, 1500), 10000);
  return { mode, maxSec, maxMs: maxSec * 1000, silenceMs };
}

function buildPublicFloorPayload(channelId, floor) {
  const policy = getPublicFloorPolicy();
  return floor ? {
    type: 'ptt_floor',
    channel: channelId,
    busy: true,
    hardware_id: floor.hardwareId,
    callsign: floor.callsign,
    role: floor.role,
    started_at_ms: floor.startedAtMs,
    max_duration_ms: policy.maxMs,
    floor_mode: policy.mode
  } : {
    type: 'ptt_floor',
    channel: channelId,
    busy: false,
    hardware_id: '',
    callsign: '',
    role: '',
    started_at_ms: 0,
    max_duration_ms: policy.maxMs,
    floor_mode: policy.mode
  };
}

function broadcastPublicFloor(channelId) {
  const floor = activePublicFloorByChannel.get(channelId);
  const msg = JSON.stringify(buildPublicFloorPayload(channelId, floor));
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

  // Brief cooldown after forced turn timeout or silence cutoff so one person cannot immediately monopolize again
  if ((reason === 'max_timeout' || reason === 'silence_timeout') && floor.hardwareId && floor.role !== 'admin' && floor.role !== 'moderator') {
    let chCooldown = recentFloorCooldownByChannel.get(channelId);
    if (!chCooldown) {
      chCooldown = new Map();
      recentFloorCooldownByChannel.set(channelId, chCooldown);
    }
    chCooldown.set(floor.hardwareId, Date.now() + 4000);
  }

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

// Reap idle/silent public floor holders every 800ms even if no rival speaker presses PTT
const publicFloorSilenceReaper = setInterval(() => {
  const policy = getPublicFloorPolicy();
  if (policy.mode === 'open_multi') return;
  const now = Date.now();
  for (const [channelId, floor] of activePublicFloorByChannel.entries()) {
    if ((now - floor.lastSpeechAtMs) > policy.silenceMs) {
      releasePublicFloor(channelId, 'silence_timeout');
    } else if ((now - floor.startedAtMs) > policy.maxMs) {
      releasePublicFloor(channelId, 'max_timeout');
    }
  }
}, 800);
if (typeof publicFloorSilenceReaper.unref === 'function') publicFloorSilenceReaper.unref();

function acquirePublicFloor(ws, meta, channelId, isSpeechPacket = true) {
  if (meta.roomCode) return { granted: true, mode: 'open_multi' }; // Private rooms allow 2-way full-duplex
  const policy = getPublicFloorPolicy();
  if (policy.mode === 'open_multi') {
    return { granted: true, mode: policy.mode }; // Multi-talk enabled for Public channel
  }

  const hw = String(meta.hardwareId || '').trim();
  if (!hw) return { granted: true, mode: policy.mode };

  const existing = activePublicFloorByChannel.get(channelId);
  const now = Date.now();
  const isStaffOverride = meta.role === 'admin' || meta.role === 'moderator';

  if (existing && existing.hardwareId !== hw) {
    const timedOutSilence = (now - existing.lastSpeechAtMs) > policy.silenceMs;
    const timedOutMax = (now - existing.startedAtMs) > policy.maxMs;
    const stale = (now - existing.lastPacketAtMs) > 3500 || timedOutSilence || timedOutMax;
    if (!stale && !isStaffOverride) {
      return { granted: false, holder: existing, mode: policy.mode };
    }
    const reason = isStaffOverride ? 'staff_override' : (timedOutSilence ? 'silence_timeout' : 'max_timeout');
    releasePublicFloor(channelId, reason);
  }

  if (existing && existing.hardwareId === hw) {
    existing.lastPacketAtMs = now;
    if (isSpeechPacket) {
      existing.lastSpeechAtMs = now;
    }
    return { granted: true, mode: policy.mode };
  }

  if (!isStaffOverride) {
    const chCooldown = recentFloorCooldownByChannel.get(channelId);
    const blockedUntil = chCooldown?.get(hw) || 0;
    if (blockedUntil > now) {
      return {
        granted: false,
        holder: { hardwareId: hw, callsign: meta.callsign || 'Turn Cooldown', role: meta.role || 'user' },
        cooldown: true,
        mode: policy.mode
      };
    }
  }

  const timer = setTimeout(() => {
    releasePublicFloorIfHeldBy(channelId, hw, 'max_timeout');
  }, policy.maxMs);
  if (typeof timer.unref === 'function') timer.unref();

  activePublicFloorByChannel.set(channelId, {
    hardwareId: hw,
    callsign: meta.callsign || computeTacticalCallsign(hw),
    role: meta.role || 'user',
    startedAtMs: now,
    lastPacketAtMs: now,
    lastSpeechAtMs: now,
    timer
  });
  broadcastPublicFloor(channelId);
  return { granted: true, mode: policy.mode };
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
  const nowMs = Date.now();
  const dirtyScopes = new Map();
  const activeScopes = new Map();
  for (const [client, meta] of clients.entries()) {
    if (meta.isAlive === false || (meta.lastSeenAtMs && nowMs - meta.lastSeenAtMs > 28000)) {
      if (!meta.isAdmin && !meta.isStealthMonitor && meta.hardwareId) {
        const scKey = `${meta.channel}:${meta.roomCode || ''}`;
        dirtyScopes.set(scKey, [meta.channel, meta.roomCode || '']);
      }
      try { client.terminate(); } catch (_) {}
      continue;
    }
    meta.isAlive = false;
    try {
      if (client.readyState === 1) client.ping();
    } catch (_) {}
    if (!meta.isAdmin && !meta.isStealthMonitor && meta.hardwareId && client.readyState === 1) {
      const scKey = `${meta.channel}:${meta.roomCode || ''}`;
      activeScopes.set(scKey, [meta.channel, meta.roomCode || '']);
    }
  }
  for (const [ch, room] of dirtyScopes.values()) {
    broadcastChannelPeerCount(ch, room);
  }
  // Keep silent listeners synchronized across all clients via periodic authoritative roster push
  for (const [scKey, [ch, room]] of activeScopes.entries()) {
    if (!dirtyScopes.has(scKey)) {
      flushChannelPeerCount(scKey, ch, room, true);
    }
  }
  for (const [client, meta] of pingCallSockets.entries()) {
    if (meta.isAlive === false) {
      try { client.terminate(); } catch (_) {}
      continue;
    }
    meta.isAlive = false;
    try {
      if (client.readyState === 1) client.ping();
    } catch (_) {}
  }
}, 10000);
if (typeof wsDeadSocketReaper.unref === 'function') wsDeadSocketReaper.unref();

wss.on('connection', async (ws, req) => {
  const parsed = url.parse(req.url || '/', true);
  if (parsed.pathname === '/pingcall' || parsed.pathname === '/pingcall/') {
    handlePingCallSocket(ws, req, parsed);
    return;
  }
  const initialCh = Number(parsed.query.ch || 1) || 1;
  const isAdmin = parsed.query.admin === '1';
  const providedPin = String(req.headers['x-admin-pin'] || parsed.query.pin || '').trim();
  const session = isAdmin && providedPin ? await resolveAdminSession(providedPin) : null;
  const isAdminAuthenticated = Boolean(session);
  const isStealthMonitor = isAdminAuthenticated && parsed.query.stealth === '1';

  const clientMeta = {
    channel: initialCh,
    roomCode: '',
    isPrivate: false,
    isAdmin,
    isAdminAuthenticated,
    isStealthMonitor,
    adminRole: session?.role || null,
    hardwareId: null,
    callsign: '',
    role: 'user',
    district: '',
    isAlive: true,
    lastSeenAtMs: Date.now(),
    radioListeningKey: '',
    presenceLogged: false,
    lastPrivatePttLogMs: 0,
    lastRolesJson: '',
    lastPeersMsg: '',
    lastRosterMsg: ''
  };
  clients.set(ws, clientMeta);
  ws.on('pong', () => {
    const m = clients.get(ws);
    if (m) {
      m.isAlive = true;
      m.lastSeenAtMs = Date.now();
    }
  });

  try {
    const roles = await getActiveRoleOverridesMap();
    if (ws.readyState === 1) {
      await sendChannelRolesToSocket(ws, clientMeta, roles);
      const snap = getRadioListenersSnapshot();
      ws.send(JSON.stringify({
        type: 'radio_listeners',
        total: snap.total,
        peak_total: snap.peak_total,
        by_target: snap.by_target,
        peaks: snap.peaks
      }));
      const floor = activePublicFloorByChannel.get(initialCh);
      ws.send(JSON.stringify(buildPublicFloorPayload(initialCh, floor)));
    }
  } catch (_) {}

  ws.on('message', async (data, isBinary) => {
    const meta = clients.get(ws);
    if (!meta) return;
    meta.isAlive = true;
    meta.lastSeenAtMs = Date.now();

    if (!isBinary) {
      try {
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'presence_heartbeat') {
          if (meta.hardwareId && !meta.isStealthMonitor && !meta.isAdmin) {
            const roster = getChannelLiveRoster(meta.channel, meta.roomCode);
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({
                type: 'peers',
                channel: meta.channel,
                room_code: normalizeRoomCode(meta.roomCode),
                count: roster.count
              }));
              ws.send(JSON.stringify({
                type: 'channel_roster',
                channel: meta.channel,
                room_code: normalizeRoomCode(meta.roomCode),
                peers: roster.peers
              }));
            }
          }
          return;
        }
        if (msg.type === 'switch') {
          if (meta.hardwareId && !meta.isStealthMonitor) {
            const banCheck = await getBanInfoForHardwareId(meta.hardwareId);
            if (banCheck.isBanned) {
              if (ws.readyState === 1) {
                ws.send(JSON.stringify({
                  type: 'device_banned',
                  hardware_id: meta.hardwareId,
                  reason: banCheck.reason || 'নীতিমালা লঙ্ঘনের কারণে আপনাকে পার্মানেন্ট ব্যান করা হয়েছে।'
                }));
              }
              return;
            }
          }
          const oldCh = meta.channel;
          const oldRoom = meta.roomCode;
          if (meta.hardwareId && !meta.isStealthMonitor) {
            releasePublicFloorIfHeldBy(oldCh, meta.hardwareId, 'channel_switch');
          }
          const nextRoom = normalizeRoomCode(msg.room_code);
          const rawNextCh = msg.channel !== undefined ? (Number(msg.channel) || 0) : 1;
          const nextCh = nextRoom
            ? ((rawNextCh >= 1 && rawNextCh <= 16) ? rawNextCh : roomChannelId(nextRoom))
            : (rawNextCh >= 1 ? rawNextCh : 1);
          meta.channel = nextCh;
          meta.roomCode = nextRoom;
          meta.isPrivate = Boolean(nextRoom || msg.is_private);
          if (!meta.isStealthMonitor && !meta.isAdmin && meta.hardwareId && (oldCh !== nextCh || oldRoom !== nextRoom)) {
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
          if (!meta.isStealthMonitor && !meta.isAdmin) {
            broadcastChannelPeerCount(oldCh, oldRoom);
            broadcastChannelPeerCount(nextCh, nextRoom);
          }
          const roles = await getActiveRoleOverridesMap();
          if (ws.readyState === 1) {
            await sendChannelRolesToSocket(ws, meta, roles);
            if (meta.isStealthMonitor) {
              const roster = getChannelLiveRoster(nextCh, nextRoom);
              ws.send(JSON.stringify({
                type: 'monitor_switched',
                channel: nextCh,
                room_code: nextRoom,
                is_private: meta.isPrivate,
                user_count: roster.peers.length,
                peers: roster.peers
              }));
            } else if (!nextRoom) {
              const floor = activePublicFloorByChannel.get(nextCh);
              ws.send(JSON.stringify(buildPublicFloorPayload(nextCh, floor)));
            }
          }
        } else if (msg.type === 'register_presence') {
          if (meta.isStealthMonitor) return;
          const prevCh = meta.channel;
          const prevRoom = meta.roomCode;
          const prevDistrict = meta.district;
          const nextRoom = normalizeRoomCode(msg.room_code);
          const nextPriv = Boolean(msg.is_private || nextRoom);
          const rawPresCh = msg.channel !== undefined ? Number(msg.channel || 0) : meta.channel;
          const nextCh = nextRoom
            ? ((rawPresCh >= 1 && rawPresCh <= 16) ? rawPresCh : roomChannelId(nextRoom))
            : (rawPresCh >= 1 ? rawPresCh : (meta.channel || 1));
          const regHw = msg.hardware_id ? String(msg.hardware_id).trim() : (meta.hardwareId || '');
          meta.hardwareId = regHw || null;
          meta.district = msg.district ? String(msg.district) : meta.district;
          // Evict any stale duplicate non-admin socket from the same hardware_id on reconnect
          if (regHw && !meta.isAdmin) {
            for (const [otherClient, otherMeta] of clients.entries()) {
              if (otherClient !== ws && !otherMeta.isAdmin && !otherMeta.isStealthMonitor && otherMeta.hardwareId === regHw) {
                const oldCh = otherMeta.channel;
                const oldRm = otherMeta.roomCode;
                clients.delete(otherClient);
                try { otherClient.close(1000, 'Replaced by new session'); } catch (_) {
                  try { otherClient.terminate(); } catch (_) {}
                }
                if (oldCh !== nextCh || oldRm !== nextRoom) {
                  broadcastChannelPeerCount(oldCh, oldRm);
                }
              }
            }
          }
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
            isPrivate: nextPriv,
            roomCode: nextRoom
          });
          if (info.isBanned || (meta.hardwareId && cachedBannedHardwareIds.has(meta.hardwareId))) {
            const finalBanReason = info.banReason || cachedBanReasons.get(meta.hardwareId || '') || 'নীতিমালা লঙ্ঘনের কারণে অ্যাডমিন থেকে আপনার ডিভাইসটি পার্মানেন্ট ব্যান করা হয়েছে।';
            if (meta.hardwareId) {
              cachedBannedHardwareIds.add(meta.hardwareId);
              if (finalBanReason) cachedBanReasons.set(meta.hardwareId, finalBanReason);
            }
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({
                type: 'device_banned',
                hardware_id: meta.hardwareId || '',
                reason: finalBanReason
              }));
            }
            broadcastChannelPeerCount(meta.channel, meta.roomCode);
            return;
          }
          meta.role = info.role || 'user';
          meta.callsign = info.callsign || String(msg.callsign || '');
          const mutedUntilMs = meta.hardwareId ? await getHardwareMutedUntilMs(meta.hardwareId) : 0;

          const firstLog = !meta.presenceLogged;
          const roomChanged = prevCh !== nextCh || prevRoom !== nextRoom;
          const areaChanged = !firstLog && !nextRoom && prevDistrict && meta.district && prevDistrict !== meta.district;
          if (meta.hardwareId && !meta.isAdmin && (firstLog || roomChanged || areaChanged)) {
            meta.presenceLogged = true;
            const evtType = areaChanged
              ? 'AREA_SWITCH'
              : (nextRoom ? 'ROOM_JOIN' : (prevRoom ? 'ROOM_LEAVE' : (firstLog ? 'ROOM_JOIN' : 'CHANNEL_SWITCH')));
            const evtDetails = areaChanged
              ? `Switched zone ${prevDistrict} -> ${meta.district} (CH-${nextCh})`
              : nextRoom
              ? `Joined private room ${nextRoom}`
              : prevRoom
              ? `Left private room ${prevRoom} -> Public CH-${nextCh}`
              : firstLog
              ? `Connected to ${meta.district || 'GLOBAL'} • Public CH-${nextCh}`
              : `Switched CH-${prevCh} -> CH-${nextCh}`;
            recordActivityLog({
              hardwareId: meta.hardwareId,
              callsign: meta.callsign,
              role: meta.role,
              eventType: evtType,
              channelId: nextCh,
              roomCode: nextRoom || prevRoom,
              isPrivate: nextPriv,
              district: meta.district,
              details: evtDetails
            }).catch(() => {});
          }

          const roles = await getActiveRoleOverridesMap();
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({
              type: 'self_role',
              hardware_id: meta.hardwareId,
              role: info.role,
              callsign: info.callsign,
              subscription: info.subscription || null,
              app_free_mode: Boolean(memoryConfig.app_free_mode),
              subscription_policy: sanitizeSubscriptionPolicy(memoryConfig.subscription_policy),
              monetag_ads: sanitizeMonetagAdsConfig(memoryConfig.monetag_ads),
              db_ok: Boolean(pool)
            }));
            await sendChannelRolesToSocket(ws, meta, roles, true);
            if (mutedUntilMs > Date.now()) {
              ws.send(JSON.stringify({ type: 'user_muted', muted_until_ms: mutedUntilMs }));
            }
            if (!nextRoom) {
              const floor = activePublicFloorByChannel.get(nextCh);
              ws.send(JSON.stringify(buildPublicFloorPayload(nextCh, floor)));
            }
          }
          if (roomChanged) {
            broadcastChannelPeerCount(prevCh, prevRoom);
          }
          broadcastChannelPeerCount(meta.channel, meta.roomCode);
          if (info.role === 'user' && meta.hardwareId && info.callsign) {
            const deltaPayload = JSON.stringify({
              type: 'channel_roles',
              roles,
              callsigns: { [meta.hardwareId]: info.callsign },
              db_ok: Boolean(pool)
            });
            for (const [peer, peerMeta] of clients.entries()) {
              if (peer !== ws && peer.readyState === 1 && peerMeta.channel === meta.channel) {
                const sameScope = meta.roomCode ? peerMeta.roomCode === meta.roomCode : !peerMeta.roomCode;
                if (sameScope) {
                  try { peer.send(deltaPayload); } catch (_) {}
                }
              }
            }
          }
        } else if (msg.type === 'ptt_acquire') {
          if (meta.hardwareId) {
            const banCheck = await getBanInfoForHardwareId(meta.hardwareId);
            if (banCheck.isBanned) {
              if (ws.readyState === 1) {
                ws.send(JSON.stringify({
                  type: 'device_banned',
                  hardware_id: meta.hardwareId,
                  reason: banCheck.reason || 'নীতিমালা লঙ্ঘনের কারণে আপনাকে পার্মানেন্ট ব্যান করা হয়েছে।'
                }));
              }
              return;
            }
            const isStaffMeta = meta.role === 'admin' || meta.role === 'moderator';
            if (!memoryConfig.app_free_mode && memoryConfig.subscription_policy?.enabled && !isStaffMeta) {
              const subCheck = await getUserSubscriptionInfo(meta.hardwareId);
              if (!subCheck.is_valid) {
                if (ws.readyState === 1) {
                  ws.send(JSON.stringify({
                    type: 'subscription_expired',
                    hardware_id: meta.hardwareId,
                    subscription: subCheck
                  }));
                }
                return;
              }
            }
          }
          if (meta.roomCode) {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ type: 'ptt_grant', channel: meta.channel, hardware_id: meta.hardwareId || '' }));
            }
            const nowMs = Date.now();
            activePrivateSpeakerByRoom.set(meta.roomCode, {
              hardwareId: meta.hardwareId || '',
              callsign: meta.callsign || 'Speaker',
              role: meta.role || 'user',
              startedAtMs: activePrivateSpeakerByRoom.get(meta.roomCode)?.startedAtMs || nowMs,
              lastPacketAtMs: nowMs
            });
            if (meta.hardwareId && (nowMs - (meta.lastPrivatePttLogMs || 0)) > 15000) {
              meta.lastPrivatePttLogMs = nowMs;
              recordActivityLog({
                hardwareId: meta.hardwareId,
                callsign: meta.callsign,
                role: meta.role,
                eventType: 'PTT_SPEAK',
                channelId: meta.channel,
                roomCode: meta.roomCode,
                isPrivate: true,
                district: meta.district,
                details: `Private room ${meta.roomCode} voice active`
              }).catch(() => {});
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
          const resFloor = acquirePublicFloor(ws, meta, meta.channel, true);
          if (ws.readyState === 1) {
            if (resFloor.granted) {
              ws.send(JSON.stringify({
                type: 'ptt_grant',
                channel: meta.channel,
                hardware_id: meta.hardwareId || '',
                floor_mode: resFloor.mode
              }));
            } else {
              ws.send(JSON.stringify({
                type: 'ptt_busy',
                channel: meta.channel,
                hardware_id: resFloor.holder.hardwareId,
                callsign: resFloor.holder.callsign,
                role: resFloor.holder.role,
                cooldown: Boolean(resFloor.cooldown)
              }));
            }
          }
        } else if (msg.type === 'ptt_release') {
          if (meta.hardwareId) {
            releasePublicFloorIfHeldBy(meta.channel, meta.hardwareId, 'ptt_release');
          }
        } else if (msg.type === 'user_report') {
          const targetHw = String(msg.reported_hardware_id || '').trim();
          const result = await recordUserReport({
            reportedHardwareId: targetHw,
            reportedCallsign: msg.reported_callsign,
            reportedDistrict: msg.reported_district,
            reporterHardwareId: msg.reporter_hardware_id || meta.hardwareId,
            reporterCallsign: msg.reporter_callsign || meta.callsign,
            channelId: msg.channel || meta.channel,
            reason: msg.reason
          });
          if (ws.readyState === 1) {
            if (!result) {
              ws.send(JSON.stringify({
                type: 'report_result',
                ok: false,
                target_hardware_id: targetHw,
                message: 'রিপোর্ট পাঠানো যায়নি।'
              }));
            } else if (result.protectedStaff) {
              ws.send(JSON.stringify({
                type: 'report_result',
                ok: false,
                target_hardware_id: targetHw,
                message: 'অ্যাডমিন বা মডারেটরকে রিপোর্ট করা যাবে না।'
              }));
            } else if (result.alreadyReported) {
              ws.send(JSON.stringify({
                type: 'report_result',
                ok: false,
                already_reported: true,
                target_hardware_id: targetHw,
                report_count: result.reportCount,
                message: 'আপনি ইতিমধ্যে এই ইউজারকে রিপোর্ট করেছেন।'
              }));
            } else {
              ws.send(JSON.stringify({
                type: 'report_result',
                ok: true,
                already_reported: false,
                target_hardware_id: targetHw,
                report_count: result.reportCount,
                auto_muted: result.autoMuted,
                muted_until_ms: result.mutedUntilMs,
                message: result.autoMuted
                  ? 'রিপোর্ট গৃহীত! ৪ জন ইউজারের রিপোর্টে সাময়িক মিউট করা হয়েছে।'
                  : `রিপোর্ট জমা হয়েছে (${result.reportCount}/4)।`
              }));
            }
          }
          if (result && result.ok) {
            recordActivityLog({
              hardwareId: targetHw || meta.hardwareId,
              callsign: msg.reported_callsign || '',
              eventType: 'USER_REPORT',
              channelId: msg.channel || meta.channel,
              roomCode: meta.roomCode,
              isPrivate: meta.isPrivate,
              district: msg.reported_district || '',
              details: `Reported by ${msg.reporter_callsign || msg.reporter_hardware_id}: ${msg.reason || ''}`
            }).catch(() => {});
          }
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

    if (pktType === 0x03 || pktType === 0x04 || pktType === 0x11 || pktType === 0x12) {
      const isStaffMeta = meta.role === 'admin' || meta.role === 'moderator';
      if (!memoryConfig.app_free_mode && memoryConfig.subscription_policy?.enabled && !isStaffMeta && meta.hardwareId && isSubscriptionExpiredFast(meta.hardwareId)) {
        return;
      }
      if (meta.roomCode) {
        const nowMs = Date.now();
        const prevSpk = activePrivateSpeakerByRoom.get(meta.roomCode);
        activePrivateSpeakerByRoom.set(meta.roomCode, {
          hardwareId: meta.hardwareId || '',
          callsign: meta.callsign || 'Speaker',
          role: meta.role || 'user',
          startedAtMs: (prevSpk && prevSpk.hardwareId === (meta.hardwareId || '') && (nowMs - prevSpk.lastPacketAtMs) <= 3000)
            ? prevSpk.startedAtMs
            : nowMs,
          lastPacketAtMs: nowMs
        });
      }
    }

    if (!meta.roomCode && (pktType === 0x03 || pktType === 0x04)) {
      const mutedUntil = meta.hardwareId ? await getHardwareMutedUntilMs(meta.hardwareId) : 0;
      if (mutedUntil > Date.now()) {
        return;
      }
      const isSpeechPacket = pktType === 0x03 && (!pktInfo || pktInfo.payloadLen > 14);
      const floorRes = acquirePublicFloor(ws, meta, meta.channel, isSpeechPacket);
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
      if (peer === ws || peer.readyState !== 1) continue;
      // Scope relay strictly to matching roomCode for private rooms, or exact channelId for public/area rooms
      const sameScope = meta.roomCode
        ? (peerMeta.roomCode === meta.roomCode)
        : (!peerMeta.roomCode && peerMeta.channel === meta.channel);
      if (sameScope) {
        if (isAudioFrame && peer.bufferedAmount > 65536) {
          continue; // Skip slow/stalled sockets so audio queue never bloats Render bandwidth
        }
        try {
          peer.send(relayBuf, { binary: true });
        } catch (_) {}
      }
    }
  });

  ws.on('close', () => {
    const meta = clients.get(ws);
    clients.delete(ws);
    if (meta) {
      if (meta.hardwareId && !meta.isStealthMonitor) {
        releasePublicFloorIfHeldBy(meta.channel, meta.hardwareId, 'disconnect');
        if (meta.roomCode) {
          const curPriv = activePrivateSpeakerByRoom.get(meta.roomCode);
          if (curPriv && curPriv.hardwareId === meta.hardwareId) {
            activePrivateSpeakerByRoom.delete(meta.roomCode);
          }
        }
        if (meta.presenceLogged && !meta.isAdmin) {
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
      if (!meta.isStealthMonitor && !meta.isAdmin) {
        broadcastChannelPeerCount(meta.channel, meta.roomCode);
      }
      if (meta.radioListeningKey) {
        broadcastRadioListeners();
      }
    }
  });
});

if (require.main === module) {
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
}

module.exports = {
  app,
  server,
  wss,
  initDatabase,
  getMergedAppConfig,
  sanitizeSubscriptionPolicy,
  getUserSubscriptionInfo,
  recordIncomingPayment,
  claimPaymentTrx,
  redeemVoucherCode,
  generateVoucherBatch,
  grantUserSubscription,
  memoryConfig,
  memoryUsers,
  memoryPayments,
  memoryVouchers,
  memoryRoles,
  clients,
  pingCallSockets,
  pingCallRooms,
  pingCallPolicy
};
