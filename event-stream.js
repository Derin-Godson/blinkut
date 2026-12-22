import { createClient } from 'redis';

export const inventoryStream = process.env.BLINKUT_INVENTORY_STREAM ?? 'blinkut:inventory:v1';

export function createBroker(url = process.env.BLINKUT_REDIS_URL ?? 'redis://127.0.0.1:6379', socket) {
  const client = createClient({ url, socket, disableOfflineQueue: true });
  client.on('error', error => console.error('Redis Streams:', error.message));
  return client;
}

export async function connectBroker(url, socket) {
  const client = createBroker(url, socket);
  await client.connect();
  return client;
}

function entry([offset, fields]) {
  if (fields.length !== 2 || fields[0] !== 'event') throw new Error('Invalid inventory stream entry');
  return { offset, event: JSON.parse(fields[1]) };
}

export async function readStream(client, stream, offset, limit = 100) {
  const rows = await client.sendCommand(['XRANGE', stream, offset, '+', 'COUNT', String(limit + 1)]);
  // Reading inclusively then dropping the checkpoint also works with Redis 5.
  return rows.filter(([id]) => id !== offset).slice(0, limit).map(entry);
}

export async function publishOutbox(inventory, client, stream) {
  const [tail] = await client.sendCommand(['XREVRANGE', stream, '+', '-', 'COUNT', '1']);
  let sequence = 0;
  if (tail) {
    const { offset, event } = entry(tail);
    sequence = Number(offset.split('-')[0]);
    if (event.sequence !== sequence || inventory.outboxEventId(sequence) !== event.event_id) {
      throw new Error('Stream tail does not belong to this inventory outbox');
    }
  }
  const rows = inventory.outboxAfter(sequence);
  for (const event of rows) {
    const id = event.sequence + '-0';
    const serialized = JSON.stringify(event);
    try {
      await client.sendCommand(['XADD', stream, id, 'event', serialized]);
    } catch (error) {
      // Another publisher may have appended this row, or the acknowledgement may have been lost.
      const [existing] = await client.sendCommand(['XRANGE', stream, id, id]);
      if (!existing || existing[1][0] !== 'event' || existing[1][1] !== serialized) throw error;
    }
  }
  return rows.length;
}
