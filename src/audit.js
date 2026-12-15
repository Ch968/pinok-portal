const { pool } = require('./db');

// Records who did what and when. Pass a transaction client when the change is part of one.
async function audit(client, actorId, action, entity, entityId, details) {
  const run = client ? client.query.bind(client) : pool.query.bind(pool);
  await run(
    'INSERT INTO audit_log (actor_id, action, entity, entity_id, details) VALUES ($1, $2, $3, $4, $5)',
    [actorId, action, entity, String(entityId), details ? JSON.stringify(details) : null]
  );
}

module.exports = { audit };