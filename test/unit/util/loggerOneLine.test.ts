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
});
