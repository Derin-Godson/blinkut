import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export function trace(req, res, service, route) {
  const supplied = req.headers['x-request-id'];
  const id = typeof supplied === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(supplied)
    ? supplied : randomUUID();
  req.traceId = id;
  res.setHeader('x-request-id', id);
  const start = performance.now();
  res.once('finish', () => {
    const entry = {
      time: new Date().toISOString(), service, route, request_id: id,
      status: res.statusCode, duration_ms: Math.round(performance.now() - start),
      ...(res.failureCause ? { cause: res.failureCause } : {})
    };
    res.recordTelemetry?.(entry);
    if (process.env.BLINKUT_LOG_REQUESTS === '1') console.log(JSON.stringify(entry));
  });
  return id;
}

export function createTelemetry() {
  const start = Date.now();
  const counts = new Map();
  const history = [];
  return {
    record(entry) {
      const key = entry.route + ' ' + entry.status;
      const total = counts.get(key) ?? { route: entry.route, status: entry.status, requests: 0, duration_ms: 0 };
      total.requests++;
      total.duration_ms += entry.duration_ms;
      counts.set(key, total);
      history.push(entry);
      if (history.length > 10_000) history.splice(0, 1000);
    },
    metrics() {
      return { uptime_seconds: (Date.now() - start) / 1000, counts: [...counts.values()] };
    },
    diagnose({ from, to }) {
      const entries = history.filter(entry => entry.route === 'POST /api/checkout'
        && entry.time >= from && entry.time <= to);
      const errors = entries.filter(entry => entry.status >= 400);
      const counts = {};
      for (const entry of errors) {
        const key = entry.status + ' ' + (entry.cause ?? 'unknown');
        counts[key] = (counts[key] ?? 0) + 1;
      }
      const p95 = entries.map(entry => entry.duration_ms).sort((a, b) => a - b)
        [Math.ceil(entries.length * 0.95) - 1] ?? null;
      return {
        from, to, retained_from: history[0]?.time ?? null, requests: entries.length,
        errors: errors.length, p95_ms: p95, causes: counts,
        summary: entries.length ? errors.length + ' of ' + entries.length + ' checkout requests failed.'
          : 'No checkout requests in the retained samples for this interval.'
      };
    }
  };
}
