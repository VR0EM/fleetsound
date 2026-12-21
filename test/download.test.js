import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';

import { Download } from '../src/adapters/download.js';

const fakeSource = () => {
  const stdout = new PassThrough();
  return { stdout, killed: false, kill() { this.killed = true; stdout.end(); } };
};
const readAll = async (stream) => {
  let out = '';
  for await (const chunk of stream) out += chunk;
  return out;
};

describe('Download (in-memory audio for seeking)', () => {
  it('gives every reader the whole download, waiting for data that is still coming', async () => {
    const source = fakeSource();
    const download = new Download(source);
    source.stdout.write('ab');
    const first = readAll(download.reader());
    await new Promise((resolve) => setTimeout(resolve, 20));
    source.stdout.write('cd'); // arrives while the reader is waiting
    source.stdout.end();
    assert.equal(await first, 'abcd');
    assert.equal(await readAll(download.reader()), 'abcd', 'a seek re-reads from the first byte');
    assert.equal(download.bytes, 4);
    assert.equal(download.failed, false);
  });

  it('reports a download that ended without any audio as failed', async () => {
    const source = fakeSource();
    const download = new Download(source);
    source.stdout.end();
    assert.equal(await readAll(download.reader()), '');
    assert.equal(download.failed, true);
  });

  it('lets a destroyed reader go without breaking the others', async () => {
    const source = fakeSource();
    const download = new Download(source);
    const dropped = download.reader();
    dropped.resume();
    dropped.destroy();
    source.stdout.end('xyz');
    assert.equal(await readAll(download.reader()), 'xyz');
    download.kill();
    assert.equal(source.killed, true);
  });

  it('ends a waiting reader when killed, even if the source never closes, and lets the audio go', async () => {
    const stdout = new PassThrough();
    const download = new Download({ stdout, kill() {} }); // a source that ignores the kill
    stdout.write('abc');
    const reader = download.reader();
    const reading = readAll(reader);
    await new Promise((resolve) => setImmediate(resolve));
    download.kill();
    assert.equal(await reading, 'abc');
    assert.equal(await readAll(download.reader()), '', 'nothing is kept after a kill');
  });
});
