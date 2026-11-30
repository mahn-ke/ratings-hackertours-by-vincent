import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from './main.js';
import { berlinTime, createTourTimes, parseDateRange, scopeBase, singleEventStarts } from './tours.js';

const nowSeconds = 1792956000;
const { privateKey, publicKey } = await generateKeyPair('RS256');
// A fake Keycloak realm for the admin login: its token endpoint redeems the codes a test registers in `codes`, checking the client's
// credentials, the redirect URI and the PKCE verifier, and signs the tokens with the local key.
const adminClient = { oidcClientId: 'ratings-admin', oidcClientSecret: 'test-only-client-secret', sessionSecret: 'test-only-session-secret-0123456789abcdef', appBaseUrl: 'https://ratings.test' };
const codes = new Map();
const tokenRequests = [];
const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = new URLSearchParams(Buffer.concat(chunks).toString());
    const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method !== 'POST' || req.url !== '/realms/test/protocol/openid-connect/token') return reply(404, { error: 'not found' });
    tokenRequests.push(Object.fromEntries(form));
    const expected = `Basic ${Buffer.from(`${adminClient.oidcClientId}:${adminClient.oidcClientSecret}`).toString('base64')}`;
    if (req.headers.authorization !== expected) return reply(401, { error: 'invalid_client' });
    const grant = codes.get(form.get('code'));
    codes.delete(form.get('code'));
    if (!grant || form.get('grant_type') !== 'authorization_code' || form.get('redirect_uri') !== grant.redirectUri
        || createHash('sha256').update(form.get('code_verifier') || '').digest('base64url') !== grant.challenge) return reply(400, { error: 'invalid_grant' });
    const sign = (claims, key = privateKey) => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'local' }).setIssuer(grant.issuer ?? issuer)
        .setSubject('user-1').setIssuedAt(nowSeconds).setExpirationTime(nowSeconds + 300).sign(key);
    reply(200, {
        token_type: 'Bearer', expires_in: 300,
        id_token: await sign({ aud: grant.audience ?? adminClient.oidcClientId, azp: adminClient.oidcClientId, nonce: grant.nonce, preferred_username: 'test-admin' }, grant.key),
        access_token: await sign({ azp: grant.azp ?? adminClient.oidcClientId, resource_access: grant.resourceAccess }),
    });
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');
after(() => { provider.closeAllConnections(); provider.close(); });
const issuer = `http://127.0.0.1:${provider.address().port}/realms/test`;
const jwk = { ...await exportJWK(publicKey), kid: 'local', alg: 'RS256', use: 'sig' };
const jwks = createLocalJWKSet({ keys: [jwk] });
const clients = { '3ds': 'console-3ds', xbox: 'console-xbox', switch: 'console-switch', gba: 'console-gba' };
const token = async (azp = 'console-3ds') => new SignJWT({ azp })
    .setProtectedHeader({ alg: 'RS256', kid: 'local' }).setIssuer(issuer)
    .setSubject('service-account-console').setIssuedAt(nowSeconds).setExpirationTime(nowSeconds + 3600)
    .sign(privateKey);
const valid = {
    id: 'r-1792956000.abc_DEF', time: nowSeconds, session: 'a1b2c3d4', organizer: 'hackertours', event: '40c3', item_id: 17,
    tour: 'Hackertour (Deutsch)', lang: 'de', content: 5, guide: 4, duration: 'perfect',
    game_title_id: '4D5307E6', game_name: 'Halo 3', game_type: 'disc', build: '1.4.0-3-gabcdef',
};
const png = (...extra) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...extra]);

// A fake pretix: the 40c3 series of tickets.hamburg.ccc.de has tour 17 on two dates; nothing else is a shop.
const shopRequests = [];
const shop = {
    'https://tickets.hamburg.ccc.de/hackertours/40c3/widget/product_list?style=list&lang=en': {
        name: 'Hackertours', has_more_events: false,
        events: [{ subevent: 1, date_range: 'Sun, Oct. 25, 2026 18:00 – 20:00' }, { subevent: 2, date_range: 'Mon, Oct. 26, 2026 18:00 – 20:00' }],
    },
    'https://tickets.hamburg.ccc.de/hackertours/40c3/1/widget/product_list?lang=en': { items_by_category: [{ name: null, items: [{ id: 17, name: 'Tour Alpha' }] }] },
    'https://tickets.hamburg.ccc.de/hackertours/40c3/2/widget/product_list?lang=en': { items_by_category: [{ name: null, items: [{ id: 17, name: 'Tour Alpha' }] }] },
};
const shopFetch = async url => {
    shopRequests.push(url);
    return Object.hasOwn(shop, url) ? Response.json(shop[url]) : new Response('Not found', { status: 404 });
};

