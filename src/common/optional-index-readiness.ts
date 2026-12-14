/**
 * Optional modules must not block HTTP startup while MongoDB builds indexes.
 * Safety-critical operations still wait for successful index creation and fail
 * closed during an outage. There is at most one build attempt per process.
 */
export class OptionalIndexReadiness {
  private pending?: Promise<boolean>;
  private retryAt = 0;
  private initialized = false;

  constructor(
    private readonly initialize: () => Promise<unknown>,
    private readonly onFailure: (error: unknown) => void,
    private readonly retryMs = 30_000,
    private readonly now = Date.now,
  ) {}

  get ready() { return this.initialized; }

  start(): void {
    if (this.initialized || this.pending || this.now() < this.retryAt) return;
    this.pending = Promise.resolve()
      .then(() => this.initialize())
      .then(() => {
        this.initialized = true;
        return true;
      }, error => {
        this.retryAt = this.now() + this.retryMs;
        try { this.onFailure(error); } catch { /* Logging must not reject the task. */ }
        return false;
      })
      .finally(() => { this.pending = undefined; });
  }

  async wait(timeoutMs = 4000): Promise<boolean> {
    this.start();
    if (this.initialized) return true;
    const pending = this.pending;
    if (!pending) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([pending, new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      })]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
