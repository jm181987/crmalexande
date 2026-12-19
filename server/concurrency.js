// Bounded concurrency for tenant queries.
//
// The dashboard mounts four endpoints at once and two of them fan out
// with Promise.all (6 queries each): ~15 simultaneous tenant queries
// against a pool of 10, so checkouts queued past the 5 s connection
// timeout and sections failed/hung. Queueing in-process instead keeps
// at most `max` tenant queries on pooled connections at any moment;
// the rest wait here (no DB timeout ticking) and run as slots free up.
export function createConcurrencyLimiter(max = 6) {
  const limit = Math.max(1, Number(max) || 1);
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < limit && queue.length) {
      active++;
      queue.shift()();
    }
  };
  return {
    get active() { return active; },
    get queued() { return queue.length; },
    async run(fn) {
      await new Promise(resolve => { queue.push(resolve); pump(); });
      try {
        return await fn();
      } finally {
        active--;
        pump();
      }
    }
  };
}
