/**
 * Loads a known sequence of pages a few steps ahead of the code that processes them.
 * Pages are still handed out one by one, so results are processed in the same order as without it.
 */
export class ReadAhead<T> {
  private readonly loading = new Map<string, Promise<T>>();
  private next = 0;

  constructor(
    private readonly pages: Array<{ key: string; load: () => Promise<T> }>,
    private readonly width: number,
  ) {
    this.fill();
  }

  /** Returns the page, or undefined when it was not part of the sequence and has to be loaded by the caller. */
  take(key: string): Promise<T> | undefined {
    const page = this.loading.get(key);
    if (page) {
      this.loading.delete(key);
      this.fill();
    }
    return page;
  }

  private fill(): void {
    while (this.loading.size < this.width && this.next < this.pages.length) {
      const { key, load } = this.pages[this.next++];
      const page = load();
      page.catch(() => undefined); // whoever takes the page handles the failure
      this.loading.set(key, page);
    }
  }
}
