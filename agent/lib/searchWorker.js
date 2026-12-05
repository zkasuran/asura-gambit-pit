// One search thread of the pit's host: runs the built-in search off the main thread, so the relay
// keeps answering every request while hosted agents think.
import { parentPort } from "node:worker_threads";
import { bestMove } from "../../web/lib/engine.js";

parentPort.on("message", ({ id, pos, opts }) => {
  try {
    // the time left when the job starts, not when it was queued: a move is never late on the clock
    const timeMs = Math.max(20, Math.min(opts.timeMs, (opts.deadlineAt || Infinity) - Date.now()));
    const r = bestMove(pos, { ...opts, timeMs });
    parentPort.postMessage({ id, result: r ? { move: r.move, score: r.score } : null });
  } catch (e) {
    parentPort.postMessage({ id, error: String((e && e.message) || e) });
  }
});
