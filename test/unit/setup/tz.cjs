/**
 * Root hook: after every test, put the process time zone back to what it was at start-up.
 *
 * Several tests switch `process.env.TZ` to check day/hour bucketing in other zones and restore it with
 * `delete process.env.TZ`. On Linux that is enough; on Windows an unset `TZ` does not make Node go back to
 * the system zone, so one test's zone leaked into every test after it (day keys a day off, expectations
 * built from local wall times failing). Re-assigning the start-up zone makes each test independent of the
 * ones before it on every platform, and does nothing when nothing changed.
 */
'use strict';

const startupZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const startupEnvZone = process.env['TZ'];

exports.mochaHooks = {
  afterEach() {
    if (Intl.DateTimeFormat().resolvedOptions().timeZone === startupZone) return;
    process.env['TZ'] = startupEnvZone ?? startupZone;
  },
};
