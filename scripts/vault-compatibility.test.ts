import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { StorageService } from '../src/services/storage';
import { handleAuthenticatedRoute } from '../src/router-authenticated';
import { handlePublicUploadAttachment } from '../src/handlers/attachments';
import { cipherToResponse } from '../src/handlers/ciphers';
import { ensureUserRevisionSchema } from '../src/services/storage-schema';
import { getRevisionMs, updateRevisionDate } from '../src/services/storage-revision-repo';
import { bytesToBase64, encryptBw, decryptStr } from '../webapp/src/lib/crypto';
import { decryptSingleCipher } from '../webapp/src/lib/decrypt-cipher';
import { updateCipher, buildCipherImportPayload, repairCipherKeyMismatches } from '../webapp/src/lib/api/vault';
import { isCurrentRevision } from '../webapp/src/lib/api/vault-sync';
import { importCipherToDraft } from '../webapp/src/lib/app-support';
import { draftFromCipher } from '../webapp/src/components/vault/vault-page-helpers';
import { t as translate } from '../webapp/src/lib/i18n';

const owner = '00000000-0000-4000-8000-000000000001';
const otherOwner = '00000000-0000-4000-8000-000000000002';
const id = '00000000-0000-4000-8000-000000000003';
const otherId = '00000000-0000-4000-8000-000000000004';
const attachmentId = '00000000-0000-4000-8000-000000000005';
const revision = '2026-10-04T00:00:00.000Z';
const enc = new Uint8Array(32).fill(1);
const mac = new Uint8Array(32).fill(2);
const session: any = { symEncKey: bytesToBase64(enc), symMacKey: bytesToBase64(mac) };
const encrypt = (value: string) => encryptBw(new TextEncoder().encode(value), enc, mac);

