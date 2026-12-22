/**
 * Who counts as a FleetSound admin: members with ADMIN_ROLE (a role's name or id) and the
 * server's owner; everyone when no role is set.
 */

const KEEP_MS = 60_000; // asked of Discord at most once a minute per person, so a new role counts soon
const RETRY_MS = 10_000; // after a hiccup
/** Discord's own "no such member" and "no such user", not just an answer that did not come. */
export const isGone = (err) => err.code === 10007 || err.code === 10013;

export class Admins {
  #known = new Map(); // user id → { admin, member, until }
  #asking = new Map(); // user id → the answer that is on its way

  constructor({ role, fetchMember, now = Date.now }) {
    this.role = role;
    this.fetchMember = fetchMember; // (userId) → a fresh member
    this.now = now;
  }

  /** For a member whose roles are known already, as with every Discord command. */
  has(member) {
    if (!this.role) return true;
    if (!member) return false;
    const wanted = this.role.toLowerCase();
    return member.id === member.guild.ownerId || member.roles.cache.some((r) => r.id === this.role || r.name.toLowerCase() === wanted);
  }

  /** For someone known by id only, as in the Web UI. Asks even when everyone is an admin: it keeps their roles fresh. */
  async check(userId) {
    return (await this.#look(userId)).admin;
  }

  /** Whether they are still in the server: a sign-in outlives being removed from it. */
  async isMember(userId) {
    return (await this.#look(userId)).member;
  }

  #look(userId) {
    const known = this.#known.get(userId);
    if (known && this.now() < known.until) return known;
    // A page asks for several things at once: one question to Discord answers them all.
    if (!this.#asking.has(userId)) this.#asking.set(userId, this.#ask(userId, known).finally(() => this.#asking.delete(userId)));
    return this.#asking.get(userId);
  }

  async #ask(userId, known) {
    let admin;
    let member = true;
    let keep = KEEP_MS;
    try {
      admin = this.has(await this.fetchMember(userId));
    } catch (err) {
      // Really gone, or could Discord just not say? Then the last answer stands a little longer.
      const gone = isGone(err);
      admin = !this.role || (gone ? false : known?.admin ?? false);
      member = !gone && (known?.member ?? true);
      if (!gone) keep = RETRY_MS;
    }
    const answer = { admin, member, until: this.now() + keep };
    this.#known.set(userId, answer);
    return answer;
  }
}
