import { strict as assert } from 'assert';
import { ConsoleLogger } from '../../../src/extension-backend/util/logger';

describe('ConsoleLogger: one entry, one line', () => {
  it('text from outside cannot forge a second log line in the Output channel', () => {
    const lines: string[] = [];
    const logger = new ConsoleLogger();
    logger.attachSink({ appendLine: (l: string) => void lines.push(l) });
    const log = console.log;
    console.log = () => undefined; // the console copy is not under test
    try {
      logger.info('tag\nx', 'file said:\n2026-01-01T00:00:00.000Z [error] [forged] pwned', 'a\r\nb');
    } finally {
      console.log = log;
    }
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0]!, /[\r\n]/);
    assert.match(lines[0]!, /file said:\\n2026-01-01T00:00:00.000Z \[error\] \[forged\] pwned a\\nb$/);
  });

  it('the console copy is one line per string too, and leaves other values alone', () => {
    const calls: unknown[][] = [];
    const log = console.warn;
    console.warn = (...a: unknown[]) => void calls.push(a);
    const err = new Error('boom');
    const obj = { a: 1 };
    try {
      new ConsoleLogger().warn('t\nag', 'm\r\nsg', 'x\ny', 7, err, obj);
    } finally {
      console.warn = log;
    }
    assert.deepEqual(calls[0]!.slice(0, 3), ['[mallard:t\\nag]', 'm\\nsg', 'x\\ny']);
    assert.equal(calls[0]![3], 7);
    assert.equal(calls[0]![4], err);
    assert.equal(calls[0]![5], obj);
  });
});
