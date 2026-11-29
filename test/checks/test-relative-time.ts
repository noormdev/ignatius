// relativeTime turns a stamp into the coarse age the change review shows next to each item.

import { assert } from '../assert';
import { relativeTime } from '../../src/app/logic/relative-time';

const NOW = Date.parse('2026-11-26T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const cases: [string, string, string][] = [
  ['now', ago(0), 'just now'],
  ['59 seconds', ago(59 * SECOND), 'just now'],
  ['a clock ahead of the server', ago(-5 * MINUTE), 'just now'],
  ['one minute', ago(MINUTE), '1 min ago'],
  ['twelve minutes', ago(12 * MINUTE), '12 min ago'],
  ['59 minutes', ago(59 * MINUTE), '59 min ago'],
  ['one hour', ago(HOUR), '1 h ago'],
  ['three hours', ago(3 * HOUR), '3 h ago'],
  ['23 hours', ago(23 * HOUR), '23 h ago'],
  ['one day', ago(DAY), '1 d ago'],
  ['two days', ago(2 * DAY + 5 * HOUR), '2 d ago'],
  ['not a date', 'yesterday-ish', ''],
];

for (const [label, stamp, expected] of cases) {
  const got = relativeTime(stamp, NOW);
  assert(got === expected, `FAIL: ${label}: expected "${expected}", got "${got}"`);
}

if (process.exitCode === 1) process.exit(1);
console.log('PASS: relativeTime');
