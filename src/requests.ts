// A reader's /api requests under way, by the page's id for each, so the page can stop them.

export class Requests {
  private readonly under = new Map<number, AbortController>();

  start(id: number): AbortController {
    const ctl = new AbortController();
    this.under.set(id, ctl);
    return ctl;
  }

  /** `ctl`'s request is over. (A rebuilt page numbers its requests from the start again, so the id may be another's by now.) */
  end(id: number, ctl: AbortController) {
    if (this.under.get(id) === ctl) this.under.delete(id);
  }

  abort(id: number) {
    this.under.get(id)?.abort();
    this.under.delete(id);
  }

  abortAll() {
    for (const c of this.under.values()) c.abort();
    this.under.clear();
  }
}
