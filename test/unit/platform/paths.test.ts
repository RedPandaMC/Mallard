import * as assert from 'assert';
import * as os from 'os';
import * as path from 'path';
import { expandHome } from '../../../src/extension-backend/util/paths';

describe('expandHome (a leading ~ in a certificate or OTel path setting)', () => {
  it('expands ~, ~/x and ~\\x against the home directory of the host that runs the extension', () => {
    assert.strictEqual(expandHome('~', '/home/me', path.posix), '/home/me');
    assert.strictEqual(expandHome('~/certs/client.pem', '/home/me', path.posix), '/home/me/certs/client.pem');
    assert.strictEqual(expandHome('~/certs/client.pem', 'C:\\Users\\me', path.win32), 'C:\\Users\\me\\certs\\client.pem');
    assert.strictEqual(expandHome('~\\certs\\client.pem', 'C:\\Users\\me', path.win32), 'C:\\Users\\me\\certs\\client.pem');
  });

  it('leaves everything else alone: absolute and drive paths, ~user, a ~ that is not the first character, empty', () => {
    for (const p of ['/etc/ssl/ca.pem', 'C:\\certs\\ca.pem', '\\\\nas\\share\\ca.pem', '~other/ca.pem', 'certs/~/ca.pem', '~ca.pem', '']) {
      assert.strictEqual(expandHome(p, '/home/me', path.posix), p);
    }
  });

  it('defaults to the real home directory and path module', () => {
    assert.strictEqual(expandHome('~/x'), path.join(os.homedir(), 'x'));
  });
});
