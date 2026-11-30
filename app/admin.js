import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { EncryptJWT, jwtDecrypt, jwtVerify } from 'jose';

// The admin viewer at /admin: a Keycloak login (authorization code with PKCE, state and nonce, confidential client) admits accounts
// whose access token has the realm-management client role manage-users, like reports-by-vincent. Everyone else sees a login button
// or "not authorised", never a rating or a drawing. The session is an encrypted cookie (SESSION_SECRET); deleting is a POST with
// the session's CSRF token.

const platformNames = { xbox: 'Xbox 360', gba: 'Game Boy Advance', '3ds': 'Nintendo 3DS', switch: 'Nintendo Switch' };
const durations = ['way_too_short', 'too_short', 'perfect', 'too_long', 'way_too_long'];
const durationLabels = { way_too_short: 'way too short', too_short: 'too short', perfect: 'perfect', too_long: 'too long', way_too_long: 'way too long' };
const faces = [null, '😠', '🙁', '😐', '🙂', '😄'];
const idPattern = /^[A-Za-z0-9._-]{1,64}$/;
const adminRole = { client: 'realm-management', role: 'manage-users' };
export const pageSize = 100;
const sessionSeconds = 12 * 3600;
const loginSeconds = 600;
const all = '*';

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c]);
const zone = { timeZone: 'Europe/Berlin' };
const berlin = new Intl.DateTimeFormat('de-DE', { ...zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const dayKey = new Intl.DateTimeFormat('en-CA', { ...zone, year: 'numeric', month: '2-digit', day: '2-digit' });
const dayLabel = new Intl.DateTimeFormat('de-DE', { ...zone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit' });
const when = seconds => seconds == null ? '–' : berlin.format(new Date(seconds * 1000));
const random = () => randomBytes(32).toString('base64url');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
// The shop server of a scope host[:port][/prefix]/organizer/event; "" is the legacy scope of ratings without one.
export const serverOf = scope => scope === '' ? '' : scope.split('/').slice(0, -2).join('/');
const serverName = server => server === '' ? 'legacy (no scope)' : server;
const average = (sum, count) => count ? (sum / count).toFixed(1) : '–';
const face = value => value == null ? '<span class="muted">skipped</span>' : `<span class="face">${faces[value]}</span> ${value}`;

// The pages use halfmoon's stylesheet (Bootstrap 5 class names) from jsDelivr, pinned by version and Subresource Integrity;
// the CSP allows exactly this file. A nonce'd script follows the system's light or dark mode.
export const halfmoon = {
    href: 'https://cdn.jsdelivr.net/npm/halfmoon@2.0.2/css/halfmoon.min.css',
    integrity: 'sha384-Bt0PtZJL5yeBw7U6csMk6IfpylhusPj+U0rgP3I6bC2dxEP8c14sI8ElG/ydLier',
};
const themeScript = `const m=matchMedia('(prefers-color-scheme: dark)'),t=()=>document.documentElement.dataset.bsTheme=m.matches?'dark':'light';t();m.addEventListener('change',t);`;
const css = `
.container-fluid { max-width: 1400px; } .muted { color: var(--bs-secondary-color); } .narrow { max-width: 420px; margin-top: 10vh; }
main h2 { font-size: 1rem; margin: 0 0 2px; } .card-header p.muted { margin: 0; font-size: .875em; }
.table th { font-size: .8125rem; color: var(--bs-secondary-color); font-weight: 600; white-space: nowrap; } td.num { text-align: right; white-space: nowrap; }
.face { font-size: 18px; } .nowrap { white-space: nowrap; }
.bar { display: flex; width: 160px; height: 10px; border-radius: 3px; overflow: hidden; background: var(--bs-border-color); margin-top: 3px; }
.bar span { display: block; height: 100%; } .d0 { background: #d64545; } .d1 { background: #e8a33d; } .d2 { background: #3a9d5d; } .d3 { background: #3d8be8; } .d4 { background: #7d4ad6; }
.drawing img { display: block; max-width: 160px; max-height: 120px; background: #fff; border: 1px solid var(--bs-border-color); border-radius: 4px; image-rendering: pixelated; }
details summary { cursor: pointer; color: var(--bs-danger-text-emphasis); white-space: nowrap; } details form { display: flex; flex-direction: column; align-items: start; gap: 4px; margin-top: 4px; }
`;

const page = (title, body, nonce) => `<!doctype html><html lang="en" data-bs-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<meta name="robots" content="noindex"><title>${escape(title)}</title><script nonce="${nonce}">${themeScript}</script>`
    + `<link rel="stylesheet" href="${halfmoon.href}" integrity="${halfmoon.integrity}" crossorigin="anonymous"><style>${css}</style></head>`
    + `<body><nav class="navbar bg-body-tertiary border-bottom mb-3"><div class="container-fluid flex-wrap gap-2"><span class="navbar-brand">Hackertours ratings</span>`
    + `${body.user ?? ''}</div></nav><main class="container-fluid pb-4">${body.main}</main></body></html>`;

function durationCell(counts, skipped) {
    const total = durations.reduce((sum, d) => sum + counts[d], 0);
    const text = durations.map(d => `${durationLabels[d]} ${counts[d]}`).join(' · ') + (skipped ? ` · skipped ${skipped}` : '');
    const bar = total ? `<div class="bar" title="${escape(text)}">${durations.map((d, i) => counts[d]
        ? `<span class="d${i}" style="width:${(100 * counts[d] / total).toFixed(2)}%"></span>` : '').join('')}</div>` : '';
    return `<span class="muted">${escape(text)}</span>${bar}`;
}

function newStats() {
    return { count: 0, content: 0, contentCount: 0, guide: 0, guideCount: 0, skipped: 0, durations: Object.fromEntries(durations.map(d => [d, 0])) };
}

function addStats(stats, row) {
    stats.count++;
    if (row.content != null) { stats.content += row.content; stats.contentCount++; }
    if (row.guide != null) { stats.guide += row.guide; stats.guideCount++; }
    if (row.duration == null) stats.skipped++; else stats.durations[row.duration]++;
}

const statsCells = stats => `<td class="num">${stats.count}</td>`
    + `<td class="num">${average(stats.content, stats.contentCount)} <span class="muted">(${stats.contentCount})</span></td>`
    + `<td class="num">${average(stats.guide, stats.guideCount)} <span class="muted">(${stats.guideCount})</span></td>`
    + `<td>${durationCell(stats.durations, stats.skipped)}</td>`;

export function createAdmin({ db, drawingsPath, issuer, keys, clientId, clientSecret, sessionSecret, appBaseUrl, now }) {
    const missing = Object.entries({ OAUTH_CLIENT_ID: clientId, OAUTH_CLIENT_SECRET: clientSecret, SESSION_SECRET: sessionSecret, APP_BASE_URL: appBaseUrl })
        .filter(([, value]) => !value).map(([name]) => name);
    // Off without any of the four settings; with only some of them, or unusable ones, off with a warning (never with their values).
    let base = null;
    if (missing.length && missing.length < 4) console.warn(`Admin viewer disabled: ${missing.join(', ')} missing`);
    else if (!missing.length && sessionSecret.length < 32) console.warn('Admin viewer disabled: SESSION_SECRET needs at least 32 characters');
    else if (!missing.length) {
        try { base = new URL(appBaseUrl); } catch { base = null; }
        if (!/^https?:$/.test(base?.protocol)) {
            base = null;
            console.warn('Admin viewer disabled: APP_BASE_URL is not an http(s) URL');
        }
    }
    const enabled = Boolean(base);
    const origin = base?.origin;
    const redirectUri = enabled ? `${appBaseUrl.replace(/\/+$/, '')}/admin/callback` : null;
    const secure = base?.protocol === 'https:';
    const realm = issuer.replace(/\/$/, '');
    const key = createHash('sha256').update(`ratings-admin-session\0${sessionSecret}`).digest();
    const seconds = () => Math.floor(now() / 1000);

    const overview = db.prepare(`SELECT scope, organizer, event, COUNT(*) AS count, MAX(COALESCE(receivedAt, time)) AS last
        FROM ratings GROUP BY scope, organizer, event`);
    const removeRating = db.prepare('DELETE FROM ratings WHERE platform = ? AND id = ?');
    const removeDrawing = db.prepare('UPDATE ratings SET drawingAt = NULL WHERE platform = ? AND id = ?');
    const exists = db.prepare('SELECT 1 FROM ratings WHERE platform = ? AND id = ?');
    const drawingFile = (platform, id) => join(drawingsPath, `${platform}-${id}.png`);

    const seal = (claims, use, ttl) => new EncryptJWT({ ...claims, use }).setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
        .setIssuedAt(seconds()).setExpirationTime(seconds() + ttl).encrypt(key);
    const unseal = async (value, use) => {
        if (!value) return null;
        try {
            const { payload } = await jwtDecrypt(value, key, {
                currentDate: new Date(now()), keyManagementAlgorithms: ['dir'], contentEncryptionAlgorithms: ['A256GCM'], requiredClaims: ['exp'],
            });
            return payload.use === use ? payload : null;
        } catch {
            return null;
        }
    };
    const cookies = req => {
        const result = {};
        for (const part of (req.headers.cookie || '').split(';')) {
            const index = part.indexOf('=');
            if (index > 0) result[part.slice(0, index).trim()] = part.slice(index + 1).trim();
        }
        return result;
    };
    const cookie = (name, value, maxAge) => `${name}=${value}; Path=/admin; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
    const session = async req => enabled ? unseal(cookies(req).ratings_session, 'session') : null;

    const headers = (extra, nonce) => ({
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
        // img-src data: is for the select arrows that halfmoon draws as SVG data URLs; only HTML pages get a script nonce.
        'Content-Security-Policy': `default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline' ${halfmoon.href}; ${nonce ? `script-src 'nonce-${nonce}'; ` : ''}form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
        ...extra,
    });
    const html = (res, status, title, body, setCookies = []) => {
        const nonce = random();
        res.writeHead(status, headers({ 'Content-Type': 'text/html; charset=utf-8', ...(setCookies.length && { 'Set-Cookie': setCookies }) }, nonce));
        res.end(page(title, typeof body === 'string' ? { main: body } : body, nonce));
    };
    const redirect = (res, location, setCookies = [], status = 302) => {
        res.writeHead(status, headers({ Location: location, ...(setCookies.length && { 'Set-Cookie': setCookies }) }));
        res.end();
    };
    const text = (res, status, message) => {
        res.writeHead(status, headers({ 'Content-Type': 'text/plain; charset=utf-8' }));
        res.end(message);
    };
    const box = (message, action = '<a class="btn btn-primary" href="/admin/login">Log in with SSO</a>', tone = 'danger') => `<div class="card mx-auto narrow"><div class="card-body">`
        + `<h1 class="h4 card-title">Admin viewer</h1><div class="alert alert-${tone}" role="alert">${message}</div>${action}</div></div>`;
    const forbidden = (res, setCookies) => html(res, 403, 'Not authorised', box('Not authorised: this account is not an administrator.',
        '<a class="btn btn-primary" href="/admin/login?prompt=login">Log in with another account</a>'), setCookies);

    const login = async (req, res, url) => {
        const state = random(), nonce = random(), verifier = random();
        const target = new URL(`${realm}/protocol/openid-connect/auth`);
        target.search = new URLSearchParams({
            response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: 'openid', state, nonce,
            code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
            ...(url.searchParams.get('prompt') === 'login' && { prompt: 'login' }),
        }).toString();
        redirect(res, target.href, [cookie('ratings_login', await seal({ state, nonce, verifier }, 'login', loginSeconds), loginSeconds)]);
    };

    const callback = async (req, res, url) => {
        const transaction = await unseal(cookies(req).ratings_login, 'login');
        const cleared = [cookie('ratings_login', '', 0)];
        const query = url.searchParams;
        if (!transaction || !equal(query.get('state'), transaction.state)) {
            return html(res, 400, 'Login failed', box('The login expired or does not match this browser. Please try again.'), cleared);
        }
        if (query.get('error') || !query.get('code')) return html(res, 400, 'Login cancelled', box('The login was cancelled.'), cleared);
        let tokens;
        try {
            const response = await fetch(`${realm}/protocol/openid-connect/token`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json',
                    Authorization: `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`,
                },
                body: new URLSearchParams({ grant_type: 'authorization_code', code: query.get('code'), redirect_uri: redirectUri, code_verifier: transaction.verifier }),
                signal: AbortSignal.timeout(10000),
            });
            if (!response.ok) throw new Error(`the token endpoint answered ${response.status}`);
            tokens = await response.json();
        } catch (error) {
            console.error(`Admin login failed: ${error.message}`);
            return html(res, 502, 'Login failed', box('The login could not be completed. Please try again.'), cleared);
        }
        let identity, access;
        try {
            const options = { issuer: realm, algorithms: ['RS256'], currentDate: new Date(now()) };
            ({ payload: identity } = await jwtVerify(tokens.id_token, keys, { ...options, audience: clientId, requiredClaims: ['exp', 'iat', 'sub', 'nonce'] }));
            if (!equal(identity.nonce, transaction.nonce)) throw new Error('nonce mismatch');
            ({ payload: access } = await jwtVerify(tokens.access_token, keys, { ...options, requiredClaims: ['exp', 'azp'] }));
            if (access.azp !== clientId) throw new Error('access token of another client');
            if (access.sub !== undefined && access.sub !== identity.sub) throw new Error('access token of another user');
        } catch (error) {
            console.error(`Admin login rejected: ${error.message}`);
            return html(res, 401, 'Login failed', box('The login could not be verified. Please try again.'), cleared);
        }
        const roles = access.resource_access?.[adminRole.client]?.roles;
        if (!Array.isArray(roles) || !roles.includes(adminRole.role)) return forbidden(res, [...cleared, cookie('ratings_session', '', 0)]);
        const name = typeof identity.preferred_username === 'string' ? identity.preferred_username : identity.sub;
        const sealed = await seal({ sub: identity.sub, name, csrf: random() }, 'session', sessionSeconds);
        redirect(res, '/admin', [...cleared, cookie('ratings_session', sealed, sessionSeconds)]);
    };

    const drawing = async (res, platform, id) => {
        if (!Object.hasOwn(platformNames, platform) || !idPattern.test(id)) return text(res, 404, 'Not found');
        let png;
        try { png = readFileSync(drawingFile(platform, id)); } catch (error) {
            if (error.code === 'ENOENT') return text(res, 404, 'Not found');
            throw error;
        }
        res.writeHead(200, headers({ 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, no-store' }));
        res.end(png);
    };

    // The filter state of a query: unknown values fall back to the newest server and event, and to all platforms and tours.
    const filters = query => {
        const groups = overview.all();
        const newest = list => [...list].sort((a, b) => (b.last ?? 0) - (a.last ?? 0) || b.count - a.count);
        const servers = new Map();
        for (const group of newest(groups)) {
            const server = serverOf(group.scope);
            const known = servers.get(server) || { count: 0 };
            servers.set(server, { count: known.count + group.count });
        }
        let server = query.get('server');
        if (server !== all && !servers.has(server)) server = servers.keys().next().value ?? all;
        const inServer = groups.filter(group => server === all || serverOf(group.scope) === server);
        const events = new Map();
        for (const group of newest(inServer)) {
            const key = `${group.organizer}/${group.event}`;
            const known = events.get(key) || { organizer: group.organizer, event: group.event, count: 0 };
            events.set(key, { ...known, count: known.count + group.count });
        }
        let event = query.get('event');
        if (event !== all && !events.has(event)) event = events.keys().next().value ?? all;
        const platform = Object.hasOwn(platformNames, query.get('platform')) ? query.get('platform') : all;
        const where = [], args = [];
        if (server !== all) {
            const scopes = [...new Set(inServer.map(group => group.scope))];
            where.push(`scope IN (${scopes.map(() => '?').join(', ') || 'NULL'})`);
            args.push(...scopes);
        }
        if (event !== all) {
            where.push('organizer = ? AND event = ?');
            args.push(events.get(event).organizer, events.get(event).event);
        }
        if (platform !== all) { where.push('platform = ?'); args.push(platform); }
        const clause = () => where.length ? `WHERE ${where.join(' AND ')}` : '';
        const tours = new Map();
        for (const row of db.prepare(`SELECT item_id, tour, COUNT(*) AS count FROM ratings ${clause()} GROUP BY item_id, tour ORDER BY count DESC, tour`).all(...args)) {
            const known = tours.get(row.item_id);
            tours.set(row.item_id, { title: known?.title ?? row.tour, count: (known?.count ?? 0) + row.count });
        }
        let tour = /^\d{1,15}$/.test(query.get('tour') || '') ? Number(query.get('tour')) : all;
        if (!tours.has(tour)) tour = all;
        if (tour !== all) { where.push('item_id = ?'); args.push(tour); }
        return { servers, server, events, event, platform, tours, tour, clause: clause(), args };
    };

    const viewer = async (res, url, user) => {
        const state = filters(url.searchParams);
        const order = 'ORDER BY scope, organizer, event, item_id, time, platform, id';
        // The light columns of every matching rating give the groups and their averages; only one page is read in full.
        const light = db.prepare(`SELECT scope, organizer, event, item_id, tour, time, content, guide, duration FROM ratings ${state.clause} ${order}`).all(...state.args);
        const groups = [], groupOf = [], total = newStats();
        for (const [index, row] of light.entries()) {
            const key = `${row.scope}\0${row.organizer}\0${row.event}\0${row.item_id}\0${dayKey.format(new Date(row.time * 1000))}`;
            let group = groups.at(-1);
            if (group?.key !== key) {
                group = { key, index: groups.length, start: index, row, stats: newStats() };
                groups.push(group);
            }
            addStats(group.stats, row);
            addStats(total, row);
            groupOf.push(group);
        }
        const pages = Math.max(1, Math.ceil(light.length / pageSize));
        const pageNumber = Math.min(pages, Math.max(1, Number.parseInt(url.searchParams.get('page'), 10) || 1));
        const rows = db.prepare(`SELECT * FROM ratings ${state.clause} ${order} LIMIT ? OFFSET ?`).all(...state.args, pageSize, (pageNumber - 1) * pageSize);
        const params = { server: state.server, event: state.event, platform: state.platform, tour: String(state.tour) };
        const link = (changes = {}) => `/admin?${new URLSearchParams({ ...params, ...changes })}`;
        const back = new URLSearchParams({ ...params, page: String(pageNumber) }).toString();
        const option = (value, label, selected) => `<option value="${escape(value)}"${value === selected ? ' selected' : ''}>${escape(label)}</option>`;
        const select = (name, label, options) => `<div class="col-12 col-sm-6 col-lg"><label class="form-label small mb-1" for="${name}">${label}</label>`
            + `<select name="${name}" id="${name}" class="form-select">${options.join('')}</select></div>`;
        const groupTitle = group => `${escape(group.row.tour)} <span class="muted">#${group.row.item_id}</span>`;
        const groupDay = group => escape(dayLabel.format(new Date(group.row.time * 1000)));
        const groupScope = group => `${escape(serverName(serverOf(group.row.scope)))} · ${escape(group.row.organizer)}/${escape(group.row.event)}`;

        const form = `<form class="row g-2 align-items-end mb-3" method="get" action="/admin">`
            + select('server', 'Shop server', [option(all, 'all servers', state.server),
                ...[...state.servers].map(([server, { count }]) => option(server, `${serverName(server)} (${count})`, state.server))])
            + select('event', 'Event', [option(all, 'all events', state.event),
                ...[...state.events].map(([key, { count }]) => option(key, `${key} (${count})`, state.event))])
            + select('platform', 'Platform', [option(all, 'all platforms', state.platform),
                ...Object.entries(platformNames).map(([platform, name]) => option(platform, name, state.platform))])
            + select('tour', 'Tour', [option(all, 'all tours', String(state.tour)),
                ...[...state.tours].sort((a, b) => a[0] - b[0]).map(([id, { title, count }]) => option(String(id), `#${id} ${title} (${count})`, String(state.tour)))])
            + '<div class="col-auto"><button type="submit" class="btn btn-primary">Show</button></div></form>';

        const summary = `<div class="card mb-4"><div class="table-responsive"><table class="table table-hover align-middle mb-0"><thead><tr><th>Tour</th><th>Day (Europe/Berlin)</th><th>Shop</th><th>Ratings</th><th>Content Ø</th><th>Guide Ø</th><th>Duration</th></tr></thead><tbody>`
            + groups.map(group => `<tr><td><a href="${escape(link({ page: String(Math.floor(group.start / pageSize) + 1) }))}#g${group.index}">${groupTitle(group)}</a></td>`
                + `<td class="nowrap">${groupDay(group)}</td><td class="muted">${groupScope(group)}</td>${statsCells(group.stats)}</tr>`).join('')
            + (groups.length ? `<tr><th colspan="3">All ${groups.length} groups</th>${statsCells(total)}</tr>` : '<tr><td colspan="7" class="muted">No ratings for these filters.</td></tr>')
            + '</tbody></table></div></div>';

        const csrf = escape(user.csrf);
        const ratingRow = row => {
            const id = escape(row.id), platform = escape(row.platform);
            const hasDrawing = existsSync(drawingFile(row.platform, row.id));
            const src = `/admin/drawings/${encodeURIComponent(row.platform)}/${encodeURIComponent(row.id)}.png`;
            const game = row.game_name || row.game_title_id
                ? `${escape(row.game_name ?? '')}<br><span class="muted">${escape([row.game_title_id, row.game_type].filter(Boolean).join(' · '))}</span>` : '<span class="muted">–</span>';
            const actions = `<details><summary>Delete…</summary><form method="post" action="/admin/delete">`
                + `<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="platform" value="${platform}">`
                + `<input type="hidden" name="id" value="${id}"><input type="hidden" name="back" value="${escape(back)}">`
                + `<button class="btn btn-sm btn-danger" name="what" value="rating">Delete rating${hasDrawing ? ' and drawing' : ''}</button>`
                + (hasDrawing ? '<button class="btn btn-sm btn-outline-danger" name="what" value="drawing">Delete only the drawing</button>' : '') + '</form></details>';
            return `<tr><td>${escape(platformNames[row.platform] ?? row.platform)}<br><span class="muted">${id}</span></td>`
                + `<td class="nowrap">${when(row.time)}</td><td class="nowrap">${when(row.receivedAt)}</td>`
                + `<td class="nowrap">${face(row.content)}</td><td class="nowrap">${face(row.guide)}</td>`
                + `<td>${row.duration ? escape(durationLabels[row.duration] ?? row.duration) : '<span class="muted">skipped</span>'}</td>`
                + `<td>${escape(row.lang)}</td><td>${game}</td><td>${escape(row.build)}</td>`
                + `<td class="drawing">${hasDrawing ? `<a href="${src}"><img src="${src}" alt="Drawing" loading="lazy"></a><span class="muted">${when(row.drawingAt)}</span>` : '<span class="muted">–</span>'}</td>`
                + `<td>${actions}</td></tr>`;
        };
        const head = '<thead><tr><th>Platform</th><th>Console time</th><th>Received</th><th>Content</th><th>Guide</th><th>Duration</th><th>Lang</th><th>Game</th><th>Build</th><th>Drawing</th><th></th></tr></thead>';
        let sections = '', open = null;
        for (const [index, row] of rows.entries()) {
            const group = groupOf[(pageNumber - 1) * pageSize + index] ?? groups.at(-1);
            if (group !== open) {
                if (open) sections += '</tbody></table></div></section>';
                open = group;
                sections += `<section id="g${group.index}" class="card mb-4"><div class="card-header"><h2>${groupTitle(group)} · ${groupDay(group)}</h2>`
                    + `<p class="muted">${groupScope(group)} · ${group.stats.count} ratings · content Ø ${average(group.stats.content, group.stats.contentCount)}`
                    + ` · guide Ø ${average(group.stats.guide, group.stats.guideCount)}</p></div><div class="table-responsive"><table class="table table-striped table-hover mb-0">${head}<tbody>`;
            }
            sections += ratingRow(row);
        }
        if (open) sections += '</tbody></table></div></section>';
        const pager = pages > 1 ? `<nav class="d-flex flex-wrap gap-2 align-items-center my-3">${pageNumber > 1 ? `<a class="btn btn-sm btn-outline-secondary" href="${escape(link({ page: String(pageNumber - 1) }))}">← Previous</a>` : ''}`
            + `<span>Page ${pageNumber} of ${pages} · ratings ${(pageNumber - 1) * pageSize + 1}–${(pageNumber - 1) * pageSize + rows.length} of ${light.length}</span>`
            + `${pageNumber < pages ? `<a class="btn btn-sm btn-outline-secondary" href="${escape(link({ page: String(pageNumber + 1) }))}">Next →</a>` : ''}</nav>` : '';
        html(res, 200, 'Hackertours ratings', {
            user: `<div class="d-flex align-items-center gap-2"><span class="navbar-text">${escape(user.name)}</span><a class="btn btn-sm btn-outline-secondary" href="/admin/logout">Log out</a></div>`,
            main: `${form}<p class="muted">${light.length} ratings · times in Europe/Berlin</p>${summary}${pager}${sections}${pager}`,
        });
    };

    const remove = async (req, res, user) => {
        if (req.headers.origin && req.headers.origin !== origin) return text(res, 403, 'Cross-origin request refused');
        if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return text(res, 403, 'Cross-site request refused');
        if (!/^application\/x-www-form-urlencoded(?:\s*;.*)?$/i.test(req.headers['content-type'] || '')) return text(res, 400, 'Form expected');
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
            size += chunk.length;
            if (size > 4096) return text(res, 400, 'Form too large');
            chunks.push(chunk);
        }
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        if (!equal(form.get('csrf'), user.csrf)) return text(res, 403, 'Invalid CSRF token');
        const platform = form.get('platform'), id = form.get('id'), what = form.get('what');
        if (!Object.hasOwn(platformNames, platform) || !idPattern.test(id || '') || !['rating', 'drawing'].includes(what)) return text(res, 400, 'Invalid form');
        if (!exists.get(platform, id)) return text(res, 404, 'Unknown rating');
        rmSync(drawingFile(platform, id), { force: true });
        if (what === 'rating') removeRating.run(platform, id); else removeDrawing.run(platform, id);
        console.log(`Admin deleted the ${what} ${platform}/${id}`);
        const back = new URLSearchParams(form.get('back') || '');
        const kept = new URLSearchParams([...back].filter(([name]) => ['server', 'event', 'platform', 'tour', 'page'].includes(name)));
        redirect(res, `/admin?${kept}`, [], 303);
    };

    // Handles the /admin routes.
    return async (req, res, url) => {
        if (!enabled) return html(res, 503, 'Admin viewer', box('The admin login is not configured.', '', 'warning'));
        const path = url.pathname;
        if (req.method === 'GET' && path === '/admin/login') return login(req, res, url);
        if (req.method === 'GET' && path === '/admin/callback') return callback(req, res, url);
        if (req.method === 'GET' && path === '/admin/logout') return redirect(res, '/admin', [cookie('ratings_session', '', 0)]);
        const user = await session(req);
        if (req.method === 'GET' && path === '/admin') return user ? viewer(res, url, user) : html(res, 200, 'Hackertours ratings', box('Administrators only.', undefined, 'secondary'));
        const drawn = /^\/admin\/drawings\/([^/]+)\/([^/]+)\.png$/.exec(path);
        if (req.method === 'GET' && drawn) {
            if (!user) return text(res, 403, 'Not authorised');
            let platform, id;
            try { platform = decodeURIComponent(drawn[1]); id = decodeURIComponent(drawn[2]); } catch { return text(res, 404, 'Not found'); }
            return drawing(res, platform, id);
        }
        if (req.method === 'POST' && path === '/admin/delete') return user ? remove(req, res, user) : text(res, 403, 'Not authorised');
        return text(res, 404, 'Not found');
    };
}
