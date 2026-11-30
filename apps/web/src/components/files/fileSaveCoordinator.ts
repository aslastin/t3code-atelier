import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";

export interface FileSaveCoordinatorOptions<A, E> {
  readonly debounceMs: number;
  readonly canPersist?: () => boolean;
  readonly persist: (contents: string) => Promise<AtomCommandResult<A, E>>;
  readonly onPendingChange: (pending: boolean) => void;
  /** Return false when another editor has newer unsaved contents. */
  readonly onConfirmed: (contents: string) => boolean | void;
  /** Called for every write that does not succeed; the draft stays pending. */
  readonly onFailed?: (result: AtomCommandResult<A, E>) => void;
  /** Called when a write pass ends with nothing further scheduled. */
  readonly onSettled?: () => void;
}

export class FileSaveCoordinator<A = unknown, E = unknown> {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latestContents = "";
  private latestRevision = 0;
  private confirmedRevision = 0;
  private lastChangeAt = 0;
  private saving = false;
  private disposed = false;
  private flushing = false;
  /** Set when the editor flushes or closes during a write, so a failed write of the newest draft is retried once. */
  private retryFailedWrite = false;
  private idleWaiters: Array<() => void> = [];
  private discarded = false;

  constructor(private readonly options: FileSaveCoordinatorOptions<A, E>) {}

  change(contents: string): void {
    if (this.disposed) return;
    this.latestContents = contents;
    this.latestRevision += 1;
    this.lastChangeAt = Date.now();
    this.options.onPendingChange(true);
    this.schedule(this.options.debounceMs);
  }

  /** The newest contents not yet written, which is the last write this coordinator will make. */
  get unconfirmedContents(): string | null {
    return this.latestRevision === this.confirmedRevision ? null : this.latestContents;
  }

  /** Writes the newest draft now instead of after the debounce, then any draft queued behind it. */
  flush(): void {
    this.clearTimer();
    this.flushing = true;
    this.retryFailedWrite = this.saving;
    void this.persistLatest();
  }

  get isSaving(): boolean {
    return this.saving;
  }

  /** Resolves once no write is on its way, so the file's path can change under it. */
  idle(): Promise<void> {
    if (!this.saving) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /** Atelier fork: forgets the draft without writing it, as when its file was moved or deleted. */
  discard(): void {
    this.discarded = true;
    this.disposed = true;
    this.clearTimer();
    const pending = this.unconfirmedContents !== null;
    this.confirmedRevision = this.latestRevision;
    if (pending) this.options.onPendingChange(false);
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.retryFailedWrite = this.saving;
    if (this.latestRevision > 0) void this.persistLatest();
  }

  private schedule(delay: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.persistLatest();
    }, delay);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private async persistLatest(): Promise<void> {
    if (this.saving) return;
    if (
      this.discarded ||
      this.latestRevision === this.confirmedRevision ||
      this.options.canPersist?.() === false
    ) {
      this.settle();
      return;
    }

    this.saving = true;
    const contents = this.latestContents;
    const revision = this.latestRevision;
    const result = await this.options.persist(contents);
    const succeeded = result._tag === "Success";
    let confirmed = false;
    // Atelier fork: a discarded draft's write is neither confirmed nor reported.
    if (this.discarded) {
      confirmed = false;
    } else if (succeeded) {
      this.confirmedRevision = revision;
      confirmed = this.options.onConfirmed(contents) !== false;
    } else {
      this.options.onFailed?.(result);
    }

    this.saving = false;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
    if (this.discarded) {
      this.settle();
      return;
    }
    const wroteLatest = revision === this.latestRevision;
    const retry = this.retryFailedWrite && !succeeded && wroteLatest;
    // Keep the retry for the newest draft when an older write finished first.
    if (wroteLatest) this.retryFailedWrite = false;
    if (wroteLatest && !retry) {
      if (confirmed) this.options.onPendingChange(false);
      this.settle();
      return;
    }

    const remainingDebounce = Math.max(
      0,
      this.options.debounceMs - (Date.now() - this.lastChangeAt),
    );
    if (this.disposed || this.flushing) {
      void this.persistLatest();
    } else {
      this.schedule(remainingDebounce);
    }
  }

  private settle(): void {
    this.flushing = false;
    this.retryFailedWrite = false;
    this.options.onSettled?.();
  }
}
