import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const digest = token => createHash('sha256').update(token).digest('hex');

export function openUsers(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS evaluator_users (
      id TEXT PRIMARY KEY NOT NULL,
      digest TEXT NOT NULL UNIQUE
    ) STRICT;
  `);

  const find = db.prepare('SELECT id FROM evaluator_users WHERE digest = ?');
  const insert = db.prepare('INSERT INTO evaluator_users VALUES (?, ?)');
  return {
    identify(header) {
      const token = /^Bearer ([a-f0-9]{64})$/.exec(header ?? '')?.[1];
      return token ? find.get(digest(token))?.id : undefined;
    },
    issue(count) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const users = Array.from({ length: count }, () => {
          const id = randomUUID();
          const token = randomBytes(32).toString('hex');
          insert.run(id, digest(token));
          return { id, token };
        });
        db.exec('COMMIT');
        return users;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => db.close()
  };
}
