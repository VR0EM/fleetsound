import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { Broadcast, encoderArgs } from '../src/adapters/broadcast.js';

function fakeEncoder() {
  const encoder = new EventEmitter();
  encoder.stdin = new PassThrough();
  encoder.stdout = new PassThrough();
  encoder.stderr = new PassThrough();
  encoder.killed = false;
  encoder.kill = () => { encoder.killed = true; };
  return encoder;
}

function fakeResponse() {
  const res = new EventEmitter();
  res.chunks = [];
  res.writableLength = 0;
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
  res.write = (chunk) => res.chunks.push(chunk);
  res.end = () => { res.ended = true; };
  res.destroy = () => { res.destroyed = true; };
  return res;
}

test('encodes to MP3 from the PCM Discord gets', () => {
  const args = encoderArgs();
  assert.deepEqual(args.slice(args.indexOf('-f'), args.indexOf('-f') + 2), ['-f', 's16le']);
  assert.ok(args.includes('libmp3lame'));
  assert.ok(args.includes('320k'));
});

test('runs the encoder only while someone listens, and shares it', () => {
  const encoders = [];
  const events = [];
  const broadcast = new Broadcast({
    eventBus: { emit: (e, n) => events.push([e, n]), log() {} },
    spawnEncoder: () => { const e = fakeEncoder(); encoders.push(e); return e; },
  });

  broadcast.write(Buffer.alloc(8)); // nobody listens: nothing happens
  assert.equal(encoders.length, 0);

  const [a, b] = [new EventEmitter(), new EventEmitter()];
  const [resA, resB] = [fakeResponse(), fakeResponse()];
  broadcast.attach(a, resA);
  broadcast.attach(b, resB);
  assert.equal(encoders.length, 1, 'one encoder for every listener');
  assert.equal(resA.headers['Content-Type'], 'audio/mpeg');

  assert.equal(encoders[0].stdin.read().length, 48000 * 4 * 1.5, 'a head start of silence');
  const pcm = [];
  encoders[0].stdin.on('data', (c) => pcm.push(c));
  broadcast.write(Buffer.from([1, 2, 3, 4]));
  assert.deepEqual(Buffer.concat(pcm), Buffer.from([1, 2, 3, 4]));

  encoders[0].stdout.write(Buffer.from('mp3'));
  assert.equal(String(resA.chunks[0]), 'mp3');
  assert.equal(String(resB.chunks[0]), 'mp3');

  // Whoever tunes in later first gets what was just played.
  const late = fakeResponse();
  const lateReq = new EventEmitter();
  broadcast.attach(lateReq, late);
  assert.equal(String(late.chunks[0]), 'mp3');

  a.emit('close');
  assert.equal(encoders[0].killed, false);
  b.emit('close');
  assert.equal(encoders[0].killed, false);
  lateReq.emit('close');
  assert.equal(encoders[0].killed, true, 'the last listener stops it');
  assert.deepEqual(events.map(([, n]) => n), [1, 2, 3, 2, 1, 0]);
});

test('fills silence while nothing plays, and drops a listener that falls behind', async () => {
  const encoder = fakeEncoder();
  const broadcast = new Broadcast({ spawnEncoder: () => encoder, idleMs: 200 });
  const slow = fakeResponse();
  broadcast.attach(new EventEmitter(), slow);
  encoder.stdin.read(); // the head start

  const pcm = [];
  encoder.stdin.on('data', (c) => pcm.push(c));
  // Bursts of audio with short gaps get no silence in between.
  for (let i = 0; i < 4; i += 1) {
    broadcast.write(Buffer.alloc(48000 * 4 * 0.15, 1)); // 150 ms of audio every 150 ms
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(pcm.every((c) => c[0] === 1), 'no silence while audio keeps up');

  // Nothing at all for a while: silence keeps the stream going.
  await new Promise((r) => setTimeout(r, 450));
  const silent = pcm.filter((c) => c[0] === 0);
  assert.ok(silent.length >= 1, 'silence keeps the stream alive');
  assert.ok(silent.every((c) => c.length % 4 === 0), 'in whole frames');

  slow.writableLength = 2 * 1024 * 1024;
  encoder.stdout.write(Buffer.from('mp3'));
  assert.equal(slow.destroyed, true);
  broadcast.close();
});

test('HEAD answers without opening a stream', () => {
  let spawned = 0;
  const broadcast = new Broadcast({ spawnEncoder: () => { spawned += 1; return fakeEncoder(); } });
  const res = fakeResponse();
  const req = new EventEmitter();
  req.method = 'HEAD';
  broadcast.attach(req, res);
  assert.equal(res.ended, true);
  assert.equal(spawned, 0);
});

test('starts the encoder again when it dies while people listen', async () => {
  const encoders = [];
  const broadcast = new Broadcast({
    eventBus: { emit() {}, log() {} },
    spawnEncoder: () => { const e = fakeEncoder(); encoders.push(e); return e; },
  });
  const req = new EventEmitter();
  broadcast.attach(req, fakeResponse());
  encoders[0].emit('close', 1); // crashed
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(encoders.length, 2, 'a new encoder for the listener');

  req.emit('close'); // the listener leaves: stopped on purpose, no restart
  encoders[1].emit('close', null);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(encoders.length, 2);
  broadcast.close();
});
