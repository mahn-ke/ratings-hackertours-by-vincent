// The start times of the tours, read from the public pretix widget of a rating's shop scope (host[:port][/prefix]/organizer/event),
// like the consoles' tour list does. A single event names a tour's day in its category description ("Tours on Day 1 (27.12.2026)")
// and its time in the product name ("Day 1: 12:25 – …"); an event series lists its dates with their date_range
// ("Sun, Dec. 27, 2026 16:30 – 19:00"), and each date's widget its products. In a series every date of a tour is the same product,
// so a rating's tour is the latest start of its product at or before the rating's time (the consoles rate only started tours).
// Times are Europe/Berlin; only https hosts by name are read, never addresses or local names.

const zone = 'Europe/Berlin';
const cacheMs = 15 * 60 * 1000;
const failureMs = 2 * 60 * 1000;
const maxPages = 20;
const parallel = 6;
const months = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
// The console's clock may run a little ahead of the tour's start.
const skewSeconds = 30 * 60;

const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
const offsetAt = ms => {
    const p = Object.fromEntries(parts.formatToParts(new Date(ms)).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
};
// The Unix time of a Berlin wall-clock time.
export const berlinTime = (year, month, day, hour, minute) => {
    const wall = Date.UTC(year, month - 1, day, hour, minute);
    let ms = wall - offsetAt(wall);
    ms = wall - offsetAt(ms);
    return Math.floor(ms / 1000);
};

const plain = html => String(html ?? '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
// "Sun, Dec. 27, 2026 16:30 – 19:00", "Dec. 27, 2026 16:30", "Sunday, March 1, 2026 9:05": its start.
export const parseDateRange = range => {
    const match = /([A-Za-z]{3})[A-Za-z]*\.? (\d{1,2}), (\d{4}),? (\d{1,2}):(\d{2})/.exec(plain(range));
    const month = match && months[match[1].toLowerCase()];
    return month ? berlinTime(Number(match[3]), month, Number(match[2]), Number(match[4]), Number(match[5])) : null;
};

const add = (starts, item, start) => {
    if (!Number.isSafeInteger(item) || start == null) return;
    if (!starts.has(item)) starts.set(item, []);
    if (!starts.get(item).includes(start)) starts.get(item).push(start);
};

// A single event's products: the day from the category description, the time from the product name.
export const singleEventStarts = (widget, starts = new Map()) => {
    for (const group of widget.items_by_category ?? []) {
        const category = plain(group.name);
        const day = /\((\d{1,2})\.(\d{1,2})\.(\d{4})\)/.exec(plain(group.description));
        if (!category || !day) continue;
        for (const item of group.items ?? []) {
            let name = plain(item.name);
            if (name.startsWith(category)) name = name.slice(category.length).replace(/^\s*:\s*/, '');
            const time = /^(\d{1,2}):(\d{2})\b/.exec(name);
            if (time) add(starts, item.id, berlinTime(Number(day[3]), Number(day[2]), Number(day[1]), Number(time[1]), Number(time[2])));
        }
    }
    return starts;
};

export const scopeBase = scope => {
    const host = scope.split('/')[0];
    // Only names with a dot and no port: no addresses, no localhost, no other ports (the server must not probe its network).
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || /^[0-9.]+$/.test(host) || host.endsWith('.local') || host.endsWith('.internal')) return null;
    return `https://${scope}`;
};

export function createTourTimes({ fetch: get = globalThis.fetch, now = () => Date.now() } = {}) {
    const cache = new Map();
    const json = async url => {
        const response = await get(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
        if (!response.ok) throw new Error(`${response.status} from ${new URL(url).host}`);
        return response.json();
    };
    const load = async base => {
        const first = await json(`${base}/widget/product_list?style=list&lang=en`);
        if (!Array.isArray(first.events)) return singleEventStarts(first);
        const dates = [...first.events];
        for (let page = 2, more = first.has_more_events; more && page <= maxPages; page++) {
            const next = await json(`${base}/widget/product_list?style=list&lang=en&page=${page}`);
            dates.push(...(next.events ?? []));
            more = next.has_more_events;
        }
        const starts = new Map();
        const queue = dates.filter(date => Number.isSafeInteger(date.subevent));
        await Promise.all(Array.from({ length: parallel }, async () => {
            for (let date = queue.shift(); date; date = queue.shift()) {
                const start = parseDateRange(date.date_range);
                if (start == null) continue;
                const widget = await json(`${base}/${date.subevent}/widget/product_list?lang=en`);
                for (const group of widget.items_by_category ?? []) for (const item of group.items ?? []) add(starts, item.id, start);
            }
        }));
        return starts;
    };
    // The products' start times of a scope (a Map of item_id to Unix times), or an empty Map when the shop can't be read.
    const startsOf = scope => {
        const base = scopeBase(scope);
        if (!base) return Promise.resolve(new Map());
        const known = cache.get(scope);
        if (known && known.until > now()) return known.promise;
        const entry = { until: now() + cacheMs };
        entry.promise = load(base).catch(error => {
            console.warn(`Tour times of ${scope} unavailable: ${error.message}`);
            entry.until = now() + failureMs;
            return new Map();
        });
        cache.set(scope, entry);
        return entry.promise;
    };
    // The start of the tour a rating rates, or null.
    const startOf = (starts, row) => {
        const list = starts.get(row.item_id);
        if (!list?.length) return null;
        const before = list.filter(start => start <= row.time + skewSeconds);
        return before.length ? Math.max(...before) : Math.min(...list);
    };
    return { startsOf, startOf };
}
