import { Readable } from 'node:stream';

/**
 * A track's audio as yt-dlp delivers it, kept in memory (a 4-minute song is about 4 MB).
 * Every reader() starts again from the first byte, so seeking, or replaying the same
 * track, only restarts ffmpeg on what is already here: no new download, no new chance of
 * YouTube refusing it. A reader that catches up with the download waits for more.
 */
// Hard ceiling per download, a last line of defence for the 512 MB container (tracks are
// already limited to 2 hours, about 140 MB).
export const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export class Download {
  #chunks = [];
  #waiting = new Set();
  bytes = 0;
  ended = false;

  constructor(source) {
    this.source = source; // { stdout, kill } from YtDlpLive.stream()
    source.stdout.on('data', (chunk) => {
      if (this.ended) return;
      this.#chunks.push(chunk);
      this.bytes += chunk.length;
      if (this.bytes > MAX_DOWNLOAD_BYTES) {
        this.ended = true; // play what we have, keep no more
        source.kill('SIGKILL');
      }
      this.#wake();
    });
    const finish = () => {
      this.ended = true;
      this.#wake();
    };
    source.stdout.on('end', finish);
    source.stdout.on('close', finish);
    source.stdout.on('error', finish);
  }

  /** Finished without a single byte: yt-dlp gave up (after its retries). */
  get failed() {
    return this.ended && this.bytes === 0;
  }

  #wake() {
    const waiting = [...this.#waiting];
    this.#waiting.clear();
    for (const resume of waiting) resume();
  }

  reader() {
    let index = 0;
    const chunks = this.#chunks;
    const download = this;
    const waiting = this.#waiting;
    return new Readable({
      read() {
        const next = () => {
          if (this.destroyed) return;
          if (index < chunks.length) this.push(chunks[index++]);
          else if (download.ended) this.push(null);
          else waiting.add(next);
        };
        next();
      },
    });
  }

  kill() {
    this.source.kill('SIGKILL');
    // Let the audio go now (readers hold the same array), and let any waiting reader end.
    this.#chunks.length = 0;
    this.ended = true;
    this.#wake();
  }
}