async function fixture(t, options = {}) {
    const directory = mkdtempSync(`.test-data-${process.pid}-`);
    const drawingsPath = `${directory}/drawings`;
    const server = createApp({ databasePath: ':memory:', drawingsPath, issuer, clients, jwks, now: () => nowSeconds * 1000, shopFetch, ...options });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        if (server.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        rmSync(directory, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const defaultToken = await token();
    const post = async (body = valid, accessToken = defaultToken, headers = {}) => fetch(`${base}/api/ratings`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}`, ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const put = async (id = valid.id, body = png(1), accessToken = defaultToken, headers = {}) => fetch(`${base}/api/ratings/${id}/drawing`, {
        method: 'PUT', headers: { 'Content-Type': 'image/png', Authorization: `Bearer ${accessToken}`, ...headers }, body,
    });
    return { server, base, post, put, drawingsPath: options.drawingsPath || drawingsPath, directory };
}

test('health, OpenAPI, no public read API', async t => {
    const { base, post } = await fixture(t);
    assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { status: 'ok' });
    const openapi = await (await fetch(`${base}/openapi.json`)).json();
    assert.equal(openapi.openapi, '3.0.3');
    assert.deepEqual(Object.keys(openapi.paths).sort(), ['/api/ratings', '/api/ratings/{id}/drawing', '/healthz']);
    assert.equal((await post()).status, 201);
    for (const path of ['/api/ratings', `/api/ratings/${valid.id}`, `/api/ratings/${valid.id}/drawing`]) {
        assert.equal((await fetch(`${base}${path}`)).status, 404, path);
    }
});

test('stores a rating with the platform of its token and is idempotent per platform', async t => {
    const { post } = await fixture(t);
    const created = await post();
    assert.equal(created.status, 201);
    const row = await created.json();
    assert.deepEqual(row, { platform: '3ds', ...valid, scope: '', receivedAt: nowSeconds });
    const retry = await post({ ...valid, content: 1, tour: 'changed' });
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), row);
    for (const [platform, clientId] of Object.entries(clients).filter(([platform]) => platform !== '3ds')) {
        const other = await post(valid, await token(clientId));
        assert.equal(other.status, 201, platform);
        assert.equal((await other.json()).platform, platform);
    }
    const skipped = { ...valid, id: 'skipped', session: null, content: null, guide: null, duration: null, game_title_id: null, game_name: null, game_type: null };
    const stored = await post(skipped);
    assert.equal(stored.status, 201);
    assert.deepEqual(await stored.json(), { platform: '3ds', ...skipped, scope: '', receivedAt: nowSeconds });
    const longest = { ...valid, id: 'x'.repeat(64), session: 's'.repeat(64), organizer: 'o'.repeat(64), event: 'e'.repeat(64), tour: 'ü'.repeat(200),
        game_title_id: 't'.repeat(32), game_name: 'g'.repeat(200), build: 'b'.repeat(64), item_id: 0, time: 0, content: 1, guide: 5, game_type: 'arcade', lang: 'en' };
    assert.equal((await post(longest)).status, 201);
});

test('rejects malformed ratings without storing them', async t => {
    const { post } = await fixture(t);
    const without = name => Object.fromEntries(Object.entries(valid).filter(([key]) => key !== name));
    const cases = [null, [], 1, 'x', {}, { ...valid, extra: true }, { ...valid, platform: '3ds' }, without('session'), without('build'),
        ...['', 'a'.repeat(65), 'a/b', 'a b', 'ä', 12, null].map(id => ({ ...valid, id })),
        ...[-1, 1.5, '1792956000', null].map(time => ({ ...valid, time })),
        ...['s'.repeat(65), 1].map(session => ({ ...valid, session })),
        ...['o'.repeat(65), null, 1].map(organizer => ({ ...valid, organizer })),
        ...['e'.repeat(65), null].map(event => ({ ...valid, event })),
        ...[-1, 1.5, '17', null].map(item_id => ({ ...valid, item_id })),
        ...['t'.repeat(201), null].map(tour => ({ ...valid, tour })),
        ...['fr', 'EN', '', null].map(lang => ({ ...valid, lang })),
        ...[0, 6, 2.5, '5'].map(content => ({ ...valid, content })),
        ...[0, 6, true].map(guide => ({ ...valid, guide })),
        ...['ok', 'PERFECT', 3].map(duration => ({ ...valid, duration })),
        ...['t'.repeat(33), 7].map(game_title_id => ({ ...valid, game_title_id })),
        { ...valid, game_name: 'g'.repeat(201) }, { ...valid, game_type: 'cartridge' },
        ...['b'.repeat(65), null].map(build => ({ ...valid, build })),
        ...['', null, 1, 'Tickets.example/hackertours/40c3', 'https://tickets.example/hackertours/40c3', 'tickets.example/hackertours/40c3/',
            'hackertours/40c3', 'tickets.example:123456/hackertours/40c3', 'tickets.example/hacker tours/40c3',
            `${'a'.repeat(190)}.example/hackertours/40c3`].map(scope => ({ ...valid, scope }))];
    for (const body of cases) assert.equal((await post(body)).status, 400, JSON.stringify(body));
    assert.equal((await post(valid, await token(), { 'Content-Type': 'text/plain' })).status, 400);
    assert.equal((await post('{')).status, 400);
    assert.equal((await post(JSON.stringify({ ...valid, tour: 'x'.repeat(4096) }))).status, 400);
    assert.equal((await post()).status, 201);
});

test('stores the optional shop scope, the legacy scope "" without one', async t => {
    const { post } = await fixture(t);
    const scopes = ['tickets.hamburg.ccc.de/hackertours/40c3', '127.0.0.1:8345/hackertours/40c3', 'pretix.example:8443/shop/hackertours/40c3',
        `${'a'.repeat(175)}.example/hackertours/40c3`];
    for (const [index, scope] of scopes.entries()) {
        const response = await post({ ...valid, id: `scoped-${index}`, scope });
        assert.equal(response.status, 201, scope);
        assert.deepEqual(await response.json(), { platform: '3ds', ...valid, id: `scoped-${index}`, scope, receivedAt: nowSeconds });
    }
    assert.equal((await (await post()).json()).scope, '');
    // A retry returns the stored row, whatever scope it sends.
    const retry = await post({ ...valid, id: 'scoped-0', scope: scopes[1] });
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).scope, scopes[0]);
});

test('a database without the scope column gets one, its ratings of the legacy scope', async t => {
    const directory = mkdtempSync(`.test-data-${process.pid}-`);
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const databasePath = `${directory}/ratings.sqlite`;
    const old = new DatabaseSync(databasePath);
    old.exec(`CREATE TABLE ratings (
            platform TEXT NOT NULL, id TEXT NOT NULL, time INTEGER NOT NULL, session TEXT,
            organizer TEXT NOT NULL, event TEXT NOT NULL, item_id INTEGER NOT NULL, tour TEXT NOT NULL, lang TEXT NOT NULL,
            content INTEGER, guide INTEGER, duration TEXT,
            game_title_id TEXT, game_name TEXT, game_type TEXT, build TEXT NOT NULL,
            PRIMARY KEY (platform, id)
        );`);
    const columns = Object.keys(valid);
    old.prepare(`INSERT INTO ratings (platform, ${columns.join(', ')}) VALUES (?, ${columns.map(() => '?').join(', ')})`).run('3ds', ...Object.values(valid));
    old.close();
    const { post } = await fixture(t, { databasePath, drawingsPath: `${directory}/drawings` });
    const known = await post();
    assert.equal(known.status, 200);
    assert.deepEqual(await known.json(), { platform: '3ds', ...valid, scope: '', receivedAt: null });
    const scoped = await post({ ...valid, id: 'new', scope: 'tickets.hamburg.ccc.de/hackertours/40c3' });
    assert.equal(scoped.status, 201);
    assert.equal((await scoped.json()).scope, 'tickets.hamburg.ccc.de/hackertours/40c3');
});

test('requires a valid signed, unexpired, issuer-matched token of an allowed client', async t => {
    const { post, put } = await fixture(t);
    for (const response of [await post(valid, ''), await post(valid, 'garbage'), await put(valid.id, png(1), '')]) {
        assert.equal(response.status, 401);
        assert.match(response.headers.get('WWW-Authenticate'), /^Bearer/);
    }
    assert.equal((await post(valid, await token('unknown'))).status, 403);
    assert.equal((await put(valid.id, png(1), await token('unknown'))).status, 403);
    const sign = (payload, key = privateKey) => new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid: 'local' }).sign(key);
    const payload = { iss: issuer, sub: 'service-account', iat: nowSeconds, exp: nowSeconds + 60, azp: 'console-3ds' };
    for (const changes of [{ iss: 'https://wrong.example' }, { exp: nowSeconds - 1 }, { exp: undefined }, { azp: undefined }, { sub: undefined }, { iat: undefined }, { nbf: nowSeconds + 300 }]) {
        assert.equal((await post(valid, await sign({ ...payload, ...changes }))).status, 401, JSON.stringify(changes));
    }
    const wrongKey = await generateKeyPair('RS256');
    assert.equal((await post(valid, await sign(payload, wrongKey.privateKey))).status, 401);
    assert.equal((await post()).status, 201);
});

test('rate limit is per client, covers drawings and resets next minute', async t => {
    let clock = nowSeconds * 1000;
    const { post, put } = await fixture(t, { rateLimit: 2, now: () => clock });
    assert.equal((await post()).status, 201);
    assert.equal((await put()).status, 201);
    const limited = await post();
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('Retry-After')) > 0);
    assert.equal((await put()).status, 429);
    assert.equal((await post(valid, await token('console-xbox'))).status, 201);
    clock += 60000;
    assert.equal((await post()).status, 200);
});

test('stores, keeps and replaces a rating\'s drawing atomically under platform-id.png', async t => {
    const { put, post, drawingsPath } = await fixture(t);
    assert.equal((await put()).status, 404);
    assert.equal((await post()).status, 201);
    const created = await put();
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { platform: '3ds', id: valid.id, bytes: png(1).length });
    const file = `${drawingsPath}/3ds-${valid.id}.png`;
    assert.deepEqual(readFileSync(file), png(1));
    assert.equal((await put()).status, 200);
    const replaced = await put(valid.id, png(2, 3));
    assert.equal(replaced.status, 200);
    assert.deepEqual(readFileSync(file), png(2, 3));
    assert.deepEqual(readdirSync(drawingsPath), [`3ds-${valid.id}.png`]);
    // Another platform's rating of the same id is another rating.
    assert.equal((await put(valid.id, png(1), await token('console-switch'))).status, 404);
    assert.equal((await post(valid, await token('console-switch'))).status, 201);
    assert.equal((await put(valid.id, png(4), await token('console-switch'))).status, 201);
    assert.deepEqual(readFileSync(`${drawingsPath}/switch-${valid.id}.png`), png(4));
    assert.deepEqual(readFileSync(file), png(2, 3));
});

test('rejects invalid drawings', async t => {
    const { put, post, drawingsPath } = await fixture(t);
    assert.equal((await post()).status, 201);
    assert.equal((await put(valid.id, png(1), await token(), { 'Content-Type': 'application/octet-stream' })).status, 400);
    assert.equal((await put(valid.id, Buffer.from('GIF89a not a png'))).status, 400);
    assert.equal((await put(valid.id, png().subarray(0, 8))).status, 400);
    assert.equal((await put(valid.id, Buffer.concat([png(), Buffer.alloc(65536 - 12 + 1)]))).status, 400);
    for (const id of ['%ZZ', 'a%2Fb', '..%2Fx', 'a b', 'x'.repeat(65)]) assert.equal((await put(id)).status, 400, id);
    assert.deepEqual(readdirSync(drawingsPath), []);
    const largest = Buffer.concat([png(), Buffer.alloc(65536 - 12)]);
    assert.equal((await put(valid.id, largest)).status, 201);
});

test('SQLite and drawings survive closing and reopening the service', async t => {
    const directory = mkdtempSync(`.test-data-${process.pid}-`);
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const options = { databasePath: `${directory}/ratings.sqlite`, drawingsPath: `${directory}/drawings` };
    const first = await fixture(t, options);
    assert.equal((await first.post()).status, 201);
    assert.equal((await first.put()).status, 201);
    await new Promise(resolve => { first.server.closeAllConnections(); first.server.close(resolve); });
    const second = await fixture(t, options);
    assert.equal((await second.post()).status, 200);
    assert.equal((await second.put()).status, 200);
});

test('fails closed without a console client or with a shared client id', () => {
    for (const ids of [{}, { '3ds': '', xbox: undefined }]) {
        assert.throws(() => createApp({ databasePath: ':memory:', drawingsPath: '.test-data-unused', clients: ids }), /At least one/);
    }
    assert.throws(() => createApp({ databasePath: ':memory:', drawingsPath: '.test-data-unused', clients: { '3ds': 'a', gba: 'a' } }), /same as another/);
});

test('a platform without a client id is refused', async t => {
    const { post } = await fixture(t, { clients: { switch: 'console-switch' } });
    assert.equal((await post(valid, await token('console-3ds'))).status, 403);
    assert.equal((await post(valid, await token('console-switch'))).status, 201);
});

test('records the server receive time of a rating and of its latest drawing, unchanged by retries', async t => {
    let clock = nowSeconds * 1000 + 999;
    const directory = mkdtempSync(`.test-data-${process.pid}-`);
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const databasePath = `${directory}/ratings.sqlite`;
    const { post, put } = await fixture(t, { databasePath, drawingsPath: `${directory}/drawings`, now: () => clock });
    assert.equal((await (await post({ ...valid, time: 1 })).json()).receivedAt, nowSeconds);
    clock += 1800000;
    const retry = await post();
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).receivedAt, nowSeconds);
    const drawingAt = () => {
        const db = new DatabaseSync(databasePath, { readOnly: true });
        try { return db.prepare('SELECT drawingAt FROM ratings WHERE id = ?').get(valid.id).drawingAt; } finally { db.close(); }
    };
    assert.equal(drawingAt(), null);
    assert.equal((await put()).status, 201);
    assert.equal(drawingAt(), nowSeconds + 1800);
    clock += 60000;
    assert.equal((await put()).status, 200);
    assert.equal(drawingAt(), nowSeconds + 1800, 'the same bytes again change nothing');
    assert.equal((await put(valid.id, png(9))).status, 200);
    assert.equal(drawingAt(), nowSeconds + 1860);
});

test('a database of the first version gets scope, receivedAt and drawingAt in place, drawings dated by their files', async t => {
    const directory = mkdtempSync(`.test-data-${process.pid}-`);
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const databasePath = `${directory}/ratings.sqlite`;
    const old = new DatabaseSync(databasePath);
    old.exec(`CREATE TABLE ratings (
            platform TEXT NOT NULL, id TEXT NOT NULL, time INTEGER NOT NULL, session TEXT,
            organizer TEXT NOT NULL, event TEXT NOT NULL, item_id INTEGER NOT NULL, tour TEXT NOT NULL, lang TEXT NOT NULL,
            content INTEGER, guide INTEGER, duration TEXT,
            game_title_id TEXT, game_name TEXT, game_type TEXT, build TEXT NOT NULL,
            PRIMARY KEY (platform, id)
        );`);
    const columns = Object.keys(valid);
    const insert = old.prepare(`INSERT INTO ratings (platform, ${columns.join(', ')}) VALUES (?, ${columns.map(() => '?').join(', ')})`);
    insert.run('3ds', ...Object.values(valid));
    insert.run('gba', ...Object.values({ ...valid, id: 'no-drawing' }));
    old.close();
    mkdirSync(`${directory}/drawings`);
    writeFileSync(`${directory}/drawings/3ds-${valid.id}.png`, png(1));
    utimesSync(`${directory}/drawings/3ds-${valid.id}.png`, nowSeconds - 100, nowSeconds - 100);
    const { server } = await fixture(t, { databasePath, drawingsPath: `${directory}/drawings` });
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    const db = new DatabaseSync(databasePath, { readOnly: true });
    t.after(() => db.close());
    assert.deepEqual(db.prepare('SELECT platform, id, scope, receivedAt, drawingAt FROM ratings ORDER BY platform').all().map(row => ({ ...row })), [
        { platform: '3ds', id: valid.id, scope: '', receivedAt: null, drawingAt: nowSeconds - 100 },
        { platform: 'gba', id: 'no-drawing', scope: '', receivedAt: null, drawingAt: null },
    ]);
    // Reopening a migrated database changes nothing.
    const again = await fixture(t, { databasePath, drawingsPath: `${directory}/drawings` });
    assert.equal((await again.post()).status, 200);
});

// ---- Admin viewer ----

const cookieOf = (response, name) => response.headers.getSetCookie().find(value => value.startsWith(`${name}=`));
const cookieValue = (response, name) => /^[^=]+=([^;]+)/.exec(cookieOf(response, name) || '')?.[1];
const admin = (options = {}) => ({ ...adminClient, ...options });

// Logs in through /admin/login, the fake realm and /admin/callback; `grant` changes what the realm issues.
async function login(base, grant = {}) {
    const start = await fetch(`${base}/admin/login`, { redirect: 'manual' });
    const location = new URL(start.headers.get('location'));
    const query = location.searchParams;
    const code = randomBytes(8).toString('hex');
    codes.set(code, {
        challenge: query.get('code_challenge'), nonce: query.get('nonce'), redirectUri: query.get('redirect_uri'),
        resourceAccess: { 'realm-management': { roles: ['view-users', 'manage-users'] } }, ...grant,
    });
    const transaction = cookieValue(start, 'ratings_login');
    const callback = await fetch(`${base}/admin/callback?code=${code}&state=${encodeURIComponent(query.get('state'))}`, {
        redirect: 'manual', headers: { cookie: `ratings_login=${transaction}` },
    });
    const value = cookieValue(callback, 'ratings_session');
    return { start, location, callback, transaction, session: value ? `ratings_session=${value}` : null };
}

async function adminFixture(t, options = {}) {
    const context = await fixture(t, { ...admin(), rateLimit: 10000, ...options });
    const get = (path, session, init = {}) => fetch(`${context.base}${path}`, { redirect: 'manual', ...init, headers: { ...(session && { cookie: session }), ...init.headers } });
    const remove = (session, form, headers = {}) => fetch(`${context.base}/admin/delete`, {
        method: 'POST', redirect: 'manual', body: new URLSearchParams(form).toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(session && { cookie: session }), ...headers },
    });
    return { ...context, get, remove };
}

const secret = { ...valid, id: 'secret-1', tour: 'Secret Tour Title', scope: 'tickets.hamburg.ccc.de/hackertours/40c3' };
const csrfOf = html => /name="csrf" value="([^"]+)"/.exec(html)?.[1];

test('the admin viewer is off without its settings and shows no data', async t => {
    for (const options of [{}, { ...admin(), sessionSecret: undefined }, { ...admin(), sessionSecret: 'short' }, { ...admin(), appBaseUrl: 'not a url' }]) {
        const { post, put, base } = await fixture(t, options);
        assert.equal((await post(secret)).status, 201);
        assert.equal((await put(secret.id)).status, 201);
        for (const path of ['/admin', '/admin/login', `/admin/drawings/3ds/${secret.id}.png`]) {
            const response = await fetch(`${base}${path}`, { redirect: 'manual' });
            assert.equal(response.status, 503, path);
            const body = await response.text();
            assert.match(body, /not configured/);
            assert.doesNotMatch(body, /Secret Tour/);
        }
        assert.equal((await fetch(`${base}/admin/delete`, { method: 'POST' })).status, 503);
    }
});

test('every admin page links the pinned halfmoon stylesheet, and the CSP allows exactly that file', async t => {
    const href = 'https://cdn.jsdelivr.net/npm/halfmoon@2.0.2/css/halfmoon.min.css';
    const integrity = 'sha384-Bt0PtZJL5yeBw7U6csMk6IfpylhusPj+U0rgP3I6bC2dxEP8c14sI8ElG/ydLier';
    const { post, base, get } = await adminFixture(t);
    assert.equal((await post()).status, 201);
    const { session } = await login(base);
    const denied = await login(base, { resourceAccess: { account: { roles: ['manage-users'] } } });
    const unconfigured = await fixture(t);
    const pages = [await get('/admin', session), await get('/admin'), denied.callback, await fetch(`${unconfigured.base}/admin`)];
    for (const response of pages) {
        const html = await response.text();
        const nonce = /<script nonce="([^"]+)">/.exec(html)[1];
        assert.equal([...html.matchAll(/<link [^>]*>/g)].length, 1);
        assert.match(html, new RegExp(`<link rel="stylesheet" href="${href.replace(/[./]/g, '\\$&')}" integrity="${integrity.replace(/[+/]/g, '\\$&')}" crossorigin="anonymous">`));
        assert.equal([...html.matchAll(/<script/g)].length, 1);
        // Styles stay 'unsafe-inline' (the duration bars set their widths inline); scripts need the page's nonce.
        assert.equal(response.headers.get('content-security-policy'),
            `default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline' ${href}; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
        assert.equal(response.headers.get('referrer-policy'), 'same-origin');
    }
    assert.equal(denied.callback.status, 403);
});

