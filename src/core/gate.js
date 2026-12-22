import { UserError } from './errors.js';

/**
 * Lets at most `limit` jobs run at once. Up to `waiting` more wait for their turn; anything
 * beyond that is turned away (HTTP 429), so nobody can pile up work without end. One person
 * has at most `each` of them, and whoever has nothing running goes before who does.
 */
export class Gate {
  #running = []; // whose jobs run
  #queue = []; // { who, start }

  constructor(limit, waiting, busy, each = Infinity) {
    this.limit = limit;
    this.waiting = waiting;
    this.busy = busy; // what someone who is turned away gets to read
    this.each = each;
  }

  async run(job, who = '') {
    if (this.#running.length < this.limit) this.#running.push(who);
    else {
      const mine = [...this.#running, ...this.#queue.map((q) => q.who)].filter((w) => w === who).length;
      if (this.#queue.length >= this.waiting || mine >= this.each) throw Object.assign(new UserError(this.busy), { statusCode: 429 });
      await new Promise((start) => this.#queue.push({ who, start }));
    }
    try {
      return await job();
    } finally {
      this.#running.splice(this.#running.indexOf(who), 1);
      const index = this.#queue.findIndex((q) => !this.#running.includes(q.who));
      const [next] = this.#queue.splice(Math.max(index, 0), 1);
      if (next) {
        this.#running.push(next.who); // at once, so nobody slips in between
        next.start();
      }
    }
  }
}
