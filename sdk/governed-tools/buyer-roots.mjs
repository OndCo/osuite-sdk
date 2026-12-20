import { DatabaseSync } from 'node:sqlite';
import { safeId } from '../runtime/protocol.mjs';
import { ownerReceiptKey } from './owner-receipt.mjs';

export function instant(value) {
  return typeof value === 'string' && value.length === 24 && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

// One buyer-controlled database per workspace. A successor closes the preceding
// interval without overwriting its original expiry or verification material.
export function openBuyerRoots(path, orgId) {
  if (!safeId(orgId)) throw new Error('INVALID_WORKSPACE');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS buyer_roots (
    org_id TEXT NOT NULL, role TEXT NOT NULL, subject TEXT NOT NULL,
    key_id TEXT PRIMARY KEY NOT NULL, public_key TEXT NOT NULL,
    valid_from TEXT NOT NULL, expires_at TEXT NOT NULL,
    UNIQUE(org_id, role, subject, valid_from)
  ) STRICT`);
  const rows = db.prepare('SELECT * FROM buyer_roots ORDER BY rowid');
  if (rows.all().some(row => row.org_id !== orgId)) {
    db.close();
    throw new Error('WORKSPACE_MISMATCH');
  }
  return {
    register({ role, subject, public_key, valid_from, expires_at }, previousKeyId = null) {
      const pin = ownerReceiptKey(public_key);
      if (!pin || pin.key.export({ type: 'spki', format: 'der' }).toString('base64') !== public_key
          || !['approver', 'owner', 'producer', 'witness'].includes(role) || !safeId(subject)
          || (role === 'producer' && subject !== orgId)
          || !instant(valid_from) || !instant(expires_at) || valid_from >= expires_at) throw new Error('INVALID_ROOT');
      db.exec('BEGIN IMMEDIATE');
      try {
        const history = rows.all();
        if (history.some(row => row.org_id !== orgId)) throw new Error('WORKSPACE_MISMATCH');
        if (history.some(row => row.key_id === pin.id)) throw new Error('KEY_REUSE');
        const last = history.findLast(row => row.role === role && row.subject === subject);
        if ((last?.key_id ?? null) !== previousKeyId || (last && valid_from <= last.valid_from)) {
          throw new Error('INVALID_ROTATION');
        }
        db.prepare('INSERT INTO buyer_roots VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(orgId, role, subject, pin.id, public_key, valid_from, expires_at);
        db.exec('COMMIT');
        return pin.id;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    snapshot: () => ({ schema_version: 'osuite.buyer_roots.v1', org_id: orgId, history: rows.all() }),
    close: () => db.close(),
  };
}

export function resolveBuyerRoot(roots, role, subject, keyId, time) {
  if (!instant(time) || roots?.schema_version !== 'osuite.buyer_roots.v1' || !Array.isArray(roots.history)) return null;
  const row = roots.history.findLast(entry => entry.org_id === roots.org_id && entry.role === role
    && entry.subject === subject && entry.valid_from <= time);
  if (!row || row.key_id !== keyId || time >= row.expires_at) return null;
  const pin = ownerReceiptKey(row.public_key);
  return pin?.id === keyId ? { ...pin, public_key: row.public_key } : null;
}
