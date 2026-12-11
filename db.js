'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'booster.db');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL DEFAULT 'text',
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    pinned INTEGER NOT NULL DEFAULT 0,
    file_name TEXT DEFAULT '',
    file_path TEXT DEFAULT '',
    file_mime TEXT DEFAULT '',
    file_size INTEGER DEFAULT 0,
    device_name TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER DEFAULT NULL
  );

  CREATE TABLE IF NOT EXISTS todos (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    completed INTEGER NOT NULL DEFAULT 0,
    priority TEXT NOT NULL DEFAULT 'medium',
    due_at INTEGER DEFAULT NULL,
    reminded INTEGER NOT NULL DEFAULT 0,
    is_daily INTEGER NOT NULL DEFAULT 0,
    daily_completions TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER DEFAULT NULL
  );

  CREATE TABLE IF NOT EXISTS focus_sessions (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL DEFAULT 'Focus Session',
    todo_id TEXT DEFAULT NULL,
    duration_sec INTEGER NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 1,
    date_key TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER DEFAULT NULL
  );

  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    is_master INTEGER NOT NULL DEFAULT 0,
    ip TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    revoked_at INTEGER DEFAULT NULL
  );

  CREATE TABLE IF NOT EXISTS master_auth (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    pass_hash TEXT NOT NULL,
    pass_salt TEXT NOT NULL,
    recovery_hash TEXT NOT NULL,
    recovery_salt TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS temp_shares (
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL,
    note_id TEXT DEFAULT NULL,
    label TEXT NOT NULL DEFAULT '',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER DEFAULT NULL
  );

  CREATE TABLE IF NOT EXISTS chat_sessions (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL DEFAULT 'Private Chat',
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    closed_at INTEGER DEFAULT NULL
  );

  CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    file_note_id TEXT DEFAULT NULL,
    file_name TEXT DEFAULT '',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pending_deletions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    requested_by_id TEXT NOT NULL,
    requested_by_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at);
  CREATE INDEX IF NOT EXISTS idx_chat_session ON chat_messages(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_todos_updated ON todos(updated_at);
  CREATE INDEX IF NOT EXISTS idx_focus_date ON focus_sessions(date_key);
`);

function parseJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function formatNote(row) {
  if (!row) return null;
  return {
    ...row,
    pinned: Boolean(row.pinned),
    tags: parseJsonArray(row.tags),
  };
}

function formatTodo(row) {
  if (!row) return null;
  return {
    ...row,
    completed: Boolean(row.completed),
    reminded: Boolean(row.reminded),
    is_daily: Boolean(row.is_daily),
    daily_completions: parseJsonArray(row.daily_completions),
  };
}

function formatFocus(row) {
  if (!row) return null;
  return {
    ...row,
    completed: Boolean(row.completed),
  };
}

function getAllState(since = 0) {
  const notes = db
    .prepare('SELECT * FROM notes WHERE updated_at > ? ORDER BY pinned DESC, created_at DESC')
    .all(since)
    .map(formatNote);
  const todos = db
    .prepare('SELECT * FROM todos WHERE updated_at > ? ORDER BY is_daily DESC, completed ASC, created_at DESC')
    .all(since)
    .map(formatTodo);
  const focus_sessions = db
    .prepare('SELECT * FROM focus_sessions WHERE updated_at > ? ORDER BY started_at DESC')
    .all(since)
    .map(formatFocus);

  return { notes, todos, focus_sessions, serverTime: Date.now() };
}

function upsertNote(note) {
  const existing = db.prepare('SELECT * FROM notes WHERE id = ?').get(note.id);
  const incomingUpdated = Number(note.updated_at || Date.now());
  if (existing && existing.updated_at > incomingUpdated) {
    return formatNote(existing);
  }

  const tagsJson = JSON.stringify(parseJsonArray(note.tags));
  db.prepare(`
    INSERT INTO notes (
      id, type, title, content, tags, pinned,
      file_name, file_path, file_mime, file_size,
      device_name, created_at, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      type = excluded.type,
      title = excluded.title,
      content = excluded.content,
      tags = excluded.tags,
      pinned = excluded.pinned,
      file_name = CASE WHEN excluded.file_name != '' THEN excluded.file_name ELSE notes.file_name END,
      file_path = CASE WHEN excluded.file_path != '' THEN excluded.file_path ELSE notes.file_path END,
      file_mime = CASE WHEN excluded.file_mime != '' THEN excluded.file_mime ELSE notes.file_mime END,
      file_size = CASE WHEN excluded.file_size > 0 THEN excluded.file_size ELSE notes.file_size END,
      device_name = excluded.device_name,
      updated_at = excluded.updated_at,
      deleted_at = excluded.deleted_at
  `).run(
    note.id,
    note.type || 'text',
    note.title || '',
    note.content || '',
    tagsJson,
    note.pinned ? 1 : 0,
    note.file_name || '',
    note.file_path || '',
    note.file_mime || '',
    Number(note.file_size || 0),
    note.device_name || '',
    Number(note.created_at || incomingUpdated),
    incomingUpdated,
    note.deleted_at ? Number(note.deleted_at) : null
  );

  return formatNote(db.prepare('SELECT * FROM notes WHERE id = ?').get(note.id));
}

function upsertTodo(todo) {
  const existing = db.prepare('SELECT * FROM todos WHERE id = ?').get(todo.id);
  const incomingUpdated = Number(todo.updated_at || Date.now());

  // Merge daily_completions as a union so offline checkoffs on two devices don't clobber each other.
  let mergedCompletions = parseJsonArray(todo.daily_completions);
  if (existing) {
    const existingDates = parseJsonArray(existing.daily_completions);
    if (existing.updated_at > incomingUpdated) {
      const union = Array.from(new Set([...existingDates, ...mergedCompletions])).sort();
      if (union.length !== existingDates.length) {
        db.prepare('UPDATE todos SET daily_completions = ? WHERE id = ?').run(JSON.stringify(union), todo.id);
      }
      return formatTodo(db.prepare('SELECT * FROM todos WHERE id = ?').get(todo.id));
    }
    mergedCompletions = Array.from(new Set([...existingDates, ...mergedCompletions])).sort();
  }

  db.prepare(`
    INSERT INTO todos (
      id, title, notes, completed, priority, due_at, reminded,
      is_daily, daily_completions, created_at, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      notes = excluded.notes,
      completed = excluded.completed,
      priority = excluded.priority,
      due_at = excluded.due_at,
      reminded = excluded.reminded,
      is_daily = excluded.is_daily,
      daily_completions = excluded.daily_completions,
      updated_at = excluded.updated_at,
      deleted_at = excluded.deleted_at
  `).run(
    todo.id,
    todo.title || 'Untitled Task',
    todo.notes || '',
    todo.completed ? 1 : 0,
    todo.priority || 'medium',
    todo.due_at ? Number(todo.due_at) : null,
    todo.reminded ? 1 : 0,
    todo.is_daily ? 1 : 0,
    JSON.stringify(mergedCompletions),
    Number(todo.created_at || incomingUpdated),
    incomingUpdated,
    todo.deleted_at ? Number(todo.deleted_at) : null
  );

  return formatTodo(db.prepare('SELECT * FROM todos WHERE id = ?').get(todo.id));
}

function upsertFocus(session) {
  const existing = db.prepare('SELECT * FROM focus_sessions WHERE id = ?').get(session.id);
  const incomingUpdated = Number(session.updated_at || Date.now());
  if (existing && existing.updated_at > incomingUpdated) {
    return formatFocus(existing);
  }

  db.prepare(`
    INSERT INTO focus_sessions (
      id, label, todo_id, duration_sec, completed, date_key,
      started_at, ended_at, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      label = excluded.label,
      todo_id = excluded.todo_id,
      duration_sec = excluded.duration_sec,
      completed = excluded.completed,
      date_key = excluded.date_key,
      started_at = excluded.started_at,
      ended_at = excluded.ended_at,
      updated_at = excluded.updated_at,
      deleted_at = excluded.deleted_at
  `).run(
    session.id,
    session.label || 'Focus Session',
    session.todo_id || null,
    Number(session.duration_sec || 0),
    session.completed === false ? 0 : 1,
    session.date_key || new Date(session.started_at || Date.now()).toISOString().slice(0, 10),
    Number(session.started_at || incomingUpdated),
    Number(session.ended_at || incomingUpdated),
    incomingUpdated,
    session.deleted_at ? Number(session.deleted_at) : null
  );

  return formatFocus(db.prepare('SELECT * FROM focus_sessions WHERE id = ?').get(session.id));
}

function mergeSyncPayload(payload = {}) {
  const changed = { notes: [], todos: [], focus_sessions: [] };

  for (const n of payload.notes || []) {
    if (n && n.id) changed.notes.push(upsertNote(n));
  }
  for (const t of payload.todos || []) {
    if (t && t.id) changed.todos.push(upsertTodo(t));
  }
  for (const f of payload.focus_sessions || []) {
    if (f && f.id) changed.focus_sessions.push(upsertFocus(f));
  }

  const since = Number(payload.since || 0);
  return {
    merged: changed,
    state: getAllState(since),
  };
}

function getNoteById(id) {
  return formatNote(db.prepare('SELECT * FROM notes WHERE id = ?').get(id));
}

function getDeviceByToken(token) {
  if (!token) return null;
  const row = db
    .prepare('SELECT * FROM devices WHERE token = ? AND revoked_at IS NULL')
    .get(token);
  if (!row) return null;
  db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(Date.now(), row.id);
  return { ...row, is_master: Boolean(row.is_master) };
}

function addAuthorizedDevice({ id, name, token, is_master = false, ip = '' }) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO devices (id, name, token, is_master, ip, created_at, last_seen_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      token = excluded.token,
      is_master = excluded.is_master,
      ip = excluded.ip,
      last_seen_at = excluded.last_seen_at,
      revoked_at = NULL
  `).run(id, name || 'Device', token, is_master ? 1 : 0, ip, now, now);
  return getDeviceByToken(token);
}

function listDevices() {
  return db
    .prepare('SELECT id, name, is_master, ip, created_at, last_seen_at, revoked_at FROM devices ORDER BY is_master DESC, created_at DESC')
    .all()
    .map((d) => ({ ...d, is_master: Boolean(d.is_master) }));
}

function revokeDevice(id) {
  const now = Date.now();
  db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND is_master = 0').run(now, id);
  return listDevices();
}

// ---------- Master Auth ----------
function getMasterAuth() {
  return db.prepare('SELECT * FROM master_auth WHERE id = 1').get() || null;
}

function setMasterAuth({ pass_hash, pass_salt, recovery_hash, recovery_salt }) {
  db.prepare(`
    INSERT INTO master_auth (id, pass_hash, pass_salt, recovery_hash, recovery_salt, created_at)
    VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      pass_hash = excluded.pass_hash,
      pass_salt = excluded.pass_salt,
      recovery_hash = excluded.recovery_hash,
      recovery_salt = excluded.recovery_salt
  `).run(pass_hash, pass_salt, recovery_hash, recovery_salt, Date.now());
}

// ---------- Temporary Shares ----------
function createTempShare({ id, token, scope, note_id = null, label = '', expires_at }) {
  db.prepare(`
    INSERT INTO temp_shares (id, token, scope, note_id, label, expires_at, created_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
  `).run(id, token, scope, note_id, label, expires_at, Date.now());
  return db.prepare('SELECT * FROM temp_shares WHERE id = ?').get(id);
}

function getTempShareByToken(token) {
  if (!token) return null;
  const row = db
    .prepare('SELECT * FROM temp_shares WHERE token = ? AND revoked_at IS NULL')
    .get(token);
  if (!row) return null;
  if (Date.now() > row.expires_at) return null;
  return row;
}

function listTempShares() {
  return db
    .prepare('SELECT * FROM temp_shares WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC')
    .all(Date.now());
}

function revokeTempShare(id) {
  db.prepare('UPDATE temp_shares SET revoked_at = ? WHERE id = ?').run(Date.now(), id);
  return listTempShares();
}

// ---------- Code-Gated Chat ----------
function createChatSession({ id, code, title, created_by }) {
  db.prepare(`
    INSERT INTO chat_sessions (id, code, title, created_by, created_at, closed_at)
    VALUES (?, ?, ?, ?, ?, NULL)
  `).run(id, code, title || 'Private Chat', created_by, Date.now());
  return db.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(id);
}

function getChatSessionByCode(code) {
  if (!code) return null;
  return db
    .prepare('SELECT * FROM chat_sessions WHERE code = ? AND closed_at IS NULL')
    .get(String(code).trim().toUpperCase()) || null;
}

function getChatSessionById(id) {
  return db.prepare('SELECT * FROM chat_sessions WHERE id = ? AND closed_at IS NULL').get(id) || null;
}

function closeChatSession(id) {
  db.prepare('UPDATE chat_sessions SET closed_at = ? WHERE id = ?').run(Date.now(), id);
}

function addChatMessage({ id, session_id, sender_id, sender_name, text = '', file_note_id = null, file_name = '' }) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO chat_messages (id, session_id, sender_id, sender_name, text, file_note_id, file_name, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, session_id, sender_id, sender_name, text, file_note_id, file_name, now);
  return db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id);
}

