import { UserError } from './errors.js';

/**
 * Lets at most `limit` jobs run at once. Up to `waiting` more wait for their turn; anything
 * beyond that is turned away (HTTP 429), so one person cannot pile up unbounded work.
 */
export class Gate {
  #running = 0;
  #queue = [];

  constructor(limit, waiting, busyMessage = 'FleetSound is busy: try again in a moment.') {
    this.limit = limit;
    this.waiting = waiting;
    this.busyMessage = busyMessage;
  }

  async run(job) {
    if (this.#running >= this.limit) {
      if (this.#queue.length >= this.waiting) {
        throw Object.assign(new UserError(this.busyMessage), { statusCode: 429 });
      }
      await new Promise((resolve) => this.#queue.push(resolve)); // the finishing job hands over its place
    } else {
      this.#running += 1;
    }
    try {
      return await job();
    } finally {
      const next = this.#queue.shift();
      if (next) next();
      else this.#running -= 1;
    }
  }
}
