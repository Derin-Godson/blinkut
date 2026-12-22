import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { scenario } from 'k6/execution';

const base = __ENV.BLINKUT_BASE_URL || 'http://127.0.0.1:8080';
const stock = Number(__ENV.BLINKUT_TEST_STOCK || 10);
const attempts = Number(__ENV.BLINKUT_TEST_ATTEMPTS || 100);
const vus = Math.min(Number(__ENV.BLINKUT_TEST_VUS || 50), attempts);
const accepted = new Counter('reservations_accepted');
const soldOut = new Counter('reservations_sold_out');
const shed = new Counter('reservations_shed');
const unexpected = new Rate('reserve_unexpected');
const duration = new Trend('reserve_duration', true);

export const options = {
  scenarios: {
    flash: {
      executor: 'shared-iterations',
      vus,
      iterations: attempts,
      maxDuration: '45s'
    }
  },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'max'],
  thresholds: {
    reservations_accepted: ['count==' + stock],
    reserve_unexpected: ['rate==0'],
    iterations: ['count==' + attempts]
  }
};

export function setup() {
  const store_id = 'k6-' + Date.now() + '-' + Math.floor(Math.random() * 1e8);
  const headers = { 'content-type': 'application/json' };
  if (__ENV.BLINKUT_EVAL_KEY) headers.authorization = 'Bearer ' + __ENV.BLINKUT_EVAL_KEY;
  const response = http.post(base + '/api/eval/setup',
    JSON.stringify({ store_id, product_id: 'flash', stock, users: attempts }), { headers });
  if (response.status !== 200) throw new Error('Evaluation setup failed with ' + response.status);
  return { store_id, users: response.json('users') };
}

export default function ({ store_id, users }) {
  const response = http.post(base + '/api/cart/reserve',
    JSON.stringify({ store_id, product_id: 'flash', qty: 1 }), {
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + users[scenario.iterationInTest].token
      },
      responseCallback: http.expectedStatuses(201, 409, 429)
    });
  const reserved = response.status === 201 && !!response.json('reservation_id');
  const limited = response.status === 429 && !!response.headers['Retry-After'];
  check(response, { 'reserved, sold out or shed with Retry-After': () =>
    reserved || response.status === 409 || limited });
  accepted.add(reserved ? 1 : 0);
  soldOut.add(response.status === 409 ? 1 : 0);
  shed.add(limited ? 1 : 0);
  unexpected.add(!(reserved || response.status === 409 || limited));
  duration.add(response.timings.duration);
}

export function handleSummary(data) {
  const results = {
    attempts,
    vus,
    initial_stock: stock,
    reserved: data.metrics.reservations_accepted?.values.count ?? 0,
    sold_out: data.metrics.reservations_sold_out?.values.count ?? 0,
    shed: data.metrics.reservations_shed?.values.count ?? 0,
    reservation_requests_per_second: data.metrics.iterations?.values.rate ?? 0,
    reservation_p95_ms: data.metrics.reserve_duration?.values['p(95)'] ?? null,
    unexpected_error_rate: data.metrics.reserve_unexpected?.values.rate ?? null
  };
  results.oversell_count = Math.max(0, results.reserved - results.initial_stock);
  const report = JSON.stringify(results, null, 2) + '\n';
  return __ENV.BLINKUT_REPORT_PATH ? { stdout: report, [__ENV.BLINKUT_REPORT_PATH]: report } : { stdout: report };
}