test('anonymous users and non-admins see a login button or "not authorised", never a rating or a drawing', async t => {
    let clock = nowSeconds * 1000;
    const { post, put, base, get, remove } = await adminFixture(t, { now: () => clock });
    assert.equal((await post(secret)).status, 201);
    assert.equal((await put(secret.id)).status, 201);
    const other = await adminFixture(t, { sessionSecret: 'another-test-only-session-secret-0123456789' });
    const foreign = (await login(other.base)).session;
    assert.ok(foreign);
    const expectAnonymous = async session => {
        const page = await get('/admin', session);
        assert.equal(page.status, 200);
        const html = await page.text();
        assert.match(html, /href="\/admin\/login"/);
        assert.doesNotMatch(html, /Secret Tour|secret-1|csrf/);
        const drawing = await get(`/admin/drawings/3ds/${secret.id}.png`, session);
        assert.equal(drawing.status, 403);
        assert.notEqual(drawing.headers.get('content-type'), 'image/png');
        const deleted = await remove(session, { platform: '3ds', id: secret.id, what: 'rating', csrf: 'x' });
        assert.equal(deleted.status, 403);
        assert.equal((await remove(session, { platform: '3ds', id: secret.id, what: 'drawing', csrf: 'x' })).status, 403);
    };
    await expectAnonymous(null);
    await expectAnonymous('ratings_session=garbage');
    await expectAnonymous(foreign);
    for (const resourceAccess of [{ 'realm-management': { roles: ['view-users'] } }, undefined, { account: { roles: ['manage-users'] } }, { 'realm-management': { roles: 'manage-users' } }]) {
        const { callback, session } = await login(base, { resourceAccess });
        assert.equal(callback.status, 403, JSON.stringify(resourceAccess));
        const html = await callback.text();
        assert.match(html, /Not authorised/);
        assert.doesNotMatch(html, /Secret Tour/);
        assert.equal(session, null);
        assert.match(cookieOf(callback, 'ratings_session'), /Max-Age=0/);
    }
    // An admin session expires after 12 hours.
    const { session } = await login(base);
    assert.match(await (await get('/admin', session)).text(), /Secret Tour/);
    clock += 12 * 3600 * 1000 + 1000;
    await expectAnonymous(session);
    assert.equal((await post(secret, await token())).status, 401, 'the console token expired meanwhile');
    clock = nowSeconds * 1000;
    assert.equal((await post(secret)).status, 200, 'nothing was deleted');
});

