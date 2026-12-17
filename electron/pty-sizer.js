'use strict';

/**
 * One say over a session's size, for everything that can take it.
 *
 * The app gives a session its size. A phone paired through Remote, or a
 * browser through the company's server, may take the session at its own width
 * so it can be read there. Each of those keeps its own idea of who has the
 * session; this is where they meet, so one of them giving the size back does
 * not undo another that still has it.
 *
 * The rule: the latest to take it has it. When it gives the size back, the one
 * that had it before gets its size again; when nobody has it, the app's size
 * comes back.
 *
 * A taker says which it is by its own `drives(ptyId)`: true when it calls in,
 * it is taking the session; false, it is giving it back.
 */
class PtySizer {
  /** @param resize (ptyId, cols, rows) => void: the session's real size. */
  constructor(resize) {
    this.apply = resize;
    /** ptyId → { cols, rows }: the size the app gave it. */
    this.appSizes = new Map();
    /** ptyId → Map<taker, { cols, rows }>, oldest first. */
    this.takers = new Map();
  }

  /**
   * Whether anyone but the app has the session's size. A taker that let go
   * without saying so (it stopped, it lost its connection) is dropped here.
   */
  drives(ptyId) {
    const held = this.takers.get(ptyId);
    if (!held) return false;
    for (const taker of [...held.keys()]) if (!taker.drives(ptyId)) held.delete(taker);
    if (!held.size) this.takers.delete(ptyId);
    return held.size > 0;
  }

  /** The app sized the session: applied unless someone else has it. */
  app(ptyId, cols, rows) {
    this.appSizes.set(ptyId, { cols, rows });
    if (!this.drives(ptyId)) this.apply(ptyId, cols, rows);
  }

  /** A taker resized the session: its own `drives` tells taking from giving back. */
  from(taker, ptyId, cols, rows) {
    if (!taker) return;
    if (taker.drives(ptyId)) this.take(taker, ptyId, cols, rows);
    else this.release(taker, ptyId, { cols, rows });
  }

  take(taker, ptyId, cols, rows) {
    let held = this.takers.get(ptyId);
    if (!held) this.takers.set(ptyId, (held = new Map()));
    held.delete(taker); // to the end: the latest
    held.set(taker, { cols, rows });
    this.apply(ptyId, cols, rows);
  }

  release(taker, ptyId, fallback = null) {
    const held = this.takers.get(ptyId);
    // Only the one whose size the session has now changes anything by letting go.
    const wasLatest = held ? [...held.keys()].at(-1) === taker : false;
    held?.delete(taker);
    if (held && !held.size) this.takers.delete(ptyId);
    if (held?.size) {
      if (!wasLatest) return;
      const latest = [...held.values()].at(-1);
      this.apply(ptyId, latest.cols, latest.rows);
      return;
    }
    const back = this.appSizes.get(ptyId) ?? fallback;
    if (back) this.apply(ptyId, back.cols, back.rows);
  }

  forget(ptyId) {
    this.appSizes.delete(ptyId);
    this.takers.delete(ptyId);
  }
}

module.exports = { PtySizer };
