import fs from 'node:fs';

/**
 * The engine state saved by keepState, or null on a first start (or an unreadable file).
 * An unreadable one is set aside: the next save would replace it, and everyone's
 * favourites and intros with it.
 */
export function loadState(path) {
  try {
    return JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    const aside = `${path}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      fs.renameSync(path, aside);
      console.warn(`Could not read ${path} (${err.message}); starting afresh, the old file is ${aside}.`);
    } catch {
      console.warn(`Ignoring ${path}: ${err.message}`);
    }
    return null;
  }
}

/**
 * Saves what source.persistent() returns (the queue, settings and diary) a few seconds
 * after it changes, so a restart or an update picks up where it left off. flush() saves now and stops.
 */
export function keepState(source, eventBus, path, { delayMs = 5000 } = {}) {
  let saved = JSON.stringify(source.persistent());
  let timer = null;
  let warned = false;

  function save() {
    clearTimeout(timer);
    timer = null;
    const next = JSON.stringify(source.persistent());
    if (next === saved) return;
    try {
      // Write then rename, so a crash mid-write never leaves half a file.
      fs.writeFileSync(`${path}.tmp`, next);
      fs.renameSync(`${path}.tmp`, path);
      saved = next;
    } catch (err) {
      if (!warned) eventBus.log('engine', `Could not save the queue to ${path}: ${err.message}`, 'warn');
      warned = true;
    }
  }

  const unsubscribe = eventBus.subscribe((event) => {
    if (['state', 'profiles', 'sound', 'sounds'].includes(event) && !timer) timer = setTimeout(save, delayMs);
  });

  return {
    flush() {
      unsubscribe();
      save();
    },
  };
}
