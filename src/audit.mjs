import {currentVia} from './lib/via.mjs';

// Append-only audit log. An action made through the AI connector is recorded with actor 'ai_connector' (and the
// person it acted for in user_id). Never store document content or credentials here.
export async function audit(db, {userId = null, actor = null, action, entityType, entityId = null, details = {}}) {
  await db.query(
    'INSERT INTO audit_log(user_id, actor, action, entity_type, entity_id, details) VALUES ($1,$2,$3,$4,$5,$6)',
    [userId, actor || currentVia() || 'user', action, entityType, entityId === null ? null : String(entityId), details],
  );
}
