/**
 * @file The limit on a public read of our own database (meta#533): the reads of one queue run one at a time, and only
 * `MAX_WAITING_READS` wait behind the one under way. The scheduler, the anomaly checks and the operator's writes call the
 * domain functions directly and take no turn here.
 */

/** The most reads that wait behind the one under way; one more is refused at once. */
export const MAX_WAITING_READS = 40;
/** `Retry-After` of that refusal, in seconds. */
export const BUSY_RETRY_AFTER_SECONDS = 1;

/** Whether the caller of a read has left. */
export type Gone = () => boolean;

/** The queue is full: `onError` (server.ts) answers 503 with `Retry-After`. */
export class ReadQueueFull extends Error {}

/** The caller left before their read's turn: nobody is there to answer. */
export class CallerGone extends Error {}

export class ReadQueue {
  private tail: Promise<unknown> = Promise.resolve();
  /** Reads under way and waiting, those that joined one included. */
  private reads = 0;
  /** The read that waits and may still be joined, and whether each of its callers has left. */
  private joinable: { result: Promise<unknown>; callers: Gone[] } | null = null;

  /** `what` names the reads in the refusal. */
  constructor(private readonly what: string) {}

  /** Runs `read` when its turn comes, unless the caller has left by then. */
  run<T>(gone: Gone, read: () => Promise<T>): Promise<T> {
    return this.counted(() => this.turn([gone], read));
  }

  /**
   * For a queue of one list: whoever asks while a read of it is still waiting gets that read's answer. Nobody joins the read
   * under way: its rows may be older than the caller's last write.
   */
  shared<T>(gone: Gone, read: () => Promise<T>): Promise<T> {
    return this.counted(() => {
      if (this.joinable !== null) {
        this.joinable.callers.push(gone);
        return this.joinable.result as Promise<T>;
      }
      const callers = [gone];
      const result = this.turn(callers, () => {
        this.joinable = null;
        return read();
      });
      this.joinable = { result, callers };
      return result;
    });
  }

  private turn<T>(callers: readonly Gone[], read: () => Promise<T>): Promise<T> {
    const start = (): Promise<T> => {
      if (callers.every((left) => left())) {
        this.joinable = null;
        return Promise.reject(new CallerGone());
      }
      return read();
    };
    const result = this.tail.then(start);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async counted<T>(wait: () => Promise<T>): Promise<T> {
    if (this.reads > MAX_WAITING_READS) throw new ReadQueueFull(`too many ${this.what} reads are waiting: try again`);
    this.reads++;
    try {
      return await wait();
    } finally {
      this.reads--;
    }
  }
}

/** The queues of the public reads, one app's own. A read that also asks another service waits apart from those that need only Postgres. */
export const readQueues = () => ({
  stored: new ReadQueue("stored"),
  ships: new ReadQueue("ship list"),
  ship: new ReadQueue("ship"),
  contracts: new ReadQueue("contract"),
  evaluation: new ReadQueue("evaluation"),
  handControl: new ReadQueue("hand-control"),
  construction: new ReadQueue("construction"),
  shipProposal: new ReadQueue("ship proposal"),
});
export type ReadQueues = ReturnType<typeof readQueues>;
