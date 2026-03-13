const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

const DB_PATH = path.join(__dirname, '..', 'kreamegle.db');
let db = null;

async function initDB() {
  const SQL = await initSqlJs();

  // Load existing database or create new one
  if (fs.existsSync(DB_PATH)) {
    const fileBuffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(fileBuffer);
  } else {
    db = new SQL.Database();
  }

  // Create tables
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      verified_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS otps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      otp_code TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS service_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      is_active INTEGER DEFAULT 0,
      active_from TEXT,
      active_until TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // Insert default service config if not exists
  const config = db.exec("SELECT * FROM service_config WHERE id = 1");
  if (config.length === 0) {
    db.run("INSERT INTO service_config (id, is_active) VALUES (1, 0)");
  }

  saveDB();
  console.log('✅ Database initialized');
  return db;
}

function saveDB() {
  if (db) {
    const data = db.export();
    const buffer = Buffer.from(data);
    fs.writeFileSync(DB_PATH, buffer);
  }
}

function getDB() {
  return db;
}

// OTP Helpers
function saveOTP(email, otp) {
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  db.run("INSERT INTO otps (email, otp_code, expires_at) VALUES (?, ?, ?)", [email, otp, expiresAt]);
  saveDB();
}

function verifyOTP(email, otp) {
  const result = db.exec(
    "SELECT * FROM otps WHERE email = ? AND otp_code = ? AND used = 0 AND expires_at > datetime('now') ORDER BY created_at DESC LIMIT 1",
    [email, otp]
  );
  if (result.length > 0 && result[0].values.length > 0) {
    // Mark OTP as used
    db.run("UPDATE otps SET used = 1 WHERE email = ? AND otp_code = ?", [email, otp]);
    // Upsert user
    const existingUser = db.exec("SELECT * FROM users WHERE email = ?", [email]);
    if (existingUser.length === 0 || existingUser[0].values.length === 0) {
      db.run("INSERT INTO users (email, verified_at) VALUES (?, datetime('now'))", [email]);
    } else {
      db.run("UPDATE users SET verified_at = datetime('now') WHERE email = ?", [email]);
    }
    saveDB();
    return true;
  }
  return false;
}

// Service Config Helpers
function getServiceConfig() {
  const result = db.exec("SELECT * FROM service_config WHERE id = 1");
  if (result.length > 0 && result[0].values.length > 0) {
    const cols = result[0].columns;
    const vals = result[0].values[0];
    const config = {};
    cols.forEach((col, i) => config[col] = vals[i]);
    return config;
  }
  return { id: 1, is_active: 0, active_from: null, active_until: null };
}

function updateServiceConfig(isActive, activeFrom, activeUntil) {
  db.run(
    "UPDATE service_config SET is_active = ?, active_from = ?, active_until = ?, updated_at = datetime('now') WHERE id = 1",
    [isActive ? 1 : 0, activeFrom || null, activeUntil || null]
  );
  saveDB();
}

function isServiceActive() {
  const config = getServiceConfig();
  if (!config.is_active) return false;

  const now = new Date();

  if (config.active_from && new Date(config.active_from) > now) return false;
  if (config.active_until && new Date(config.active_until) < now) return false;

  return true;
}

function getActiveUsersCount() {
  // This will be tracked in-memory on the server, not in DB
  return 0;
}

module.exports = {
  initDB,
  getDB,
  saveDB,
  saveOTP,
  verifyOTP,
  getServiceConfig,
  updateServiceConfig,
  isServiceActive,
};
