// One record per navigation call (PLAN 決定事項5). It keeps the movement's progress events;
// each deadline counts only its own kinds of event and keeps its own pause credit, so an
// event recorded for one deadline never renews another.
export class NavigationProgress {
    constructor(now = () => Date.now()) {
        this.now = now;
        this.startedAt = now();
        this.latest = new Map();
        this.best = new Map();
        this.visited = new Map();
    }

    note(kind, at = this.now()) {
        this.latest.set(kind, at);
        return at;
    }

    // Lower is better. The first value sets the reference and is itself progress only with
    // `first`; afterwards only an improvement of at least `step` is.
    closer(kind, value, step, { first = false } = {}) {
        if (!Number.isFinite(value)) return false;
        const best = this.best.get(kind);
        if (best !== undefined && value > best - step) return false;
        this.best.set(kind, value);
        if (best === undefined && !first) return false;
        this.note(kind);
        return true;
    }

    bestOf(kind) {
        return this.best.get(kind) ?? null;
    }

    forget(kind) {
        this.best.delete(kind);
    }

    // True the first time `key` is seen under `kind`.
    firstVisit(kind, key) {
        let keys = this.visited.get(kind);
        if (!keys) this.visited.set(kind, keys = new Set());
        if (keys.has(key)) return false;
        keys.add(key);
        return true;
    }

    visits(kind) {
        return this.visited.get(kind)?.size ?? 0;
    }

    lastOf(kinds) {
        let at = this.startedAt;
        for (const kind of kinds) at = Math.max(at, this.latest.get(kind) ?? -Infinity);
        return at;
    }

    deadline(name, ms, kinds = []) {
        return new NavigationDeadline(this, name, ms, kinds);
    }
}

export class NavigationDeadline {
    constructor(progress, name, ms, kinds) {
        this.progress = progress;
        this.name = name;
        this.ms = ms;
        this.kinds = kinds;
        this.anchor = progress.lastOf(kinds);
        this.paused = 0;
    }

    // Time since the last counted progress (or the start), less the time paused since then.
    elapsed(at = this.progress.now()) {
        const anchor = this.progress.lastOf(this.kinds);
        if (anchor !== this.anchor) {
            this.anchor = anchor;
            this.paused = 0;
        }
        return Math.max(0, at - anchor - this.paused);
    }

    pause(ms, at = this.progress.now()) {
        this.elapsed(at);
        this.paused = Math.min(this.paused + ms, at - this.anchor);
    }

    expired(at = this.progress.now()) {
        return this.elapsed(at) >= this.ms;
    }
}