async function fixture(ctx: TestContext) {
  // Execute production SQL in a fresh in-memory SQLite database. Only the D1
  // result wrapper and unrelated audit/notification integrations are substituted.
  const sqlite = new DatabaseSync(':memory:');
  ctx.after(async () => { await new Promise((resolve) => setImmediate(resolve)); sqlite.close(); });
  sqlite.exec(`
    CREATE TABLE ciphers(id TEXT PRIMARY KEY, user_id TEXT, type INTEGER,
      folder_id TEXT, name TEXT, notes TEXT, favorite INTEGER, data TEXT,
      reprompt INTEGER, key TEXT, created_at TEXT, updated_at TEXT,
      archived_at TEXT, deleted_at TEXT);
    CREATE TABLE attachments(id TEXT PRIMARY KEY, cipher_id TEXT,
      file_name TEXT, size INTEGER, size_name TEXT, key TEXT);
    CREATE TABLE folders(id TEXT PRIMARY KEY, user_id TEXT, name TEXT,
      created_at TEXT, updated_at TEXT);
    CREATE TABLE devices(user_id TEXT, push_token TEXT);
    CREATE TABLE user_revisions(user_id TEXT PRIMARY KEY, revision_date TEXT NOT NULL,
      revision_ms INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE folders(id TEXT PRIMARY KEY, user_id TEXT, name TEXT,
      created_at TEXT, updated_at TEXT);
  `);
  // One counter per executed statement/batch: a D1 round trip is a run(), all(),
  // first() or batch() call. Statements handed to batch() are prepared here but
  // only executed inside the batch, so they count once.
  const stats = { runs: 0, alls: 0, firsts: 0, batches: 0, pushLookups: 0 };
  // The notification hub resolves push targets with its own device lookup; it
  // is fan-out work, not part of the vault write path being measured here.
  const isPushDeviceLookup = (sql: string) => /FROM\s+devices/i.test(sql);
  const countStatement = (kind: 'runs' | 'alls' | 'firsts', sql: string) => {
    if (isPushDeviceLookup(sql)) stats.pushLookups += 1;
    else stats[kind] += 1;
  };
  const roundTrips = () => stats.runs + stats.alls + stats.firsts + stats.batches;
  const execute = (sql: string, values: any[]) => {
    const statement = sqlite.prepare(sql);
    if (/^\s*(select|with|pragma)/i.test(sql)) {
      return { kind: 'rows' as const, rows: statement.all(...values) };
    }
    const result = statement.run(...values);
    return { kind: 'run' as const, changes: Number(result.changes) };
  };
  const db: any = {
    batch: (statements: { run(): Promise<unknown> }[]) => Promise.all(statements.map((statement) => statement.run())),
    prepare(sql: string) {
      let values: any[] = [];
      const statement = {
        sql,
        get values() { return values; },
        bind(...bound: any[]) { values = bound; return statement; },
        async run() { countStatement('runs', sql); return { success: true, meta: { changes: (execute(sql, values) as any).changes ?? 0 } }; },
        async all() { countStatement('alls', sql); return { success: true, results: (execute(sql, values) as any).rows ?? [] }; },
        async first() { countStatement('firsts', sql); const out = execute(sql, values); return (out as any).rows?.[0] ?? null; },
      };
      return statement;
    },
    // Mirrors D1: statements run sequentially inside one transaction and any
    // failure rolls the whole batch back.
    async batch(statements: any[]) {
      stats.batches += 1;
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => {
          const out = execute(statement.sql, statement.values);
          return out.kind === 'rows'
            ? { success: true, results: out.rows, meta: { changes: 0 } }
            : { success: true, results: [], meta: { changes: out.changes } };
        });
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  ctx.mock.method(StorageService.prototype, 'updateRevisionDate', async () => revision);
  ctx.mock.method(StorageService.prototype, 'createAuditLog', async () => {});
  ctx.mock.method(StorageService.prototype, 'getConfigValue', async () => null);
  ctx.mock.method(StorageService.prototype, 'pruneAuditLogs', async () => {});
  const deletedBlobs: string[] = [];
  const notifications: any[] = [];
  const env: any = {
    DB: db,
    ATTACHMENTS: { delete: async (key: string) => { deletedBlobs.push(key); } },
    NOTIFICATIONS_HUB: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async (_url: string, init: RequestInit) => { notifications.push(JSON.parse(init.body as string)); return new Response(null, { status: 204 }); } }),
    },
  };
  const storage = new StorageService(db);
  const base: any = {
    id, userId: owner, type: 1, name: await encrypt('Initial title'),
    notes: await encrypt('Notes'), favorite: false, folderId: null, key: null,
    login: { username: await encrypt('Username'), password: await encrypt('Password') },
    createdAt: revision, updatedAt: revision, deletedAt: null,
  };
  await storage.saveCipher(base);
  await storage.saveCipher({ ...base, id: otherId, userId: otherOwner });
  const route = async (path: string, method: string, body?: unknown, headers: Record<string, string> = {}) => {
    const request = new Request(`https://vault.example.test${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const response = await handleAuthenticatedRoute(request, env, owner, { id: owner } as any, path, method);
    assert.ok(response, `${method} ${path} must be handled`);
    return response;
  };
  const attachment = { id: attachmentId, cipherId: id, fileName: await encrypt('file.txt'), key: null, size: 7, sizeName: '7 B' };
  return { storage, base, env, sqlite, route, deletedBlobs, notifications, attachment, stats, roundTrips };
}

test('whole-second SDK saves accept the current second and reject stale or fractional revisions', async (ctx) => {
  const f = await fixture(ctx);
  await f.storage.saveCipher({ ...f.base, updatedAt: '2026-10-04T00:00:00.456Z' });
  const path = `/api/ciphers/${id}`;
  const name = await encrypt('Changed');
  for (const lastKnownRevisionDate of ['2026-10-03T23:59:59Z', revision]) {
    assert.equal((await f.route(path, 'PUT', { name, lastKnownRevisionDate })).status, 400);
  }
  assert.equal((await f.route(path, 'PUT', { name, lastKnownRevisionDate: '2026-10-04T00:00:00Z' })).status, 200);
});

test('cipher writes normalize blank optional passkey metadata without accepting plaintext', async (ctx) => {
  const f = await fixture(ctx);
  const credential = { creationDate: revision } as Record<string, unknown>;
  for (const key of ['credentialId', 'keyType', 'keyAlgorithm', 'keyCurve', 'keyValue', 'rpId', 'counter', 'discoverable']) {
    credential[key] = await encrypt(key);
  }
  const body = { name: f.base.name, type: 1, login: { fido2Credentials: [{
    ...credential, userHandle: '', userName: ' ', rpName: '', userDisplayName: await encrypt('Display name'),
  }] } };
  const response = await f.route(`/api/ciphers/${id}`, 'PUT', body);
  assert.equal(response.status, 200);
  const expected = { ...body.login.fido2Credentials[0], userHandle: null, userName: null, rpName: null };
  assert.deepEqual((await response.json() as any).login.fido2Credentials, [expected]);
  assert.deepEqual((await f.storage.getCipherForUser(id, owner))?.login?.fido2Credentials, [expected]);

  const created = await f.route('/api/ciphers', 'POST', body);
  assert.equal(created.status, 200);
  assert.deepEqual((await created.json() as any).login.fido2Credentials, [expected]);
  const imported = await f.route('/api/ciphers/import', 'POST', { ciphers: [body] });
  assert.equal(imported.status, 200);
  const ciphers = await f.storage.getAllCiphers(owner);
  assert.equal(ciphers.length, 3);
  assert.ok(ciphers.every((cipher) => cipher.login?.fido2Credentials?.[0].rpName === null));

  for (const [key, value] of [['rpName', 'example.test'], ['discoverable', true], ['keyValue', '']] as const) {
    const rejected = await f.route(`/api/ciphers/${id}`, 'PUT', {
      ...body, login: { fido2Credentials: [{ ...credential, [key]: value }] },
    });
    assert.equal(rejected.status, 400);
    assert.match(await rejected.text(), new RegExp(`FIDO2 credential ${key} must be an encrypted string`));
  }
});

test('sync canonicalizes stored login aliases and reports passkey-only two-step verification across cache hits', async (ctx) => {
  const f = await fixture(ctx);
  const uri = await encrypt('https://example.test');
  const checksum = await encrypt('checksum');
  const login = { Username: f.base.login.username, Uris: [{ Uri: uri, UriChecksum: checksum, Match: 3, extra: 1 }] };
  await f.storage.saveCipher({ ...f.base, Login: login, login: { ...login, username: null } as any });

  const user = { id: owner, email: 'owner@example.test', status: 'active' } as any;
  ctx.mock.method(StorageService.prototype, 'getUserById', async () => user);
  ctx.mock.method(StorageService.prototype, 'getRevisionDate', async () => revision);
  ctx.mock.method(StorageService.prototype, 'getAccountPasskeyCredentialsByUserId', async () => []);
  let count = 0;
  const countPasskeys: StorageService['countAccountPasskeyCredentialsByUserId'] = async (userId, purpose) => {
    assert.equal(userId, owner);
    assert.equal(purpose, 'twoFactor');
    return count;
  };
  ctx.mock.method(StorageService.prototype, 'countAccountPasskeyCredentialsByUserId', countPasskeys);
  const cache = new Map<string, Response>();
  const previousCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    match: async (request: Request) => cache.get(request.url)?.clone(),
    put: async (request: Request, response: Response) => { cache.set(request.url, response); },
  } } });
  ctx.after(() => {
    if (previousCaches) Object.defineProperty(globalThis, 'caches', previousCaches);
    else Reflect.deleteProperty(globalThis, 'caches');
  });
  const sync = async () => {
    const request = new Request('https://vault.example.test/api/sync?excludeDomains=true&excludeSends=true');
    const response = await handleAuthenticatedRoute(request, f.env, owner, user, '/api/sync', 'GET');
    assert.equal(response?.status, 200);
    return await response!.json() as any;
  };

  const initial = await sync();
  assert.equal(initial.profile.twoFactorEnabled, false);
  assert.equal(Object.hasOwn(initial.ciphers[0], 'Login'), false);
  assert.deepEqual(initial.ciphers[0].login, {
    username: null, uris: [{ uri, uriChecksum: checksum, match: 3, extra: 1 }], fido2Credentials: null,
  });
  count = 1;
  assert.equal((await sync()).profile.twoFactorEnabled, true);
  assert.equal((await (await f.route('/api/accounts/profile', 'GET')).json() as any).twoFactorEnabled, true);
  count = 0;
  assert.equal((await sync()).profile.twoFactorEnabled, false);
  assert.equal(cache.size, 2);
});

test('direct attachment upload preserves the revision from metadata creation for a subsequent cipher save', async (ctx) => {
  const f = await fixture(ctx);
  f.env.JWT_SECRET = 'synthetic-attachment-test-secret-for-signing';
  f.env.ATTACHMENTS.get = async () => null;
  let uploaded = '';
  f.env.ATTACHMENTS.put = async (_path: string, body: ReadableStream) => { uploaded = await new Response(body).text(); };
  const path = `/api/ciphers/${id}`;
  const created = await f.route(`${path}/attachment/v2`, 'POST', { fileName: f.attachment.fileName, key: await encrypt('key'), fileSize: 7 });
  assert.equal(created.status, 200);
  const metadata = await created.json() as any;
  const lastKnownRevisionDate = metadata.cipherResponse.revisionDate;
  await new Promise((resolve) => setTimeout(resolve, 10));
  const upload = await handlePublicUploadAttachment(new Request(metadata.url, {
    method: 'PUT', body: 'payload', headers: { 'Content-Length': '7' },
  }), f.env, id, metadata.attachmentId);
  assert.equal(upload.status, 201);
  assert.equal(uploaded, 'payload');
  assert.equal((await f.storage.getCipherForUser(id, owner))?.updatedAt, lastKnownRevisionDate);
  assert.equal((await f.route(path, 'PUT', { name: await encrypt('Changed'), lastKnownRevisionDate })).status, 200);
  assert.equal((await f.route(path, 'PUT', { name: await encrypt('Stale'), lastKnownRevisionDate })).status, 400);
});

for (const method of ['PUT', 'POST']) {
  test(`${method} bulk soft delete and restore retain ownership and return restored items`, async (ctx) => {
    const f = await fixture(ctx);
    await f.storage.saveAttachment(f.attachment);
    const ids = [id, otherId, id, '00000000-0000-4000-8000-000000000099'];
    assert.equal((await f.route('/api/ciphers/delete', method, { ids })).status, 204);
    assert.ok((await f.storage.getCipherForUser(id, owner))?.deletedAt);
    assert.equal((await f.storage.getCipherForUser(otherId, otherOwner))?.deletedAt, null);
    const response = await f.route('/api/ciphers/restore', method, { ids });
    assert.equal(response.status, 200);
    const body: any = await response.json();
    assert.equal(body.object, 'list');
    assert.equal(body.continuationToken, null);
    assert.equal(body.data.length, 1);
    assert.equal(body.data[0].id, id);
    assert.equal(body.data[0].deletedDate, null);
    assert.equal(body.data[0].attachments[0].id, attachmentId);
    assert.deepEqual(f.deletedBlobs, []);
    const empty: any = await (await f.route('/api/ciphers/restore', method, { ids: [] })).json();
    assert.deepEqual(empty.data, []);
  });
}

for (const [path, method] of [['/api/ciphers', 'DELETE'], ['/api/ciphers/delete-permanent', 'POST']]) {
  test(`${method} ${path} permanently deletes only owned items and their attachments`, async (ctx) => {
    const f = await fixture(ctx);
    await f.storage.saveAttachment(f.attachment);
    await f.storage.saveAttachment({ ...f.attachment, id: otherId, cipherId: otherId });
    assert.equal((await f.route(path, method, { ids: [id, otherId, id] })).status, 204);
    assert.equal(await f.storage.getCipherForUser(id, owner), null);
    assert.ok(await f.storage.getCipherForUser(otherId, otherOwner));
    assert.equal(await f.storage.getAttachment(attachmentId), null);
    assert.ok(await f.storage.getAttachment(otherId));
    assert.deepEqual(f.deletedBlobs, [`${id}/${attachmentId}`]);
  });
}

test('single POST delete alias is permanent; existing root DELETE still moves an active item to trash', async (ctx) => {
  const f = await fixture(ctx);
  assert.equal((await f.route(`/api/ciphers/${id}`, 'DELETE')).status, 200);
  assert.ok((await f.storage.getCipherForUser(id, owner))?.deletedAt);
  assert.equal((await f.route(`/api/ciphers/${id}/delete`, 'POST')).status, 204);
  assert.equal(await f.storage.getCipherForUser(id, owner), null);
  assert.equal((await f.route(`/api/ciphers/${otherId}/delete`, 'POST')).status, 404);
});

test('invalid bulk requests are rejected without changing vault items', async (ctx) => {
  const f = await fixture(ctx);
  for (const [path, method] of [['/api/ciphers', 'DELETE'], ['/api/ciphers/delete', 'PUT'], ['/api/ciphers/restore', 'PUT']]) {
    assert.equal((await f.route(path, method, {})).status, 400);
    assert.equal((await f.route(path, method, { ids: 'invalid' })).status, 400);
  }
  assert.deepEqual(await f.storage.getCipherForUser(id, owner), await f.storage.getCipher(id));
  assert.equal((await f.storage.getCipherForUser(id, owner))?.deletedAt, null);
});

test('stale updates less than a second apart cannot bypass checks with attachment metadata', async (ctx) => {
  const f = await fixture(ctx);
  await f.storage.saveAttachment(f.attachment);
  await f.storage.saveCipher({ ...f.base, updatedAt: '2026-10-04T00:00:00.001Z' });
  const response = await f.route(`/api/ciphers/${id}`, 'PUT', {
    name: await encrypt('Stale title'), lastKnownRevisionDate: revision,
    attachments2: { [attachmentId]: { fileName: await encrypt('Stale file') } },
  });
  assert.equal(response.status, 400);
  assert.equal((await f.storage.getCipherForUser(id, owner))?.name, f.base.name);
  assert.equal((await f.storage.getAttachment(attachmentId))?.fileName, f.attachment.fileName);
  assert.equal(f.notifications.length, 0);
});

test('a write conflict detected after reading leaves attachment metadata untouched', async (ctx) => {
  const f = await fixture(ctx);
  await f.storage.saveAttachment(f.attachment);
  const update = StorageService.prototype.updateCipherAndRevisionIfUnchanged;
  ctx.mock.method(StorageService.prototype, 'updateCipherAndRevisionIfUnchanged', async function (this: StorageService, cipher: any, expected: string, revisionDate: string) {
    await f.storage.saveCipher({ ...f.base, updatedAt: '2026-10-04T00:00:01.000Z' });
    return update.call(this, cipher, expected, revisionDate);
  });
  assert.equal((await f.route(`/api/ciphers/${id}`, 'PUT', {
    name: await encrypt('Stale title'), lastKnownRevisionDate: revision,
    attachments2: { [attachmentId]: { fileName: await encrypt('Stale file') } },
  })).status, 409);
  assert.equal((await f.storage.getAttachment(attachmentId))?.fileName, f.attachment.fileName);
  assert.equal(f.notifications.length, 0);
  // The conditional batch lost, so the user revision must not move either.
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM user_revisions').get<any>().n, 0);
});

test('a normal save finishes in two D1 round trips and bumps the user revision once', async (ctx) => {
  const f = await fixture(ctx);
  await f.storage.saveAttachment(f.attachment);
  const before = f.roundTrips();
  const response = await f.route(`/api/ciphers/${id}`, 'PUT', {
    name: await encrypt('Batched title'), lastKnownRevisionDate: revision,
  });
  assert.equal(response.status, 200);
  const body: any = await response.json();
  assert.equal(body.attachments?.[0]?.id, attachmentId, 'response reuses the batch attachment snapshot');
  assert.equal(body.attachments?.[0]?.fileName, f.attachment.fileName);
  const used = f.roundTrips() - before;
  assert.ok(used <= 2, `expected at most 2 D1 round trips for a plain save, got ${used}`);

  const stored = (await f.storage.getCipherForUser(id, owner))!;
  assert.notEqual(stored.updatedAt, revision);
  const revisions = f.sqlite.prepare('SELECT COUNT(*) AS n FROM user_revisions').get<any>();
  assert.equal(revisions.n, 1);
  const row = f.sqlite.prepare('SELECT revision_date FROM user_revisions WHERE user_id = ?').get(owner) as any;
  assert.ok(row.revision_date, 'the batch must write the user revision');
  assert.ok(f.notifications.length > 0, 'a successful change notifies sync listeners');
});

test('an identical repeat save writes nothing, keeps the user revision and stays silent', async (ctx) => {
  const f = await fixture(ctx);
  await f.storage.saveAttachment(f.attachment);
  // First save normalizes the stored payload (nullable fields become explicit).
  const first = { ...(await f.storage.getCipherForUser(id, owner))! };
  assert.equal((await f.route(`/api/ciphers/${id}`, 'PUT', { ...first, lastKnownRevisionDate: first.updatedAt })).status, 200);
  const afterFirst = (await f.storage.getCipherForUser(id, owner))!;
  const revisionRow = f.sqlite.prepare('SELECT revision_date FROM user_revisions WHERE user_id = ?').get(owner) as any;
  assert.ok(revisionRow);

  const before = f.roundTrips();
  const notificationsBefore = f.notifications.length;
  const response = await f.route(`/api/ciphers/${id}`, 'PUT', {
    ...afterFirst, lastKnownRevisionDate: afterFirst.updatedAt,
  });
  assert.equal(response.status, 200);
  const body: any = await response.json();
  assert.equal(body.attachments?.[0]?.id, attachmentId);
  const used = f.roundTrips() - before;
  assert.ok(used <= 2, `expected at most 2 D1 round trips for an unchanged save, got ${used}`);

  const afterSecond = (await f.storage.getCipherForUser(id, owner))!;
  assert.equal(afterSecond.updatedAt, afterFirst.updatedAt, 'no updated_at bump without a real change');
  const revisionAfter = f.sqlite.prepare('SELECT revision_date FROM user_revisions WHERE user_id = ?').get(owner) as any;
  assert.equal(revisionAfter.revision_date, revisionRow.revision_date, 'no revision bump without a real change');
  assert.equal(f.notifications.length, notificationsBefore, 'no sync notification without a real change');
});

test('attachment metadata changes still take the write path for an otherwise identical cipher', async (ctx) => {
  const f = await fixture(ctx);
  await f.storage.saveAttachment(f.attachment);
  const first = { ...(await f.storage.getCipherForUser(id, owner))! };
  assert.equal((await f.route(`/api/ciphers/${id}`, 'PUT', { ...first, lastKnownRevisionDate: first.updatedAt })).status, 200);
  const afterFirst = (await f.storage.getCipherForUser(id, owner))!;
  const renamed = await encrypt('renamed.txt');
  const response = await f.route(`/api/ciphers/${id}`, 'PUT', {
    ...afterFirst,
    lastKnownRevisionDate: afterFirst.updatedAt,
    attachments2: { [attachmentId]: { fileName: renamed } },
  });
  assert.equal(response.status, 200);
  const body: any = await response.json();
  assert.equal(body.attachments?.[0]?.fileName, renamed);
  const afterSecond = (await f.storage.getCipherForUser(id, owner))!;
  assert.notEqual(afterSecond.updatedAt, afterFirst.updatedAt, 'metadata-only changes must not be skipped');
  assert.equal((await f.storage.getAttachment(attachmentId))?.fileName, renamed, 'metadata is persisted');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM user_revisions').get<any>().n, 1);
});

test('attachment metadata updates share the cipher batch and span shards safely', async (ctx) => {
  const f = await fixture(ctx);
  const attachments = Array.from({ length: 51 }, (_, index) => ({
    id: `00000000-0000-4000-9000-${String(index).padStart(12, '0')}`,
    cipherId: id,
    fileName: '',
    key: null,
    size: index + 1,
    sizeName: `${index + 1} B`,
  }));
  for (const attachment of attachments) {
    attachment.fileName = await encrypt(`file-${attachment.id}.txt`);
    await f.storage.saveAttachment(attachment);
  }

  const incoming: Record<string, { fileName: string }> = {};
  const renamed = new Map<string, string>();
  for (const attachment of attachments) {
    const fileName = await encrypt(`renamed-${attachment.id}.txt`);
    incoming[attachment.id] = { fileName };
    renamed.set(attachment.id, fileName);
  }

  const batchesBefore = f.stats.batches;
  const response = await f.route(`/api/ciphers/${id}`, 'PUT', {
    name: await encrypt('Sharded attachment title'),
    lastKnownRevisionDate: revision,
    attachments2: incoming,
  });
  assert.equal(response.status, 200);
  assert.equal(f.stats.batches - batchesBefore, 2, '51 attachment updates run in two batches');

  const body: any = await response.json();
  assert.equal(body.attachments.length, attachments.length, 'the response renders the pre-batch snapshot');
  const stored = await f.storage.getAttachmentsByCipher(id);
  assert.equal(stored.length, attachments.length);
  for (const attachment of stored) {
    assert.equal(attachment.fileName, renamed.get(attachment.id) ?? attachment.fileName);
  }
});

test('a bulk archive packs many ids into one write batch and bumps the revision once', async (ctx) => {
  const f = await fixture(ctx);
  const ids: string[] = [];
  for (let index = 0; index < 100; index += 1) {
    const cipherId = `00000000-0000-4000-9100-${String(index).padStart(12, '0')}`;
    ids.push(cipherId);
    await f.storage.saveCipher({ ...f.base, id: cipherId });
  }

  const revisionBefore = await getRevisionMs(f.env.DB, owner);
  const batchesBefore = f.stats.batches;
  const result = await f.storage.bulkArchiveCiphers(ids, owner);
  assert.equal(result.failed, false);
  assert.equal(result.completedCount, 100);
  assert.ok(result.revisionDate);
  assert.equal(f.stats.batches - batchesBefore, 1, '100 ids fit in a single write batch');
  assert.ok((await getRevisionMs(f.env.DB, owner)) > revisionBefore, 'the successful bulk bumps the revision');
  assert.equal(
    f.sqlite.prepare('SELECT COUNT(*) AS n FROM ciphers WHERE archived_at IS NOT NULL').get<any>().n,
    100
  );
});

test('a failed bulk chunk rolls back that chunk and reports the completed count', async (ctx) => {
  const f = await fixture(ctx);
  const ids: string[] = [];
  for (let index = 0; index < 200; index += 1) {
    const cipherId = `00000000-0000-4000-9200-${String(index).padStart(12, '0')}`;
    ids.push(cipherId);
    await f.storage.saveCipher({ ...f.base, id: cipherId });
  }

  // Force many small id chunks so the second statement group forms a second
  // batch; the first batch commits, the second is rejected as a whole.
  ctx.mock.method(StorageService.prototype as any, 'sqlChunkSize', () => 2);
  const originalBatch = f.env.DB.batch.bind(f.env.DB);
  let batchCalls = 0;
  f.env.DB.batch = async (statements: any[]) => {
    batchCalls += 1;
    if (batchCalls === 2) throw new Error('simulated bulk failure');
    return originalBatch(statements);
  };

  const result = await f.storage.bulkArchiveCiphers(ids, owner);
  assert.equal(result.failed, true);
  assert.equal(result.completedCount, 196, 'the first batch completed before the failure');
  assert.equal(result.totalCount, 200);
  assert.ok(result.revisionDate, 'the completed chunk bumped the revision');
  assert.equal(
    f.sqlite.prepare('SELECT COUNT(*) AS n FROM ciphers WHERE archived_at IS NOT NULL').get<any>().n,
    196
  );
  for (const cipherId of ids.slice(196)) {
    assert.equal((await f.storage.getCipherForUser(cipherId, owner))?.archivedAt, null, 'the failed chunk is rolled back');
  }
});

test('bulk permanent delete keeps attachment rows in the cipher transaction', async (ctx) => {
  const f = await fixture(ctx);
  const ids: string[] = [];
  for (let index = 0; index < 60; index += 1) {
    const cipherId = `00000000-0000-4000-9300-${String(index).padStart(12, '0')}`;
    ids.push(cipherId);
    await f.storage.saveCipher({ ...f.base, id: cipherId });
    await f.storage.saveAttachment({
      id: `00000000-0000-4000-9400-${String(index).padStart(12, '0')}`,
      cipherId,
      fileName: await encrypt(`attachment-${index}.txt`),
      key: null,
      size: 1,
      sizeName: '1 B',
    });
  }

  ctx.mock.method(StorageService.prototype as any, 'sqlChunkSize', () => 1);
  const originalBatch = f.env.DB.batch.bind(f.env.DB);
  let batchCalls = 0;
  f.env.DB.batch = async (statements: any[]) => {
    batchCalls += 1;
    if (batchCalls === 2) throw new Error('simulated bulk delete failure');
    return originalBatch(statements);
  };

  const result = await f.storage.bulkDeleteCiphers(ids, owner);
  assert.equal(result.failed, true);
  assert.equal(result.completedCount, 49);
  for (const [index, cipherId] of ids.entries()) {
    const attachmentId = `00000000-0000-4000-9400-${String(index).padStart(12, '0')}`;
    if (index < 49) {
      assert.equal(await f.storage.getCipherForUser(cipherId, owner), null);
      assert.equal(await f.storage.getAttachment(attachmentId), null);
    } else {
      assert.ok(await f.storage.getCipherForUser(cipherId, owner), 'the failed chunk keeps its cipher');
      assert.ok(await f.storage.getAttachment(attachmentId), 'the failed chunk keeps its attachment metadata');
    }
  }
});

test('the bulk handler exposes the completed count when a chunk fails', async (ctx) => {
  const f = await fixture(ctx);
  ctx.mock.method(StorageService.prototype, 'bulkArchiveCiphers', async () => ({
    revisionDate: revision,
    completedCount: 2,
    totalCount: 3,
    failed: true,
  }));

  const response = await f.route('/api/ciphers/archive', 'PUT', { ids: ['a', 'b', 'c'] });
  assert.equal(response.status, 500);
  const body: any = await response.json();
  assert.equal(body.completedCount, 2);
  assert.equal(body.totalCount, 3);
  assert.match(body.error_description, /2 of 3/);
});

test('a failing statement inside the update batch rolls the cipher write back', async (ctx) => {
  const f = await fixture(ctx);
  const stored = (await f.storage.getCipherForUser(id, owner))!;
  const next = { ...stored, name: await encrypt('Rolled back title'), updatedAt: '2026-10-04T00:00:00.001Z' };
  f.sqlite.exec('DROP TABLE user_revisions');
  await assert.rejects(() => f.storage.updateCipherAndRevisionIfUnchanged(next, stored.updatedAt, '2026-10-04T00:00:00.002Z'));
  const after = (await f.storage.getCipherForUser(id, owner))!;
  assert.equal(after.name, stored.name, 'batch failure must roll the conditional UPDATE back');
  assert.equal(after.updatedAt, stored.updatedAt);
});

test('concurrent saves from the same revision accept only one, even in the same millisecond', async (ctx) => {
  const f = await fixture(ctx);
  ctx.mock.method(Date, 'now', () => Date.parse(revision));
  const response = await Promise.all(['First title', 'Second title'].map(async (title) =>
    f.route(`/api/ciphers/${id}`, 'PUT', { name: await encrypt(title), lastKnownRevisionDate: revision })
  ));
  const statuses = response.map((r) => r.status).sort((a, b) => a - b);
  assert.equal(statuses[0], 200, 'exactly one concurrent save wins');
  // The loser is reported either by the client revision check (400) or by the
  // conditional update (409) depending on interleaving - never as success.
  assert.ok(
    statuses[1] === 400 || statuses[1] === 409,
    `the losing save must report a conflict, got ${statuses[1]}`
  );
  assert.equal((await f.storage.getCipherForUser(id, owner))?.updatedAt, '2026-10-04T00:00:00.001Z');
});

test('a competing deletion cannot be resurrected by a delayed update', async (ctx) => {
  const f = await fixture(ctx);
  const get = StorageService.prototype.getCipherForUser;
  ctx.mock.method(StorageService.prototype, 'getCipherForUser', async function (this: StorageService, ...args: [string, string]) {
    const result = await get.apply(this, args);
    await f.storage.deleteCipher(id, owner);
    return result;
  });
  assert.equal((await f.route(`/api/ciphers/${id}`, 'PUT', { name: await encrypt('Delayed title') })).status, 409);
  assert.equal(await f.storage.getCipher(id), null);
});

test('normal legacy saves without a revision still work and nullable fields can be cleared', async (ctx) => {
  const f = await fixture(ctx);
  assert.equal((await f.route(`/api/ciphers/${id}`, 'PUT', { name: await encrypt('Legacy title'), notes: null, fields: [] })).status, 200);
  const saved = await f.storage.getCipherForUser(id, owner);
  assert.equal(saved?.notes, null);
  assert.deepEqual(saved?.fields, []);
});

test('storage conditional updates cannot change another owner or recreate missing items', async (ctx) => {
  const f = await fixture(ctx);
  assert.equal(await f.storage.updateCipherIfUnchanged({ ...f.base, userId: otherOwner }, revision), false);
  await f.storage.deleteCipher(id, owner);
  assert.equal(await f.storage.updateCipherIfUnchanged(f.base, revision), false);
  assert.equal(await f.storage.getCipher(id), null);
});

test('Web editing preserves linked IDs and field metadata through reorder, removal, encryption, storage and response', async (ctx) => {
  const f = await fixture(ctx);
  const extra = await encrypt('Future encrypted field');
  const cipher = {
    ...f.base,
    fields: [
      { type: 3, name: await encrypt('Linked username'), value: null, linkedId: 100, futureValue: extra },
      { type: 0, name: await encrypt('Remove me'), value: await encrypt('Remove value') },
      { type: 1, name: await encrypt('Keep me'), value: await encrypt('Secret'), futureValue: extra },
    ],
  };
  await f.storage.saveCipher(cipher);
  const decrypted = await decryptSingleCipher(cipherToResponse(cipher) as any, enc, mac);
  const draft = draftFromCipher(decrypted);
  draft.customFields = [draft.customFields[2], draft.customFields[0]];
  draft.name = 'Edited title';
  const updated = await updateCipher((path, init) => f.route(path, init!.method!, JSON.parse(init!.body as string)), session, decrypted, draft);
  assert.equal(updated.fields?.length, 2);
  assert.equal('lastKnownRevisionDate' in updated, false);
  assert.equal(updated.fields?.[1].linkedId, 100);
  for (const field of updated.fields || []) {
    assert.equal((field as any).futureValue, extra);
    assert.equal('decName' in field, false);
    assert.equal('decValue' in field, false);
  }
  const roundtrip = await decryptSingleCipher(updated, enc, mac);
  assert.equal(roundtrip.decName, 'Edited title');
  assert.equal(roundtrip.fields?.[0].decValue, 'Secret');
  assert.equal((await f.storage.getCipherForUser(id, owner))?.fields?.[1].linkedId, 100);
});

for (const [type, property] of [[3, 'card'], [4, 'identity'], [2, 'secureNote']] as const) {
  test(`Web editing ${property} keeps unknown encrypted values without sending decoded properties`, async (ctx) => {
    const f = await fixture(ctx);
    const extra = await encrypt('Future secret');
    const source = { ...f.base, type, login: null, [property]: { futureEncrypted: extra, decFutureEncrypted: 'Decoded secret', type: 0 } };
    await f.storage.saveCipher(source);
    const decrypted = await decryptSingleCipher(cipherToResponse(source) as any, enc, mac);
    const draft = draftFromCipher(decrypted);
    draft.name = 'Changed';
    let payload: any;
    const updated = await updateCipher((path, init) => { payload = JSON.parse(init!.body as string); return f.route(path, init!.method!, payload); }, session, decrypted, draft);
    assert.equal(payload[property].futureEncrypted, extra);
    assert.equal('decFutureEncrypted' in payload[property], false);
    assert.equal((updated as any)[property].futureEncrypted, extra);
  });
}

test('Web sends the revision captured at edit start and exposes a localized conflict while preserving the draft', async (ctx) => {
  const f = await fixture(ctx);
  const initial = await decryptSingleCipher(cipherToResponse(f.base) as any, enc, mac);
  const draft = draftFromCipher(initial);
  draft.name = 'Unsaved edit';
  const newer = { ...f.base, name: await encrypt('New remote title'), updatedAt: '2026-10-04T00:00:00.500Z' };
  await f.storage.saveCipher(newer);
  const synced = await decryptSingleCipher(cipherToResponse(newer) as any, enc, mac);
  let submitted: any;
  await assert.rejects(updateCipher((path, init) => {
    submitted = JSON.parse(init!.body as string);
    return f.route(path, init!.method!, submitted);
  }, session, synced, draft), (error: any) => {
    assert.equal(error.status, 400);
    assert.equal(error.message, translate('txt_item_changed_elsewhere'));
    return true;
  });
  assert.equal(submitted.lastKnownRevisionDate, revision);
  assert.equal(draft.name, 'Unsaved edit');
  assert.equal((await f.storage.getCipherForUser(id, owner))?.name, newer.name);
});

test('plaintext import keeps linked field IDs attached to the encrypted field', async () => {
  const draft = importCipherToDraft({ type: 1, name: 'Imported', fields: [{ type: 3, name: 'Linked', value: null, linkedId: 100 }] }, '');
  assert.equal(draft.customFields[0].linkedId, 100);
  const payload: any = await buildCipherImportPayload(session, draft);
  assert.equal(payload.fields[0].linkedId, 100);
  assert.equal(await decryptStr(payload.fields[0].name, enc, mac), 'Linked');
  assert.equal('lastKnownRevisionDate' in payload, false);
});

test('a draft cannot be saved into a different item after the selection changes', async (ctx) => {
  const f = await fixture(ctx);
  const cipher = await decryptSingleCipher(cipherToResponse(f.base) as any, enc, mac);
  const draft = draftFromCipher(cipher);
  let requested = false;
  await assert.rejects(updateCipher(async () => { requested = true; return new Response(); }, session, { ...cipher, id: otherId }, draft));
  assert.equal(requested, false);
});

test('automatic item-key repair preserves linked metadata and the intentional revision-date behavior', async (ctx) => {
  const f = await fixture(ctx);
  const itemEnc = new Uint8Array(32).fill(3);
  const itemMac = new Uint8Array(32).fill(4);
  const itemKey = new Uint8Array([...itemEnc, ...itemMac]);
  const extra = await encryptBw(new TextEncoder().encode('Future secret'), itemEnc, itemMac);
  const mixed = { ...f.base, key: await encryptBw(itemKey, enc, mac), fields: [
    { type: 3, name: await encrypt('Linked username'), value: null, linkedId: 100, futureEncrypted: extra },
  ] };
  await f.storage.saveCipher(mixed);
  const decrypted = await decryptSingleCipher(cipherToResponse(mixed) as any, enc, mac);
  const repaired = await repairCipherKeyMismatches((path, init) =>
    f.route(path, init!.method!, JSON.parse(init!.body as string), init!.headers as Record<string, string>), session, [decrypted]);
  assert.equal(repaired, 1);
  const saved = (await f.storage.getCipherForUser(id, owner))!;
  assert.equal(saved.updatedAt, revision);
  assert.equal(saved.fields?.[0].linkedId, 100);
  assert.equal((saved.fields?.[0] as any).futureEncrypted, extra);
  assert.equal(await decryptStr(saved.name, itemEnc, itemMac), 'Initial title');
  assert.equal(await decryptStr(saved.fields![0].name!, itemEnc, itemMac), 'Linked username');
  assert.equal('lastKnownRevisionDate' in saved, false);
});

// --- D1-301 / D1-302 / D1-303: optimistic concurrency and version control ---

// Minimal D1 wrapper for schema-only statements (the migration test does not
// need round-trip counting or batch transactions).
function createSchemaD1Mock(sqlite: DatabaseSync): any {
  return {
    prepare(sql: string) {
      let values: any[] = [];
      const statement = {
        bind(...bound: any[]) {
          values = bound;
          return statement;
        },
        async run() {
          sqlite.prepare(sql).run(...values);
          return { success: true, meta: { changes: 0 } };
        },
        async all() {
          return { success: true, results: sqlite.prepare(sql).all(...values) };
        },
        async first() {
          return sqlite.prepare(sql).get(...values) ?? null;
        },
      };
      return statement;
    },
  };
}

async function createTestFolder(f: Awaited<ReturnType<typeof fixture>>, name: string): Promise<string> {
  const created: any = await (await f.route('/api/folders', 'POST', { name: await encrypt(name) })).json();
  assert.ok(created.id, 'folder creation returns the new id');
  return String(created.id);
}

function readCipherColumns(f: Awaited<ReturnType<typeof fixture>>, columnList: string): any {
  return f.sqlite.prepare(`SELECT ${columnList} FROM ciphers WHERE id = ?`).get(id);
}

test('a partial update and an archive on one cipher cannot both win', async (ctx) => {
  const f = await fixture(ctx);
  const snapshot = { ...(await f.storage.getCipherForUser(id, owner))! };
  // Both requests observe the same version, as they would when racing.
  ctx.mock.method(StorageService.prototype, 'getCipherForUser', async function (this: StorageService) {
    return { ...snapshot };
  });

  const partial = await f.route(`/api/ciphers/${id}/partial`, 'PUT', { favorite: true });
  const notificationsAfterWinner = f.notifications.length;
  const archive = await f.route(`/api/ciphers/${id}/archive`, 'PUT');

  assert.equal(partial.status, 200);
  assert.equal(archive.status, 409, 'the losing write reports a version conflict');
  const row = readCipherColumns(f, 'favorite, archived_at');
  assert.equal(row.favorite, 1, "the winner's change survives");
  assert.equal(row.archived_at, null, 'the loser does not archive the item');
  assert.equal(f.notifications.length, notificationsAfterWinner, 'a lost write sends no notifications');
});

test('a stale partial update cannot resurrect a concurrently deleted cipher', async (ctx) => {
  const f = await fixture(ctx);
  assert.equal((await f.route(`/api/ciphers/${id}`, 'DELETE')).status, 200);
  const snapshot = { ...(await f.storage.getCipherForUser(id, owner))! };
  snapshot.deletedAt = null;
  snapshot.updatedAt = revision;
  ctx.mock.method(StorageService.prototype, 'getCipherForUser', async function (this: StorageService) {
    return { ...snapshot };
  });

  const partial = await f.route(`/api/ciphers/${id}/partial`, 'PUT', { favorite: true });
  assert.equal(partial.status, 409);
  const row = readCipherColumns(f, 'deleted_at, favorite');
  assert.ok(row.deleted_at, 'the item stays deleted');
  assert.equal(row.favorite, 0, 'the stale write is discarded');
});

test('a permanent delete loses against a newer version and touches nothing', async (ctx) => {
  const f = await fixture(ctx);
  await f.storage.saveAttachment(f.attachment);
  const snapshot = { ...(await f.storage.getCipherForUser(id, owner))! };
  // Another request saves a new version while this one prepares to purge.
  await f.storage.saveCipher({ ...snapshot, favorite: true, updatedAt: '2026-10-04T00:00:01.000Z' });
  ctx.mock.method(StorageService.prototype, 'getCipherForUser', async function (this: StorageService) {
    return { ...snapshot };
  });

  const response = await f.route(`/api/ciphers/${id}/delete`, 'DELETE');
  assert.equal(response.status, 409);
  assert.ok(f.sqlite.prepare('SELECT id FROM ciphers WHERE id = ?').get(id), 'the cipher survives');
  assert.equal(readCipherColumns(f, 'favorite').favorite, 1, "the concurrent save isn't destroyed");
  assert.ok(await f.storage.getAttachment(attachmentId), 'attachment rows are untouched');
  assert.deepEqual(f.deletedBlobs, [], 'no attachment blob is removed on a lost delete');
});

test('concurrent folder renames keep only the first write', async (ctx) => {
  const f = await fixture(ctx);
  const newFolderId = await createTestFolder(f, 'Work');
  const snapshot = (await f.storage.getFolderForUser(newFolderId, owner))!;
  ctx.mock.method(StorageService.prototype, 'getFolderForUser', async function (this: StorageService) {
    return { ...snapshot };
  });

  const winnerName = await encrypt('First');
  const first = await f.route(`/api/folders/${newFolderId}`, 'PUT', { name: winnerName });
  const second = await f.route(`/api/folders/${newFolderId}`, 'PUT', { name: await encrypt('Second') });

  assert.equal(first.status, 200);
  assert.equal(second.status, 409, 'the losing rename reports a version conflict');
  const row = f.sqlite.prepare('SELECT name, updated_at FROM folders WHERE id = ?').get(newFolderId) as any;
  assert.equal(row.name, winnerName, "the winner's name survives");
  assert.notEqual(row.updated_at, snapshot.updatedAt, 'the winner advances the folder version');
});

test('folder delete clears references and the folder in one guarded batch', async (ctx) => {
  const f = await fixture(ctx);
  const newFolderId = await createTestFolder(f, 'Work');
  assert.equal((await f.route(`/api/ciphers/${id}/partial`, 'PUT', { folderId: newFolderId })).status, 200);
  const beforeDelete = readCipherColumns(f, 'updated_at').updated_at;

  const before = f.roundTrips();
  assert.equal((await f.route(`/api/folders/${newFolderId}`, 'DELETE')).status, 204);
  const used = f.roundTrips() - before;
  assert.ok(used <= 2, `folder delete should read the folder and run one batch, got ${used}`);

  const row = readCipherColumns(f, 'folder_id, updated_at');
  assert.equal(row.folder_id, null, 'cipher references are cleared');
  assert.notEqual(row.updated_at, beforeDelete, 'the touched cipher reports a new version');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM folders WHERE id = ?').get(newFolderId).n, 0);
});

test('a write that raced with a folder delete cannot restore the cleared reference', async (ctx) => {
  const f = await fixture(ctx);
  const newFolderId = await createTestFolder(f, 'Work');
  assert.equal((await f.route(`/api/ciphers/${id}/partial`, 'PUT', { folderId: newFolderId })).status, 200);
  const cipherSnapshot = { ...(await f.storage.getCipherForUser(id, owner))! };
  const folderSnapshot = (await f.storage.getFolderForUser(newFolderId, owner))!;
  assert.equal((await f.route(`/api/folders/${newFolderId}`, 'DELETE')).status, 204);

  // Both reads below happened before the folder delete landed.
  ctx.mock.method(StorageService.prototype, 'getCipherForUser', async function (this: StorageService) {
    return { ...cipherSnapshot };
  });
  ctx.mock.method(StorageService.prototype, 'getFolderForUser', async function (this: StorageService) {
    return { ...folderSnapshot };
  });

  const staleWrite = await f.route(`/api/ciphers/${id}/partial`, 'PUT', { folderId: newFolderId, favorite: true });
  assert.equal(staleWrite.status, 409, 'the reference cleanup bumped the cipher past this version');
  const row = readCipherColumns(f, 'folder_id, favorite');
  assert.equal(row.folder_id, null, 'no dangling folder reference is restored');
  assert.equal(row.favorite, 0, 'the stale write is discarded');
});

test('a folder modified since the read is not deleted and keeps its references', async (ctx) => {
  const f = await fixture(ctx);
  const newFolderId = await createTestFolder(f, 'Work');
  assert.equal((await f.route(`/api/ciphers/${id}/partial`, 'PUT', { folderId: newFolderId })).status, 200);
  const snapshot = (await f.storage.getFolderForUser(newFolderId, owner))!;
  const winnerName = await encrypt('Renamed');
  await f.storage.saveFolder({ ...snapshot, name: winnerName, updatedAt: '2026-10-04T00:00:01.000Z' });
  ctx.mock.method(StorageService.prototype, 'getFolderForUser', async function (this: StorageService) {
    return { ...snapshot };
  });

  const response = await f.route(`/api/folders/${newFolderId}`, 'DELETE');
  assert.equal(response.status, 409);
  const folderRow = f.sqlite.prepare('SELECT name FROM folders WHERE id = ?').get(newFolderId) as any;
  assert.ok(folderRow, 'the folder survives a lost delete');
  assert.equal(folderRow.name, winnerName, "the concurrent rename isn't destroyed");
  assert.equal(
    readCipherColumns(f, 'folder_id').folder_id,
    newFolderId,
    'references are not cleared when the delete loses'
  );
});

test('revision stamps stay strictly increasing when the clock freezes or rewinds', async (ctx) => {
  const f = await fixture(ctx);
  const frozen = Date.parse(revision);
  let nowMs = frozen;
  ctx.mock.method(Date, 'now', () => nowMs);

  const first = await updateRevisionDate(f.env.DB, owner);
  const second = await updateRevisionDate(f.env.DB, owner);
  assert.notEqual(first, second, 'two writes in the same millisecond must not share a revision');
  assert.ok(Date.parse(second) > Date.parse(first));

  nowMs = frozen - 60_000;
  const third = await updateRevisionDate(f.env.DB, owner);
  assert.ok(Date.parse(third) > Date.parse(second), 'a rewinding clock cannot roll the revision back');
  assert.equal(await getRevisionMs(f.env.DB, owner), Date.parse(third));
  assert.equal(
    Date.parse(f.sqlite.prepare('SELECT revision_date FROM user_revisions WHERE user_id = ?').get<any>(owner).revision_date),
    Date.parse(third),
    'the ISO mirror stays in lockstep with revision_ms'
  );
});

test('the revision-date endpoint hands out strictly increasing millisecond stamps', async (ctx) => {
  const f = await fixture(ctx);
  const readStamp = async () => Number(await (await f.route('/api/accounts/revision-date', 'GET')).json());

  const first = await readStamp();
  assert.ok(Number.isFinite(first) && first > 0, 'the endpoint returns a positive millisecond stamp');
  assert.equal((await f.route(`/api/ciphers/${id}/partial`, 'PUT', { favorite: true })).status, 200);
  const second = await readStamp();
  assert.ok(second > first, `revision must advance, got ${second} after ${first}`);
  assert.equal((await f.route(`/api/ciphers/${id}/partial`, 'PUT', { favorite: false })).status, 200);
  const third = await readStamp();
  assert.ok(third > second, `revision must advance again, got ${third} after ${second}`);
});

test('the frontend only trusts an exact numeric revision match as current', () => {
  assert.equal(isCurrentRevision(100, 100), true);
  assert.equal(isCurrentRevision(99, 100), false, 'an older cache is refetched');
  assert.equal(isCurrentRevision(101, 100), false, 'a fabricated newer stamp is refetched');
  assert.equal(isCurrentRevision(undefined, 100), false);
  assert.equal(isCurrentRevision(100, Number.NaN), false);
  assert.equal(isCurrentRevision(100, 0), false);
});

test('the revision migration backfills legacy ISO rows and keeps the old column readable', async (ctx) => {
  const sqlite = new DatabaseSync(':memory:');
  ctx.after(async () => { await new Promise((resolve) => setImmediate(resolve)); sqlite.close(); });
  sqlite.exec('CREATE TABLE user_revisions(user_id TEXT PRIMARY KEY, revision_date TEXT NOT NULL)');
  sqlite.prepare('INSERT INTO user_revisions(user_id, revision_date) VALUES(?, ?)').run(owner, revision);
  const db = createSchemaD1Mock(sqlite);

  await ensureUserRevisionSchema(db);
  const backfilled = sqlite.prepare('SELECT revision_date, revision_ms FROM user_revisions WHERE user_id = ?').get(owner) as any;
  assert.equal(backfilled.revision_ms, Date.parse(revision), 'legacy ISO rows are backfilled to integer milliseconds');
  assert.equal(backfilled.revision_date, revision, 'the legacy column is untouched so old builds can still read it');

  await ensureUserRevisionSchema(db);
  assert.equal(
    sqlite.prepare('SELECT revision_ms FROM user_revisions WHERE user_id = ?').get<any>(owner).revision_ms,
    Date.parse(revision),
    're-running the migration must not move an already-versioned row'
  );
});