test('the admin login uses PKCE, state and nonce, and verifies the id_token and the access token', async t => {
    const { base, get } = await adminFixture(t);
    const ok = await login(base);
    assert.equal(ok.location.origin + ok.location.pathname, `${issuer}/protocol/openid-connect/auth`);
    const query = ok.location.searchParams;
    assert.equal(query.get('client_id'), adminClient.oidcClientId);
    assert.equal(query.get('redirect_uri'), 'https://ratings.test/admin/callback');
    assert.equal(query.get('response_type'), 'code');
    assert.equal(query.get('scope'), 'openid');
    assert.equal(query.get('code_challenge_method'), 'S256');
    for (const name of ['state', 'nonce', 'code_challenge']) assert.match(query.get(name), /^[A-Za-z0-9_-]{43}$/, name);
    assert.match(cookieOf(ok.start, 'ratings_login'), /; Path=\/admin; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/);
    assert.equal(ok.callback.status, 302);
    assert.equal(ok.callback.headers.get('location'), '/admin');
    assert.match(cookieOf(ok.callback, 'ratings_session'), /; Path=\/admin; Max-Age=43200; HttpOnly; SameSite=Lax; Secure$/);
    assert.match(cookieOf(ok.callback, 'ratings_login'), /^ratings_login=; .*Max-Age=0/);
    assert.match(await (await get('/admin', ok.session)).text(), /test-admin/);
    const request = tokenRequests.at(-1);
    assert.equal(request.redirect_uri, 'https://ratings.test/admin/callback');
    assert.match(request.code_verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.match((await get('/admin/login?prompt=login')).headers.get('location'), /[?&]prompt=login/);

    // A callback without its login cookie, with another state, or a cancelled login.
    const fresh = await get('/admin/login');
    const state = new URL(fresh.headers.get('location')).searchParams.get('state');
    const transaction = `ratings_login=${cookieValue(fresh, 'ratings_login')}`;
    for (const [path, cookie] of [[`/admin/callback?code=x&state=${state}`, null], ['/admin/callback?code=x&state=other', transaction],
        [`/admin/callback?error=access_denied&state=${state}`, transaction], [`/admin/callback?state=${state}`, transaction]]) {
        const response = await get(path, cookie);
        assert.equal(response.status, 400, path);
        assert.equal(cookieValue(response, 'ratings_session'), undefined);
    }
    // Tokens that must not log in.
    const wrongKey = await generateKeyPair('RS256');
    for (const grant of [{ nonce: 'another-nonce' }, { key: wrongKey.privateKey }, { audience: 'another-client' }, { issuer: 'https://wrong.example/realms/test' },
        { azp: 'another-client' }]) {
        const { callback, session } = await login(base, grant);
        assert.equal(callback.status, 401, JSON.stringify(Object.keys(grant)));
        assert.equal(session, null);
    }
    // A wrong PKCE verifier: the realm refuses the code.
    const { callback, session } = await login(base, { challenge: 'not-the-challenge' });
    assert.equal(callback.status, 502);
    assert.equal(session, null);

    const logout = await get('/admin/logout', ok.session);
    assert.equal(logout.status, 302);
    assert.match(cookieOf(logout, 'ratings_session'), /^ratings_session=; .*Max-Age=0/);

    const plain = await adminFixture(t, { appBaseUrl: 'http://localhost:3023' });
    const local = await login(plain.base);
    assert.equal(local.location.searchParams.get('redirect_uri'), 'http://localhost:3023/admin/callback');
    assert.doesNotMatch(cookieOf(local.callback, 'ratings_session'), /Secure/);
});

test('the admin listing filters by shop server, event, platform and tour, sorted by the tour\'s start from the shop, coloured', async t => {
    let clock = nowSeconds * 1000 - 600000;
    const { post, put, get, base } = await adminFixture(t, { now: () => clock });
    const hamburg = 'tickets.hamburg.ccc.de/hackertours/40c3';
    const rate = async (rating, client = 'console-3ds') => assert.equal((await post({ ...valid, ...rating }, await token(client))).status, 201, rating.id);
    await rate({ id: 'legacy', event: '39c3', item_id: 5, tour: '<b>Legacy</b> Tour', time: nowSeconds - 400 * 86400 });
    clock += 60000;
    await rate({ id: 'local', scope: '127.0.0.1:8345/hackertours/40c3', item_id: 17, tour: 'Local Tour' }, 'console-gba');
    clock += 60000;
    await rate({ id: 'a1', scope: hamburg, item_id: 17, tour: 'Tour Alpha', content: 5, guide: 4, duration: 'perfect', time: nowSeconds - 3600 });
    await rate({ id: 'a2', scope: hamburg, item_id: 17, tour: 'Tour Alpha', content: 3, guide: 2, duration: 'too_long', time: nowSeconds,
        game_title_id: '4D5307E6', game_name: 'Halo 3', game_type: 'disc', lang: 'en' }, 'console-xbox');
    // 23:20 UTC is already the next day in Berlin.
    await rate({ id: 'a3', scope: hamburg, item_id: 17, tour: 'Tour Alpha', content: null, guide: 1, duration: null, time: nowSeconds + 4 * 3600 }, 'console-xbox');
    await rate({ id: 'b1', scope: hamburg, item_id: 18, tour: 'Tour Beta', content: 2, time: nowSeconds }, 'console-switch');
    assert.equal((await put('a1')).status, 201);
    const { session } = await login(base);
    const html = async query => {
        const response = await get(`/admin${query}`, session);
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
        // same-origin: browsers then send the page's Origin with its forms (no-referrer made it "null", and every
        // edit was refused as cross-site).
        assert.equal(response.headers.get('referrer-policy'), 'same-origin');
        assert.equal(response.headers.get('cache-control'), 'no-store');
        return response.text();
    };
    const count = page => Number(/<p class="muted">(\d+) ratings · times in Europe\/Berlin/.exec(page)[1]);
    // A rating's row: tour start, tour, submitted, content, guide, duration.
    const rows = page => [...page.matchAll(/<tr data-detail="d\d+"[^>]*>(.*?)<\/tr>/g)].map(match => [...match[1].matchAll(/<td[^>]*>(.*?)<\/td>/g)]
        .map(cell => cell[1].replace(/<[^>]*>/g, '').trim()).join(' | '));
    const detail = (page, id) => [...page.matchAll(/<tr class="detail" id="d\d+" hidden><td colspan="6">(.*?)<\/dl><\/td><\/tr>/g)]
        .map(match => match[1]).find(html => html.includes(`<span class="muted">${id}</span></dd>`));

    // Without filters: the newest shop server and its newest event, by the tour's start (from the shop), then the submit time.
    const page = await html('');
    assert.match(page, /<option value="tickets.hamburg.ccc.de" selected>tickets.hamburg.ccc.de \(4\)<\/option>/);
    assert.match(page, /<option value="127.0.0.1:8345">127.0.0.1:8345 \(1\)<\/option>/);
    assert.match(page, /<option value="">legacy \(no scope\) \(1\)<\/option>/);
    assert.match(page, /<option value="hackertours\/40c3" selected>/);
    assert.equal(count(page), 4);
    // a3 was rated after midnight in Berlin: still the tour of the 25th, the latest start before it. Tour 18 is not in the shop.
    assert.deepEqual(rows(page), [
        '25.10.2026, 18:00 | Tour Alpha #17 | 25.10.2026, 19:20 | 5 | 4 | perfect',
        '25.10.2026, 18:00 | Tour Alpha #17 | 25.10.2026, 20:20 | 3 | 2 | too long',
        '25.10.2026, 18:00 | Tour Alpha #17 | 26.10.2026, 00:20 | skipped | 1 | skipped',
        '– | Tour Beta #18 | 25.10.2026, 20:20 | 2 | 4 | perfect',
    ]);
    // The ratings are coloured from red (1, way too short or long) over yellow (3, too short or long) to green (5, perfect).
    assert.match(page, /<span class="rate" style="--hue:120">5<\/span><\/td><td class="num"><span class="rate" style="--hue:90">4<\/span><\/td><td class="nowrap"><span class="rate" style="--hue:120">perfect<\/span>/);
    assert.match(page, /<span class="rate" style="--hue:60">too long<\/span>/);
    assert.match(page, /<span class="rate" style="--hue:0">1<\/span>/);
    // A rating's details: platform, game, drawing, submit and receive time in Berlin, language, build, shop and delete form.
    const a2 = detail(page, 'a2');
    assert.match(a2, /<dt>Platform<\/dt><dd>Xbox 360 <span class="muted">a2<\/span><\/dd>/);
    assert.match(a2, /<dt>Favourite game<\/dt><dd>Halo 3 <span class="muted">4D5307E6 · disc<\/span><\/dd>/);
    assert.match(a2, /<dt>Submitted<\/dt><dd>25\.10\.2026, 20:20:00<\/dd><dt>Received<\/dt><dd>25\.10\.2026, 20:12:00<\/dd><dt>Language<\/dt><dd>en<\/dd><dt>Build<\/dt><dd>1\.4\.0-3-gabcdef<\/dd>/);
    const a1 = detail(page, 'a1');
    assert.match(a1, /<img src="\/admin\/drawings\/3ds\/a1\.png" alt="Drawing" loading="lazy"><\/a><span class="muted">25\.10\.2026, 20:12:00<\/span>/);
    assert.match(a1, /value="drawing">Delete only the drawing/);
    assert.doesNotMatch(a2, /<img|Delete only the drawing/);
    // Only the shop of a scope by an https name is read, never the local one.
    assert.ok(shopRequests.length && shopRequests.every(url => url.startsWith('https://tickets.hamburg.ccc.de/')), shopRequests.join(' '));

    // Sorting: a heading adds its column, a second click turns it around, the × removes it; the order is kept by the filters.
    const sorted = await html('?sort=-content,tour');
    assert.deepEqual(rows(sorted).map(row => row.split(' | ').slice(1, 4).join(' | ')),
        ['Tour Alpha #17 | 25.10.2026, 19:20 | 5', 'Tour Alpha #17 | 25.10.2026, 20:20 | 3', 'Tour Beta #18 | 25.10.2026, 20:20 | 2', 'Tour Alpha #17 | 26.10.2026, 00:20 | skipped']);
    assert.match(sorted, /<th class="sorted"><a class="sort" href="[^"]*sort=content%2Ctour">Content ▼<\/a> <span class="badge text-bg-primary" title="Sort position">1<\/span><a class="unsort" href="[^"]*sort=tour"/);
    assert.match(sorted, /<th><a class="sort" href="[^"]*sort=-content%2Ctour%2Cduration">Duration<\/a><\/th>/);
    assert.match(sorted, /<input type="hidden" name="sort" value="-content,tour">/);
    assert.deepEqual(rows(await html('?sort=-start,submitted')).map(row => row.split(' | ')[2]), ['25.10.2026, 19:20', '25.10.2026, 20:20', '26.10.2026, 00:20', '25.10.2026, 20:20'],
        'unknown starts stay last');
    assert.equal(rows(await html('?sort=bogus,,-')).length, 4);

    const section = page => rows(page).map(row => row.split(' | ')[1]);
    assert.deepEqual(section(await html('?server=127.0.0.1%3A8345')), ['Local Tour #17']);
    const legacy = await html('?server=&event=hackertours%2F40c3');
    assert.match(legacy, /<option value="" selected>legacy/);
    assert.match(legacy, /<option value="hackertours\/39c3" selected>/, 'an event of another server falls back to the server\'s newest');
    assert.match(legacy, /&lt;b&gt;Legacy&lt;\/b&gt; Tour/);
    assert.doesNotMatch(legacy, /<b>Legacy/);
    assert.equal(count(await html('?server=*&event=*')), 6);
    assert.equal(count(await html('?server=*&event=hackertours%2F40c3')), 5);
    assert.equal(count(await html('?platform=xbox')), 2);
    assert.equal(count(await html('?platform=gba')), 0);
    const beta = await html('?tour=18');
    assert.equal(count(beta), 1);
    assert.match(beta, /<option value="18" selected>#18 Tour Beta \(1\)<\/option>/);
    assert.equal(count(await html('?tour=99')), 4, 'an unknown tour shows all');
    assert.equal(count(await html('?server=unknown.example')), 4, 'an unknown server shows the newest');
});

test('the admin listing pages through a few thousand ratings', async t => {
    // Faster than the API: the ratings are written straight into the service's database file.
    const directory = mkdtempSync(`.test-data-${process.pid}-`);
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const databasePath = `${directory}/ratings.sqlite`;
    const first = await adminFixture(t, { databasePath, drawingsPath: `${directory}/drawings` });
    assert.equal((await first.post({ ...valid, id: 'seed', scope: 'tickets.example/hackertours/40c3' })).status, 201);
    const db = new DatabaseSync(databasePath);
    const statement = db.prepare(`INSERT INTO ratings (platform, id, time, session, organizer, event, scope, item_id, tour, lang, content, guide, duration, build, receivedAt)
        VALUES ('switch', ?, ?, NULL, 'hackertours', '40c3', 'tickets.example/hackertours/40c3', ?, ?, 'de', ?, ?, 'perfect', 'b', ?)`);
    db.exec('BEGIN');
    for (let index = 0; index < 3000; index++) statement.run(`r${index}`, nowSeconds + index * 60, index % 7, `Tour ${index % 7}`, 1 + index % 5, 1 + index % 3, nowSeconds);
    db.exec('COMMIT');
    db.close();
    const adminSession = (await login(first.base)).session;
    const started = Date.now();
    const page = await (await first.get('/admin', adminSession)).text();
    assert.ok(Date.now() - started < 5000);
    assert.match(page, /Page 1 of 31 · ratings 1–100 of 3001/);
    assert.equal((page.match(/<tr data-detail=/g) || []).length, 100);
    const last = await (await first.get('/admin?page=31', adminSession)).text();
    assert.match(last, /Page 31 of 31 · ratings 3001–3001 of 3001/);
    assert.match(await (await first.get('/admin?page=999', adminSession)).text(), /Page 31 of 31/);
    // The pager keeps the filters and the order.
    assert.match(page, /href="\/admin\?server=tickets\.example&amp;event=hackertours%2F40c3&amp;platform=\*&amp;tour=\*&amp;sort=start&amp;page=2"/);
});

test('the admin drawing route serves a rating\'s PNG to admins only', async t => {
    const { post, put, base, get } = await adminFixture(t);
    assert.equal((await post()).status, 201);
    assert.equal((await put(valid.id, png(7, 7))).status, 201);
    const { session } = await login(base);
    const response = await get(`/admin/drawings/3ds/${valid.id}.png`, session);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png(7, 7));
    for (const path of [`/admin/drawings/xbox/${valid.id}.png`, '/admin/drawings/3ds/unknown.png', `/admin/drawings/evil/${valid.id}.png`,
        '/admin/drawings/3ds/..%2Fratings.png', '/admin/drawings/3ds/%ZZ.png']) {
        assert.equal((await get(path, session)).status, 404, path);
    }
});

test('admins delete a rating with its drawing, or only the drawing, with a CSRF token', async t => {
    const directory = mkdtempSync(`.test-data-${process.pid}-`);
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const databasePath = `${directory}/ratings.sqlite`;
    const { post, put, base, get, remove, drawingsPath } = await adminFixture(t, { databasePath, drawingsPath: `${directory}/drawings` });
    for (const id of ['keep', 'drawing-only', 'gone']) {
        assert.equal((await post({ ...valid, id })).status, 201);
        assert.equal((await put(id)).status, 201);
    }
    const { session } = await login(base);
    const other = (await login(base)).session;
    const page = await (await get('/admin?platform=3ds', session)).text();
    const csrf = csrfOf(page);
    assert.match(csrf, /^[A-Za-z0-9_-]{43}$/);
    const otherCsrf = csrfOf(await (await get('/admin', other)).text());
    assert.notEqual(otherCsrf, csrf);
    const form = { platform: '3ds', id: 'gone', what: 'rating', back: 'platform=3ds&page=1&evil=x' };
    for (const [changes, headers] of [[{}, {}], [{ csrf: 'wrong' }, {}], [{ csrf: otherCsrf }, {}], [{ csrf }, { Origin: 'https://evil.example' }],
        [{ csrf }, { 'Sec-Fetch-Site': 'cross-site' }]]) {
        assert.equal((await remove(session, { ...form, ...changes }, headers)).status, 403, JSON.stringify({ changes, headers }));
    }
    assert.equal((await remove(session, { ...form, csrf }, { 'Content-Type': 'text/plain' })).status, 400);
    assert.equal((await remove(session, { ...form, csrf, what: 'everything' })).status, 400);
    assert.equal((await remove(session, { ...form, csrf, id: '../x' })).status, 400);
    assert.equal((await remove(session, { ...form, csrf, id: 'unknown' })).status, 404);
    assert.deepEqual(readdirSync(drawingsPath).sort(), ['3ds-drawing-only.png', '3ds-gone.png', '3ds-keep.png']);

    const onlyDrawing = await remove(session, { ...form, id: 'drawing-only', what: 'drawing', csrf }, { Origin: 'https://ratings.test', 'Sec-Fetch-Site': 'same-origin' });
    assert.equal(onlyDrawing.status, 303);
    assert.equal(onlyDrawing.headers.get('location'), '/admin?platform=3ds&page=1');
    const deleted = await remove(session, { ...form, csrf });
    assert.equal(deleted.status, 303);
    assert.deepEqual(readdirSync(drawingsPath).sort(), ['3ds-keep.png']);
    const db = new DatabaseSync(databasePath, { readOnly: true });
    t.after(() => db.close());
    assert.deepEqual(db.prepare('SELECT id, drawingAt FROM ratings ORDER BY id').all().map(row => ({ ...row })),
        [{ id: 'drawing-only', drawingAt: null }, { id: 'keep', drawingAt: nowSeconds }]);
    const after = await (await get('/admin?platform=3ds', session)).text();
    assert.doesNotMatch(after, />gone</);
    assert.doesNotMatch(/<dd>Nintendo 3DS <span class="muted">drawing-only<\/span>.*?<\/dl>/.exec(after)[0], /<img/);
    assert.equal((await get('/admin/drawings/3ds/drawing-only.png', session)).status, 404);
    assert.equal((await get('/admin/drawings/3ds/keep.png', session)).status, 200);
});

test('tour start times come from the shop: series dates, single-event days and times, Berlin time', async () => {
    assert.equal(berlinTime(2026, 12, 27, 16, 30), Date.UTC(2026, 11, 27, 15, 30) / 1000);
    assert.equal(berlinTime(2026, 7, 1, 9, 5), Date.UTC(2026, 6, 1, 7, 5) / 1000);
    assert.equal(parseDateRange('Sun, Dec. 27, 2026 16:30 – 19:00'), berlinTime(2026, 12, 27, 16, 30));
    assert.equal(parseDateRange('Tuesday, Sept. 1, 2026 9:05'), berlinTime(2026, 9, 1, 9, 5));
    assert.equal(parseDateRange('Dec. 27 – 30, 2026'), null);
    const single = singleEventStarts({ items_by_category: [
        { name: null, description: '', items: [{ id: 32, name: 'Donation' }] },
        { name: 'Day 1', description: '<p>Tours on Day 1 (27.12.2026)</p>', items: [{ id: 1, name: 'Day 1: 11:30 – European XFEL' }, { id: 2, name: 'Day 1: Free walk' }] },
        { name: 'Day 2', description: '<p>No date</p>', items: [{ id: 3, name: 'Day 2: 10:00 – Tour' }] },
    ] });
    assert.deepEqual([...single], [[1, [berlinTime(2026, 12, 27, 11, 30)]]]);
    assert.equal(scopeBase('tickets.hamburg.ccc.de/hackertours/40c3'), 'https://tickets.hamburg.ccc.de/hackertours/40c3');
    for (const scope of ['127.0.0.1:8345/hackertours/40c3', 'localhost/a/b', 'shop.local/a/b', 'tickets.example:8443/a/b', '10.0.0.1/a/b']) assert.equal(scopeBase(scope), null, scope);

    let clock = 0, calls = 0;
    const times = createTourTimes({ now: () => clock, fetch: async url => { calls++; return shopFetch(url); } });
    const starts = await times.startsOf('tickets.hamburg.ccc.de/hackertours/40c3');
    const [first, second] = [berlinTime(2026, 10, 25, 18, 0), berlinTime(2026, 10, 26, 18, 0)];
    assert.deepEqual(starts.get(17), [first, second]);
    assert.equal(times.startOf(starts, { item_id: 17, time: second + 3600 }), second);
    assert.equal(times.startOf(starts, { item_id: 17, time: second - 3600 }), first);
    assert.equal(times.startOf(starts, { item_id: 17, time: second - 600 }), second, 'a console clock a little ahead');
    assert.equal(times.startOf(starts, { item_id: 17, time: first - 86400 }), first);
    assert.equal(times.startOf(starts, { item_id: 99, time: first }), null);
    await times.startsOf('tickets.hamburg.ccc.de/hackertours/40c3');
    assert.equal(calls, 3, 'cached');
    clock += 16 * 60 * 1000;
    await times.startsOf('tickets.hamburg.ccc.de/hackertours/40c3');
    assert.equal(calls, 6, 'read again after 15 minutes');
    assert.deepEqual([...await times.startsOf('tickets.unknown.example/a/b')], []);
});
