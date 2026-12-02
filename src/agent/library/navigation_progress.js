// A route owns one record. Each consumer keeps its own clock and its own
// definition of progress; recording an event never resets another clock.
export class NavigationProgress {
    constructor(onEvent = () => {}) {
        this.onEvent = onEvent;
        this.events = new Map();
        this.clocks = new Map();
    }

    record(type, detail = {}, at = Date.now()) {
        const event = { type, at, ...detail };
        this.events.set(type, event);
        this.onEvent(event);
        return event;
    }

    latest(type) { return this.events.get(type) ?? null; }
    mark(name, type, detail = {}, at = Date.now()) {
        this.setClock(name, at);
        return this.record(type, detail, at);
    }
    setClock(name, value) { this.clocks.set(name, value); return value; }
    clock(name) { return this.clocks.get(name); }
}
