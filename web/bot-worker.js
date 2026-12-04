// Runs the trainer agent's search off the main thread so clocks and clicks stay responsive.
import { bestMove } from "./lib/engine.js";

self.onmessage = (e) => {
  const { id, pos, opts } = e.data;
  const r = bestMove(pos, opts);
  self.postMessage({ id, move: r ? r.move : null, score: r ? r.score : 0, depth: r ? r.depth : 0 });
};
