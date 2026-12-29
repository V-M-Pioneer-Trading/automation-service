/**
 * When each ship's scout or contract task was assigned, so a finished one can be timed (meta#132).
 *
 * In memory on purpose: the time must be dock time, not waiting. A restart empties it, so downtime is never measured,
 * and the scheduler clears or drops an entry at every interruption.
 */
export class DwellTracker {
  private readonly startedAt = new Map<string, Date>();

  open(shipSymbol: string, at: Date): void {
    this.startedAt.set(shipSymbol, at);
  }

  /** The start of the ship's timed task, forgotten with the answer; undefined when it is not timed. */
  close(shipSymbol: string): Date | undefined {
    const at = this.startedAt.get(shipSymbol);
    this.startedAt.delete(shipSymbol);
    return at;
  }

  drop(shipSymbol: string): void {
    this.startedAt.delete(shipSymbol);
  }

  /** Forgets every ship not in `fleet`: time a ship is missing from the fleet read is not dock time. */
  keepOnly(fleet: ReadonlySet<string>): void {
    for (const shipSymbol of this.startedAt.keys()) {
      if (!fleet.has(shipSymbol)) this.startedAt.delete(shipSymbol);
    }
  }

  clear(): void {
    this.startedAt.clear();
  }
}
