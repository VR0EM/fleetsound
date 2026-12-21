import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Gate } from '../src/core/gate.js';
import { YtDlpLive, LOOKUPS_AT_ONCE, LOOKUPS_WAITING } from '../src/adapters/ytDlpLive.js';

test('a gate runs a few jobs at once, lets a few wait, and turns the rest away with 429', async () => {
  const gate = new Gate(2, 3, 'busy');
  let running = 0;
  let most = 0;
  const job = async () => { running += 1; most = Math.max(most, running); await wait(20); running -= 1; return 'done'; };
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => gate.run(job)));
  assert.equal(most, 2);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5); // 2 running + 3 waiting
  const refused = results.filter((r) => r.status === 'rejected');
  assert.equal(refused.length, 3);
  assert.equal(refused[0].reason.statusCode, 429);
  assert.equal(refused[0].reason.message, 'busy');
  assert.equal(await gate.run(job), 'done', 'and it works again once the line is gone');
});

test('a failing job still frees its place', async () => {
  const gate = new Gate(1, 1);
  await assert.rejects(gate.run(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await gate.run(async () => 'next'), 'next');
});

test('song lookups never run more yt-dlp processes than the limit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'log');
  const binary = path.join(dir, 'yt-dlp');
  fs.writeFileSync(binary, `#!/bin/sh
[ "$1" = "--version" ] && { echo 1; exit 0; }
echo + >> "${log}"
sleep 0.15
echo - >> "${log}"
echo '{"title":"t","duration":100,"webpage_url":"https://www.youtube.com/watch?v=aaaaaaaaaaa"}'
`, { mode: 0o755 });
  const ytDlp = new YtDlpLive({ log() {} }, path.join(dir, 'none'), binary);
  const total = LOOKUPS_AT_ONCE + LOOKUPS_WAITING + 6;
  const results = await Promise.allSettled(Array.from({ length: total }, (_, i) => ytDlp.resolveQuery(`song ${i}`, 'member')));

  let running = 0;
  let most = 0;
  for (const mark of fs.readFileSync(log, 'utf8').trim().split('\n')) {
    running += mark === '+' ? 1 : -1;
    most = Math.max(most, running);
  }
  assert.equal(most, LOOKUPS_AT_ONCE);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, LOOKUPS_AT_ONCE + LOOKUPS_WAITING);
  const refused = results.filter((r) => r.status === 'rejected');
  assert.equal(refused.length, 6);
  assert.ok(refused.every((r) => r.reason.statusCode === 429));
});
