import { createHmac, timingSafeEqual } from 'node:crypto';

function signature(secret, timestamp, rawBody) {
  return createHmac('sha256', secret).update(timestamp + '.').update(rawBody).digest();
}

export function signPayment(secret, rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  return 't=' + timestamp + ',v1=' + signature(secret, timestamp, rawBody).toString('hex');
}

export function verifyPayment(secret, rawBody, header) {
  const fields = /^t=(\d{1,12}),v1=([a-fA-F0-9]{64})$/.exec(header ?? '');
  if (!fields) return false;
  const [, timestamp, hex] = fields;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
  return timingSafeEqual(signature(secret, timestamp, rawBody), Buffer.from(hex, 'hex'));
}

export function deliverMockPayment(url, secret, payment, signal) {
  const body = JSON.stringify({ order_id: payment.id, status: payment.mock_result });
  return fetch(new URL('/api/payments/webhook', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': signPayment(secret, body), 'x-request-id': payment.id },
    body,
    signal
  });
}