function getChatMessages(session_id) {
  return db
    .prepare('SELECT * FROM chat_messages WHERE session_id = ? ORDER BY created_at ASC')
    .all(session_id);
}

function getAllActiveChatMessages() {
  return db
    .prepare(`
      SELECT m.*, s.code as session_code, s.title as session_title
      FROM chat_messages m
      JOIN chat_sessions s ON s.id = m.session_id
      WHERE s.closed_at IS NULL
      ORDER BY m.created_at ASC
    `)
    .all();
}

function getChatMessageById(id) {
  return db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id) || null;
}

function deleteChatMessage(id) {
  const msg = getChatMessageById(id);
  db.prepare('DELETE FROM chat_messages WHERE id = ?').run(id);
  return msg;
}

function createDeletionRequest({ id, kind, target_id, label, requested_by_id, requested_by_name }) {
  db.prepare(`
    INSERT INTO pending_deletions (id, kind, target_id, label, requested_by_id, requested_by_name, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
  `).run(id, kind, target_id, label || target_id, requested_by_id, requested_by_name || 'Child Device', Date.now());
  return db.prepare('SELECT * FROM pending_deletions WHERE id = ?').get(id);
}

function listPendingDeletions() {
  return db
    .prepare("SELECT * FROM pending_deletions WHERE status = 'pending' ORDER BY created_at DESC")
    .all();
}

function resolveDeletionRequest(id, status) {
  const row = db.prepare('SELECT * FROM pending_deletions WHERE id = ?').get(id);
  if (!row) return null;
  db.prepare('UPDATE pending_deletions SET status = ? WHERE id = ?').run(status, id);
  return row;
}

module.exports = {
  DATA_DIR,
  UPLOADS_DIR,
  getAllState,
  upsertNote,
  upsertTodo,
  upsertFocus,
  mergeSyncPayload,
  getNoteById,
  getDeviceByToken,
  addAuthorizedDevice,
  listDevices,
  revokeDevice,
  getMasterAuth,
  setMasterAuth,
  createTempShare,
  getTempShareByToken,
  listTempShares,
  revokeTempShare,
  createChatSession,
  getChatSessionByCode,
  getChatSessionById,
  closeChatSession,
  addChatMessage,
  getChatMessages,
  getAllActiveChatMessages,
  getChatMessageById,
  deleteChatMessage,
  createDeletionRequest,
  listPendingDeletions,
  resolveDeletionRequest,
};
