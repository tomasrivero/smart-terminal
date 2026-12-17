'use strict';

/**
 * Every open WebSocket, held against the sign-in that opened it.
 *
 * A socket is checked when it is upgraded, but it can stay open for days. So a
 * socket is closed when its sign-in ends: signed out, revoked by an
 * administrator, the account disabled, the password changed or reset. It is
 * also closed when the sign-in runs out, which a sweep finds even when nothing
 * on this server said so.
 */
function createLiveSockets({ store, everyMs = 30_000, log = () => {} }) {
  /** token id → { userId, conns: Set<conn> } */
  const byToken = new Map();

  function watch(tokenId, userId, conn) {
    let entry = byToken.get(tokenId);
    if (!entry) byToken.set(tokenId, (entry = { userId, conns: new Set() }));
    entry.conns.add(conn);
    conn.on('close', () => {
      entry.conns.delete(conn);
      if (!entry.conns.size && byToken.get(tokenId) === entry) byToken.delete(tokenId);
    });
  }

  function drop(tokenId, reason = 'Signed out.') {
    const entry = byToken.get(tokenId);
    if (!entry) return;
    byToken.delete(tokenId);
    for (const conn of entry.conns) conn.close(4001, reason);
  }

  function dropUser(userId, reason = 'Signed out.') {
    for (const [tokenId, entry] of [...byToken]) if (entry.userId === userId) drop(tokenId, reason);
  }

  async function sweep() {
    for (const tokenId of [...byToken.keys()]) {
      if (!(await store.tokenLive(tokenId))) drop(tokenId, 'Your sign-in ended. Sign in again.');
    }
  }

  const timer = setInterval(() => sweep().catch((error) => log(`live sockets: ${error.message}`)), everyMs);
  timer.unref?.();

  return {
    watch,
    drop,
    dropUser,
    sweep,
    stop: () => clearInterval(timer),
    size: () => byToken.size,
  };
}

module.exports = { createLiveSockets };
