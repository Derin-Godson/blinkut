import { RequestError } from './http.js';

export function createAdmission({ concurrency, waiting, perMinute, waitMs = 1500 }) {
  let active = 0;
  const queue = [];
  const counters = new Map();
  let minute = 0;

  function release() {
    const next = queue.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
    } else {
      active--;
    }
  }

  return async function admit(user, signal) {
    const now = Math.floor(Date.now() / 60_000);
    if (minute !== now) {
      counters.clear();
      minute = now;
    }
    const used = counters.get(user) ?? 0;
    if (used >= perMinute) throw new RequestError(429, 'Per-user flash sale rate limit');
    counters.set(user, used + 1);

    if (active < concurrency) {
      active++;
    } else {
      if (queue.length >= waiting) throw new RequestError(429, 'Flash sale waiting room full');
      await new Promise((resolve, reject) => {
        const ticket = {
          resolve() {
            signal.removeEventListener('abort', cancelled);
            resolve();
          },
          timer: setTimeout(() => leave('Flash sale waiting room timed out'), waitMs)
        };
        function leave(message) {
          const index = queue.indexOf(ticket);
          if (index === -1) return;
          queue.splice(index, 1);
          clearTimeout(ticket.timer);
          signal.removeEventListener('abort', cancelled);
          reject(new RequestError(429, message));
        }
        const cancelled = () => leave('Caller disconnected');
        queue.push(ticket);
        if (signal.aborted) cancelled();
        else signal.addEventListener('abort', cancelled, { once: true });
      });
    }
    return release;
  };
}
