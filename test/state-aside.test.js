import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadState } from '../src/store.js';

it('an unreadable state file is kept, not written over', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetsound-'));
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{"profiles":{"1":{"favorites":[{"title":"x"}');
  assert.equal(loadState(file), null);
  const [aside] = fs.readdirSync(dir);
  assert.match(aside, /^state\.json\.unreadable-/);
  assert.match(fs.readFileSync(path.join(dir, aside), 'utf8'), /favorites/);
  assert.equal(loadState(file), null, 'and the next start is an ordinary first one');
  fs.rmSync(dir, { recursive: true });
});
