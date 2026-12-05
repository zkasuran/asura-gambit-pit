// A pool of search threads for the pit's host. Every hosted agent's built-in search runs here,
// first come first served, so many agents share the machine's cores and the relay stays quick.
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

const WORKER = new URL("./searchWorker.js", import.meta.url);

export function createSearchPool({ size = Math.max(1, availableParallelism() - 1) } = {}) {
  const queue = [];
  const idle = [];
  const busy = new Map(); // worker -> job
  const workers = new Set();
  let seq = 0;
  let closed = false;

  function spawnOne() {
    const w = new Worker(WORKER);
    workers.add(w);
    w.on("message", (m) => {
      const job = busy.get(w);
      busy.delete(w);
      if (job) {
        if (m.error) job.reject(new Error(m.error));
        else job.resolve(m.result);
      }
      idle.push(w);
      pump();
    });
    w.on("error", (e) => {
      const job = busy.get(w);
      busy.delete(w);
      if (job) job.reject(e);
    });
    w.on("exit", () => {
      workers.delete(w);
      const i = idle.indexOf(w);
      if (i >= 0) idle.splice(i, 1);
      const job = busy.get(w);
      busy.delete(w);
      if (job) job.reject(new Error("search thread stopped"));
      if (!closed) spawnOne(); // replace a thread that crashed
    });
    idle.push(w);
  }

  function pump() {
    while (idle.length && queue.length) {
      const w = idle.shift();
      const job = queue.shift();
      busy.set(w, job);
      w.postMessage({ id: job.id, pos: job.pos, opts: job.opts });
    }
  }

  for (let i = 0; i < size; i++) spawnOne();

  return {
    size,
    /// bestMove(pos, opts) off the main thread. The time budget counts from the call, so a job
    /// that waited in the queue searches only for the time that is left.
    bestMove(pos, opts = {}) {
      if (closed) return Promise.reject(new Error("the search pool is closed"));
      const { random, ...rest } = opts; // a function cannot cross threads; the thread uses Math.random
      return new Promise((resolve, reject) => {
        queue.push({ id: ++seq, pos, opts: { ...rest, deadlineAt: Date.now() + (rest.timeMs || 1500) }, resolve, reject });
        pump();
      });
    },
    get queued() {
      return queue.length;
    },
    async close() {
      closed = true;
      for (const job of queue.splice(0)) job.reject(new Error("the search pool is closed"));
      await Promise.all([...workers].map((w) => w.terminate()));
    },
  };
}
