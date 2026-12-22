import { createInterface } from 'node:readline';

const base = process.env.BLINKUT_OPS_URL ?? 'http://127.0.0.1:8080';
const tool = {
  name: 'why_checkout_errors_spiked',
  description: 'Explain checkout HTTP error counts, causes and duration for an ISO 8601 interval using the gateway logs and RED metrics. Pass the date and timezone for wall-clock questions.',
  inputSchema: {
    type: 'object',
    properties: { from: { type: 'string' }, to: { type: 'string' } },
    required: ['from', 'to'],
    additionalProperties: false
  }
};

function emit(value) {
  process.stdout.write(JSON.stringify(value) + '\n');
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    emit({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    continue;
  }
  if (message.id === undefined) continue;
  const reply = { jsonrpc: '2.0', id: message.id };
  try {
    switch (message.method) {
      case 'initialize':
        reply.result = {
          protocolVersion: '2024-11-05', capabilities: { tools: {} },
          serverInfo: { name: 'blinkut-ops', version: '0.1.0' }
        };
        break;
      case 'ping':
        reply.result = {};
        break;
      case 'tools/list':
        reply.result = { tools: [tool] };
        break;
      case 'tools/call': {
        const args = message.params?.arguments;
        if (message.params?.name !== tool.name || typeof args?.from !== 'string' || typeof args?.to !== 'string') {
          reply.error = { code: -32602, message: 'Supply the checkout tool name and an ISO 8601 interval' };
          break;
        }
        const url = new URL('/ops/diagnose', base);
        url.search = new URLSearchParams({ from: args.from, to: args.to }).toString();
        const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
        const data = await response.json();
        reply.result = {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          ...(response.ok ? {} : { isError: true })
        };
        break;
      }
      default:
        reply.error = { code: -32601, message: 'Method not found' };
    }
  } catch {
    reply.result = { content: [{ type: 'text', text: 'Blinkut diagnostics unavailable' }], isError: true };
  }
  emit(reply);
}
