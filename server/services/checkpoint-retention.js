function createCheckpointRetention({ db, maxAgeDays = 14, maxThreads = 500, now = () => Date.now() } = {}) {
  if (!db) throw new Error('checkpoint database is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS lingxi_checkpoint_runs (
      thread_id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL,
      graph_mode TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lingxi_checkpoint_runs_created_at
      ON lingxi_checkpoint_runs(created_at DESC);
  `);

  const upsertRun = db.prepare(`
    INSERT INTO lingxi_checkpoint_runs(thread_id, character_id, graph_mode, created_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(thread_id) DO UPDATE SET
      character_id = excluded.character_id,
      graph_mode = excluded.graph_mode,
      created_at = excluded.created_at
  `);
  const deleteWrites = db.prepare('DELETE FROM writes WHERE thread_id = ?');
  const deleteCheckpoints = db.prepare('DELETE FROM checkpoints WHERE thread_id = ?');
  const deleteRun = db.prepare('DELETE FROM lingxi_checkpoint_runs WHERE thread_id = ?');
  const deleteThreads = db.transaction(threadIds => {
    for (const threadId of threadIds) {
      deleteWrites.run(threadId);
      deleteCheckpoints.run(threadId);
      deleteRun.run(threadId);
    }
  });

  function recordRun({ threadId, characterId, graphMode }) {
    upsertRun.run(String(threadId), String(characterId), String(graphMode), now());
  }

  function cleanup() {
    const cutoff = now() - Math.max(1, Number(maxAgeDays)) * 24 * 60 * 60 * 1000;
    const expired = db.prepare('SELECT thread_id FROM lingxi_checkpoint_runs WHERE created_at < ?').all(cutoff);
    const overflow = db.prepare(`
      SELECT thread_id FROM lingxi_checkpoint_runs
      ORDER BY created_at DESC
      LIMIT -1 OFFSET ?
    `).all(Math.max(1, Number(maxThreads)));
    const threadIds = [...new Set([...expired, ...overflow].map(row => row.thread_id))];
    if (threadIds.length) deleteThreads(threadIds);
    return { deleted: threadIds.length, cutoff, maxThreads: Math.max(1, Number(maxThreads)) };
  }

  function stats() {
    const row = db.prepare(`
      SELECT COUNT(*) AS threads, MIN(created_at) AS oldestAt, MAX(created_at) AS newestAt
      FROM lingxi_checkpoint_runs
    `).get();
    return {
      threads: Number(row?.threads || 0),
      oldestAt: row?.oldestAt || null,
      newestAt: row?.newestAt || null,
      maxAgeDays: Math.max(1, Number(maxAgeDays)),
      maxThreads: Math.max(1, Number(maxThreads)),
    };
  }

  return { recordRun, cleanup, stats };
}

module.exports = { createCheckpointRetention };
