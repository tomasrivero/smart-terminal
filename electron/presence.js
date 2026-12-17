'use strict';

/**
 * How present the person is, as the company sees it: active in Smart
 * Terminal, active in another app, idle (5 to 15 minutes without touching the
 * computer), or away (longer, or the screen locked). Offline is the server's
 * to say: it is when the connection is gone.
 *
 * Only the state and how long the computer has been idle leave the machine;
 * never which other app it is.
 */
const IDLE_AFTER_S = 5 * 60;
const AWAY_AFTER_S = 15 * 60;

function presenceState({ idleSeconds = 0, focused = false, locked = false } = {}) {
  const idle = Math.max(0, Number(idleSeconds) || 0);
  if (locked || idle >= AWAY_AFTER_S) return { state: 'away', idleSeconds: idle };
  if (idle >= IDLE_AFTER_S) return { state: 'idle', idleSeconds: idle };
  return { state: focused ? 'active' : 'elsewhere', idleSeconds: idle };
}

module.exports = { presenceState, IDLE_AFTER_S, AWAY_AFTER_S };
