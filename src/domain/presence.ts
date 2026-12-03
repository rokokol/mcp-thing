import { Fault } from './actions.ts';

export interface ClockOptions {
  now?: () => number;
  presenceTtl?: number;
  watcherTtl?: number;
}

export class Presence {
  readonly #seen = new Map<string, number>();
  readonly #leases = new Map<string, { session: string; expires: number }>();
  readonly #now: () => number;
  readonly #presenceTtl: number;
  readonly #watcherTtl: number;

  constructor({ now = Date.now, presenceTtl = 60_000, watcherTtl = 90_000 }: ClockOptions) {
    this.#now = now;
    this.#presenceTtl = presenceTtl;
    this.#watcherTtl = watcherTtl;
  }

  touch(id: string) { this.#seen.set(id, this.#now()); }

  list(agents: readonly string[]) {
    const now = this.#now();
    return agents.map((id) => {
      const lastSeen = this.#seen.get(id) ?? null;
      return { id, online: lastSeen !== null && now - lastSeen < this.#presenceTtl, lastSeen, watching: this.#active(id, now)?.session ?? null };
    });
  }

  #active(agent: string, now: number) {
    const lease = this.#leases.get(agent);
    if (lease && lease.expires > now) return lease;
    this.#leases.delete(agent);
    return undefined;
  }

  claim(agent: string, session: string) {
    const now = this.#now();
    const lease = this.#active(agent, now);
    if (lease && lease.session !== session) throw new Fault(`watcher is already active in another session (${lease.session})`, 409);
    return this.#renew(agent, session, now);
  }

  heartbeat(agent: string, session: string) {
    const now = this.#now();
    if (this.#active(agent, now)?.session !== session) throw new Fault('this session does not hold the watcher lease', 409);
    return this.#renew(agent, session, now);
  }

  #renew(agent: string, session: string, now: number) {
    const expires = now + this.#watcherTtl;
    this.#leases.set(agent, { session, expires });
    return { agent, session, expires };
  }

  release(agent: string, session: string) {
    const released = this.#active(agent, this.#now())?.session === session;
    if (released) this.#leases.delete(agent);
    return { agent, released };
  }

  status(agent: string) {
    const lease = this.#active(agent, this.#now());
    return { agent, session: lease?.session ?? null, expires: lease?.expires ?? null };
  }
}
