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

/** Writes `text` in one go: a crash halfway never leaves half a file. */
function replaceFile(path, text) {
  fs.writeFileSync(`${path}.tmp`, text);
  fs.renameSync(`${path}.tmp`, path);
}

/**
 * The history: a line of JSON for every song and sound, added at the end. A year of them is
 * some 10 MB, too much to write anew after every song like the rest of what is saved.
 */
export function openHistory(path, eventBus) {
  let warned = false;
  const attempt = (write) => {
    try {
      write();
    } catch (err) {
      if (!warned) eventBus.log('engine', `Could not save the history to ${path}: ${err.message}`, 'warn');
      warned = true;
    }
  };
  return {
    load() {
      let text;
      try {
        text = fs.readFileSync(path, 'utf8');
      } catch (err) {
        if (err.code !== 'ENOENT') eventBus.log('engine', `Could not read the history ${path}: ${err.message}`, 'warn');
        return [];
      }
      return text.split('\n').flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return []; // empty, or cut off when the disk was full
        }
      });
    },
    // The line break goes first: after a line that was cut off, the next one is still whole.
    add: (entry) => attempt(() => fs.appendFileSync(path, `\n${JSON.stringify(entry)}`)),
    replace: (entries) => attempt(() => replaceFile(path, entries.map((entry) => JSON.stringify(entry)).join('\n'))),
  };
}

/**
 * Saves what source.persistent() returns (the queue, settings and profiles) a few seconds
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
      replaceFile(path, next);
      saved = next;
    } catch (err) {
      if (!warned) eventBus.log('engine', `Could not save the queue to ${path}: ${err.message}`, 'warn');
      warned = true;
    }
  }

  const unsubscribe = eventBus.subscribe((event) => {
    if (['state', 'profiles', 'sound', 'sounds', 'features', 'notes', 'playlists'].includes(event) && !timer) timer = setTimeout(save, delayMs);
  });

  return {
    flush() {
      unsubscribe();
      save();
    },
  };
}
