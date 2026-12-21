import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/*
 * Almacén local de FacturaPro Desktop.
 * - mirror: espejo de las filas de Supabase para lectura sin conexión.
 * - outbox: cola de escrituras pendientes de sincronizar.
 * - sync_state: metadatos (última sincronización, sesión, versión).
 */
export function createLocalStore(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS mirror (
      empresa_id TEXT NOT NULL,
      table_name TEXT NOT NULL,
      row_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (empresa_id, table_name, row_id)
    );
    CREATE TABLE IF NOT EXISTS outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      empresa_id TEXT NOT NULL,
      table_name TEXT NOT NULL,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      payload TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const upsertMirror = db.prepare(`
    INSERT INTO mirror (empresa_id, table_name, row_id, payload, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (empresa_id, table_name, row_id)
    DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
  `);
  const selectMirror = db.prepare('SELECT row_id, payload FROM mirror WHERE empresa_id = ? AND table_name = ? ORDER BY row_id');
  const insertOutbox = db.prepare(`
    INSERT INTO outbox (empresa_id, table_name, method, path, payload, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const selectPending = db.prepare("SELECT * FROM outbox WHERE empresa_id = ? AND status = 'pending' ORDER BY id");
  const countPending = db.prepare("SELECT COUNT(*) AS total FROM outbox WHERE status = 'pending'");
  const markOutbox = db.prepare('UPDATE outbox SET status = ?, attempts = attempts + 1, last_error = ? WHERE id = ?');
  const putState = db.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');
  const getState = db.prepare('SELECT value FROM sync_state WHERE key = ?');

  return {
    upsertRows(empresaId, tableName, rows) {
      const now = new Date().toISOString();
      db.exec('BEGIN');
      try {
        for (const row of rows) {
          const rowId = String(row.id ?? row.key ?? JSON.stringify(row).slice(0, 64));
          upsertMirror.run(empresaId, tableName, rowId, JSON.stringify(row), now);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    readRows(empresaId, tableName) {
      return selectMirror.all(empresaId, tableName).map((entry) => JSON.parse(entry.payload));
    },
    enqueue({ empresaId, tableName, method, path, payload }) {
      const result = insertOutbox.run(
        empresaId, tableName, method, path,
        payload === undefined ? null : JSON.stringify(payload),
        new Date().toISOString()
      );
      return Number(result.lastInsertRowid);
    },
    pending(empresaId) {
      return selectPending.all(empresaId).map((row) => ({
        ...row,
        payload: row.payload ? JSON.parse(row.payload) : null
      }));
    },
    pendingCount() {
      return Number(countPending.get().total);
    },
    markSynced(id) { markOutbox.run('synced', null, id); },
    markFailed(id, error) { markOutbox.run('failed', String(error).slice(0, 500), id); },
    setState(key, value) { putState.run(key, String(value)); },
    getState(key) { return getState.get(key)?.value ?? null; },
    close() { db.close(); }
  };
}
