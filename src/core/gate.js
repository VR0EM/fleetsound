import { UserError } from './errors.js';

/**
 * Lets at most `limit` jobs run at once. Up to `waiting` more wait for their turn; anything
 * beyond that is turned away (HTTP 429), so nobody can pile up work without end.
 */
export class Gate {
  #running = 0;
  #queue = [];

  constructor(limit, waiting, busy) {
    this.limit = limit;
    this.waiting = waiting;
    this.busy = busy; // what someone who is turned away gets to read
  }

  async run(job) {
    if (this.#running < this.limit) this.#running += 1;
    else if (this.#queue.length < this.waiting) await new Promise((resolve) => this.#queue.push(resolve)); // whoever is done hands over their place
    else throw Object.assign(new UserError(this.busy), { statusCode: 429 });
    try {
      return await job();
    } finally {
      const next = this.#queue.shift();
      if (next) next();
      else this.#running -= 1;
    }
  }
}
