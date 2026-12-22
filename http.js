import { timingSafeEqual } from 'node:crypto';

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 4096) {
      req.resume();
      throw new RequestError(413, 'Request body too large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function parseJson(rawBody) {
  try {
    return JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new RequestError(400, 'Expected valid JSON');
  }
}

export function bearerMatches(req, expected) {
  const supplied = Buffer.from(req.headers.authorization ?? '');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export function sendError(res, error) {
  if (error instanceof RequestError) return send(res, error.status, { error: error.message });
  if (error.errcode === 5) {
    return send(res, 429, { error: 'Database busy' }, { 'retry-after': '1' });
  }
  console.error(error);
  return send(res, 500, { error: 'Request failed' });
}
