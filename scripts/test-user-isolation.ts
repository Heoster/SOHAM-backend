/** Cross-account regression tests: HTTP authorization, real RSA verification, and hostile storage responses. */
import assert from 'assert';
import express from 'express';
import { createServer } from 'http';
import { chatHandler } from '../routes/chat-impl';
import { chatStreamHandler } from '../routes/chat-stream';
import * as generation from '../routing/smart-fallback';
import * as orchestration from '../core/orchestrator';
import { buildSystemPrompt } from '../routes/system-prompt';
import { generateKeyPairSync, sign } from 'crypto';
import {
  IdentityUnavailableError,
  __ageIdentityKeysForTests,
  __resetIdentityCacheForTests,
  userIdentityMiddleware,
  verifyUserToken,
} from '../middleware/user-identity';
import { getProfileHandler, upsertProfileHandler, deleteProfileHandler } from '../routes/memory/profile';
import { listDocumentsHandler, getDocumentHandler, deleteDocumentHandler } from '../routes/documents';
import { extractMemoriesHandler } from '../routes/memory/extract';
import { extractDeviceMemoriesHandler } from '../routes/memory/device-extract';
import { MemoryExtractionService } from '../memory/memory-extraction-service';
import { searchKnowledgeHandler } from '../routes/memory/knowledge';
import { queryRagEntries } from '../memory/enhanced-rag';
import { loadCrossDeviceHistory } from '../memory/agent-memory';
import { searchDocuments } from '../memory/document-rag';
import { queryRealtimeChunks, storeRealtimeChunk } from '../memory/realtime-knowledge-service';
import { publicAutoLearningEnabled } from '../memory/public-learning-policy';
import { buildSohamPromptContext } from '../core/orchestrator';

const env = { ...process.env };
const networkFetch = globalThis.fetch;
const app = express();
app.use(express.json());
app.use('/api', userIdentityMiddleware(async token => {
  if (token === 'signed-a') return 'user-a';
  if (token === 'signed-b') return 'user-b';
  // The identity provider itself is down: a bad moment, not a bad session.
  if (token === 'identity-outage') throw new IdentityUnavailableError('identity key fetch failed');
  throw new Error('invalid token');
}));
app.post('/api/chat', (req, res) => res.json({ userId: req.verifiedUserId || null }));
app.get('/api/memory/profile/:userId', getProfileHandler);
app.post('/api/memory/profile/:userId', upsertProfileHandler);
app.delete('/api/memory/profile/:userId', deleteProfileHandler);
app.post('/api/memory/extract', extractMemoriesHandler);
app.post('/api/device/memory/extract', extractDeviceMemoriesHandler);
app.post('/api/memory/knowledge/search', searchKnowledgeHandler);
app.get('/api/documents', listDocumentsHandler);
app.get('/api/documents/:id', getDocumentHandler);
app.delete('/api/documents/:id', deleteDocumentHandler);
app.post('/api/chat-real', chatHandler);
app.post('/api/chat/stream', chatStreamHandler);
const server = createServer(app);
async function main() {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  async function request(path: string, token?: string, body?: any, method = body ? 'POST' : 'GET') {
    return networkFetch(`http://127.0.0.1:${port}/api${path}`, { method, headers: { ...(token ? { 'X-User-Token': token } : {}), 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  }
  let backendCalls = 0;
  globalThis.fetch = (async () => { backendCalls++; throw new Error('database must not be called for rejected requests'); }) as typeof fetch;
  assert.equal((await request('/chat', undefined, { message: 'hi', userId: 'user-a' })).status, 401);
  assert.equal((await request('/chat', 'signed-b', { message: 'hi', userId: 'user-a' })).status, 403);
  /*
   * A token that cannot be verified no longer takes stateless chat down with it.
   * The request is served with NO identity — which is strictly less access than
   * the caller asked for — and a claimed owner still fails closed.
   */
  const unverifiedChat = await request('/chat', 'invalid', { message: 'hi' });
  assert.equal(unverifiedChat.status, 200);
  assert.equal((await unverifiedChat.json() as any).userId, null, 'a degraded chat must carry no identity');
  const outageChat = await request('/chat', 'identity-outage', { message: 'hi' });
  assert.equal(outageChat.status, 200);
  assert.equal((await outageChat.json() as any).userId, null);
  // Claiming an owner without proof is not "anonymous"; it is refused.
  assert.equal((await request('/chat', 'invalid', { message: 'hi', userId: 'user-a' })).status, 401);
  assert.equal((await request('/chat', 'identity-outage', { message: 'hi', userId: 'user-a' })).status, 503);
  // Private routes are exactly what the token is for, so they still fail closed.
  assert.equal((await request('/documents', 'invalid')).status, 401);
  assert.equal((await request('/memory/extract', 'invalid', { userId: 'user-a', userMessage: 'x', assistantResponse: 'y' })).status, 401);
  assert.equal((await (await request('/chat', 'signed-b', { message: 'hi' })).json() as any).userId, 'user-b');
  assert.equal((await (await request('/chat', undefined, { message: 'hi' })).json() as any).userId, null);
  for (const method of ['GET', 'POST', 'DELETE']) {
    assert.equal((await request('/memory/profile/user-a', 'signed-b', method === 'POST' ? {} : undefined, method)).status, 403);
  }
  assert.equal((await request('/documents?userId=user-a', 'signed-b')).status, 403);
  assert.equal((await request('/documents/private-doc?userId=user-a', 'signed-b', undefined, 'DELETE')).status, 403);
  assert.equal((await request('/memory/extract', 'signed-b', { userId: 'user-a', userMessage: 'secret', assistantResponse: 'secret' })).status, 403);
  assert.equal((await request('/memory/knowledge/search', 'signed-b', { query: 'user-a secret' })).status, 403);

  /*
   * An identity *outage* must not read as a bad session.
   *
   * Reporting "the signing keys could not be fetched" as `401` is what made a
   * cold backend look to the browser like a signed-out user: the client
   * refreshed a perfectly good token, retried, and was rejected again. The
   * request is still refused and no data is touched — only the status says
   * "retry" instead of "sign in".
   */
  const outage = await request('/documents', 'identity-outage');
  assert.equal(outage.status, 503);
  const outageBody = await outage.json() as any;
  assert.equal(outageBody.error, 'IDENTITY_UNAVAILABLE');
  assert.equal(outageBody.retryable, true);
  assert.equal(outage.headers.get('retry-after'), '1');
  // A claimed userId does not turn an outage into a 403 — or into a success.
  assert.equal((await request('/memory/extract', 'identity-outage', { userId: 'user-a', userMessage: 'x', assistantResponse: 'y' })).status, 503);

  /*
   * `/memory/extract` field and response contract.
   *
   * The chat panel sent `assistantMessage` while the route read only
   * `assistantResponse`, so every real call answered 400 and memory extraction
   * never ran. Both names work now, and the response carries the memories
   * themselves: the client mirrors them into IndexedDB, so a bare count meant
   * nothing was ever written locally even when the server did extract.
   */
  const originalDetailed = MemoryExtractionService.prototype.extractAndStoreDetailed;
  let received: any;
  MemoryExtractionService.prototype.extractAndStoreDetailed = async function (context: any) {
    received = context;
    return { count: 1, memories: [{ content: 'prefers chai', category: 'preference' }] };
  };
  try {
    const sentAsApp = await request('/memory/extract', 'signed-b', { userId: 'user-b', userMessage: 'I like chai', assistantMessage: 'Noted.' });
    assert.equal(sentAsApp.status, 200);
    const sentAsAppBody = await sentAsApp.json() as any;
    assert.equal(received.assistantResponse, 'Noted.');
    assert.equal(received.userId, 'user-b');
    assert.equal(sentAsAppBody.extracted, 1);
    assert.deepEqual(sentAsAppBody.memories, [{ content: 'prefers chai', category: 'preference' }]);

    const sentAsDocumented = await request('/memory/extract', 'signed-b', { userId: 'user-b', userMessage: 'I like chai', assistantResponse: 'Noted.' });
    assert.equal(sentAsDocumented.status, 200);
    assert.equal(received.assistantResponse, 'Noted.');

    const missingReply = await request('/memory/extract', 'signed-b', { userId: 'user-b', userMessage: 'I like chai' });
    assert.equal(missingReply.status, 400);
    assert.match((await missingReply.json() as any).error, /assistantResponse/);
  } finally {
    MemoryExtractionService.prototype.extractAndStoreDetailed = originalDetailed;
  }

  /*
   * Device memory — the anonymous half.
   *
   * A browser the backend cannot verify has no owner, so it must be able to get
   * memory *without* the backend keeping any: extract, return, store nothing.
   * These assertions pin the two failure modes that would matter — the route
   * writing to shared storage, and the route honouring a claimed owner.
   */
  const originalExtractOnly = MemoryExtractionService.prototype.extractOnly;
  const originalStore = MemoryExtractionService.prototype.extractAndStoreDetailed;
  let deviceContext: any;
  let storeCalls = 0;
  MemoryExtractionService.prototype.extractOnly = async function (context: any) {
    deviceContext = context;
    return { count: 1, memories: [{ content: 'prefers chai', category: 'preference' }] };
  };
  MemoryExtractionService.prototype.extractAndStoreDetailed = async function () {
    storeCalls += 1;
    throw new Error('the device route must never store');
  };
  try {
    const device = await request('/device/memory/extract', undefined, { userMessage: 'I like chai', assistantResponse: 'Noted.' });
    assert.equal(device.status, 200, 'device extraction needs no identity');
    const deviceBody = await device.json() as any;
    assert.equal(deviceBody.stored, false, 'the response must say nothing was stored');
    assert.equal(deviceBody.scope, 'device');
    assert.deepEqual(deviceBody.memories, [{ content: 'prefers chai', category: 'preference' }]);
    assert.equal(storeCalls, 0, 'nothing may reach shared storage');
    assert.equal(deviceContext.userId, undefined, 'no owner is passed to an extraction that stores nothing');

    /*
     * A claim with no token is refused by the identity middleware, exactly as on
     * every other route — this endpoint does not relax that. With a verified
     * token the claim is accepted and then ignored: the route never scopes to a
     * user, and still stores nothing.
     */
    assert.equal((await request('/device/memory/extract', undefined, { userId: 'user-a', userMessage: 'x', assistantResponse: 'y' })).status, 401);
    const verified = await request('/device/memory/extract', 'signed-a', { userId: 'user-a', userMessage: 'x', assistantResponse: 'y' });
    assert.equal(verified.status, 200);
    const verifiedBody = await verified.json() as any;
    assert.equal(verifiedBody.stored, false, 'a verified caller still stores nothing here');
    assert.equal(verifiedBody.scope, 'device');
    assert.equal(storeCalls, 0);

    // The documented alias keeps working here too.
    const alias = await request('/device/memory/extract', undefined, { userMessage: 'x', assistantMessage: 'y' });
    assert.equal(alias.status, 200);
    assert.equal(deviceContext.assistantResponse, 'y');

    // Nothing to extract from is a 400, not an empty "success".
    assert.equal((await request('/device/memory/extract', undefined, { userMessage: 'x' })).status, 400);

    // Ops kill-switch.
    process.env.SOHAM_DEVICE_MEMORY_DISABLED = '1';
    const disabled = await request('/device/memory/extract', undefined, { userMessage: 'x', assistantResponse: 'y' });
    assert.equal(disabled.status, 200);
    assert.equal((await disabled.json() as any).extracted, 0);
    delete process.env.SOHAM_DEVICE_MEMORY_DISABLED;
  } finally {
    MemoryExtractionService.prototype.extractOnly = originalExtractOnly;
    MemoryExtractionService.prototype.extractAndStoreDetailed = originalStore;
  }

  // The private route is unchanged: anonymous callers are still refused there.
  assert.equal((await request('/memory/extract', undefined, { userMessage: 'x', assistantResponse: 'y' })).status, 401);
  assert.equal(backendCalls, 0);

  // Use actual RSA signatures; a decoded userId alone must never authenticate.
  process.env.USER_AUTH_PROVIDER = 'firebase';
  process.env.FIREBASE_PROJECT_ID = 'isolation-test';
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...keys.publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
  globalThis.fetch = (async () => Response.json({ keys: [jwk] })) as typeof fetch;
  const now = Math.floor(Date.now() / 1000);
  const token = (claims: any, alg = 'RS256') => {
    const a = Buffer.from(JSON.stringify({ alg, kid: 'test-key' })).toString('base64url');
    const b = Buffer.from(JSON.stringify({ sub: 'user-b', aud: 'isolation-test', iss: 'https://securetoken.google.com/isolation-test', exp: now + 3600, iat: now, auth_time: now, ...claims })).toString('base64url');
    return `${a}.${b}.${sign('RSA-SHA256', Buffer.from(`${a}.${b}`), keys.privateKey).toString('base64url')}`;
  };
  assert.equal(await verifyUserToken(token({})), 'user-b');
  await assert.rejects(verifyUserToken(token({ exp: now - 10 })));
  await assert.rejects(verifyUserToken(token({ aud: 'other-project' })));
  await assert.rejects(verifyUserToken(token({ iss: 'https://attacker.example' })));
  await assert.rejects(verifyUserToken(token({}, 'none')));
  const valid = token({});
  const segments = valid.split('.');
  segments[1] = Buffer.from(JSON.stringify({ sub: 'user-a', exp: now + 3600 })).toString('base64url');
  await assert.rejects(verifyUserToken(segments.join('.')));

  /*
   * A provider outage is typed as an outage, retried once, and never reported
   * as a rejected token — that confusion is what told signed-in users to sign
   * in again after a cold backend failed to fetch the signing keys.
   */
  __resetIdentityCacheForTests();
  let keyAttempts = 0;
  globalThis.fetch = (async () => { keyAttempts++; throw new Error('network down'); }) as typeof fetch;
  await assert.rejects(verifyUserToken(token({})), (error: any) => error instanceof IdentityUnavailableError);
  assert.equal(keyAttempts, 2, 'one retry before giving up on the key endpoint');

  __resetIdentityCacheForTests();
  globalThis.fetch = (async () => { keyAttempts++; return new Response('', { status: 503 }); }) as typeof fetch;
  await assert.rejects(verifyUserToken(token({})), (error: any) => error instanceof IdentityUnavailableError);

  // Keys already fetched for this project keep working while the provider blips.
  __resetIdentityCacheForTests();
  keyAttempts = 0;
  globalThis.fetch = (async () => { keyAttempts++; return Response.json({ keys: [jwk] }); }) as typeof fetch;
  assert.equal(await verifyUserToken(token({})), 'user-b');
  assert.equal(keyAttempts, 1);
  assert.equal(await verifyUserToken(token({})), 'user-b');
  assert.equal(keyAttempts, 1, 'cached keys are reused inside the refresh window');

  // Past the refresh window, inside the fallback window: a failed refetch still
  // verifies against the cached public keys.
  __ageIdentityKeysForTests(6 * 60 * 1000);
  globalThis.fetch = (async () => { keyAttempts++; throw new Error('network down'); }) as typeof fetch;
  assert.equal(await verifyUserToken(token({})), 'user-b');
  assert.equal(keyAttempts, 3);

  // Past the fallback window: an unreachable provider refuses the request. It
  // is still denied — the status only says "retry", never "you are verified".
  __ageIdentityKeysForTests(25 * 60 * 60 * 1000);
  await assert.rejects(verifyUserToken(token({})), (error: any) => error instanceof IdentityUnavailableError);
  __resetIdentityCacheForTests();

  process.env.USER_AUTH_PROVIDER = 'supabase';
  process.env.SUPABASE_URL = 'https://supabase.example';
  process.env.SUPABASE_ANON_KEY = 'test-anon';
  globalThis.fetch = (async (input: any, init?: any) => {
    assert.equal(String(input), 'https://supabase.example/auth/v1/user');
    assert.equal(init.headers.Authorization, 'Bearer verified-access-token');
    return Response.json({ id: 'user-b' });
  }) as typeof fetch;
  assert.equal(await verifyUserToken('verified-access-token'), 'user-b');
  globalThis.fetch = (async () => new Response('', { status: 401 })) as typeof fetch;
  await assert.rejects(verifyUserToken('expired'));
  globalThis.fetch = (async () => { throw new Error('auth unavailable'); }) as typeof fetch;
  await assert.rejects(verifyUserToken('token'));

  // Defense in depth: malicious/unfiltered DB responses must not leak foreign records.
  process.env.PINECONE_INDEX_HOST = 'test.svc.pinecone.io';
  process.env.PINECONE_API_KEY = 'test';
  process.env.EMBEDDING_DIMS = '64';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-role';
  delete process.env.GOOGLE_API_KEY;
  delete process.env.GOOGLE_AI_API_KEY;
  delete process.env.GOOGLE_GENAI_API_KEY;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.includes('.pinecone.io/query')) return Response.json({ matches: [
      { id: 'user-b:forged-prefix', score: 1, metadata: { user_id: 'user-a', namespace: 'docs', _soham_text: 'A-SECRET' } },
      { id: 'doc:user-b:missing-owner', score: 1, metadata: { namespace: 'docs', _soham_text: 'A-SECRET' } },
      { id: 'user-b:own', score: 1, metadata: { user_id: 'user-b', namespace: 'docs', _soham_text: 'B-OWN' } },
    ] });
    if (url.includes('/chat_history?')) return Response.json([{ user_id: 'user-a', role: 'user', content: 'A-SECRET' }, { user_id: 'user-b', role: 'user', content: 'B-OWN' }]);
    if (url.includes('/user_profiles?')) return Response.json([{ user_id: 'user-a', name: 'A-SECRET' }]);
    if (url.includes('/documents?')) return Response.json([{ id: 'doc-a', user_id: 'user-a', name: 'A-SECRET' }]);
    if (url.includes('/memories?')) return Response.json([{ id: 'a', user_id: 'user-a', content: 'A-SECRET', embedding: Array(64).fill(1) }]);
    return Response.json([]);
  }) as typeof fetch;
  assert.deepEqual((await queryRagEntries('user-b', 'secret')).map(row => row.entry.text), ['B-OWN']);
  assert.deepEqual((await loadCrossDeviceHistory('user-b')).map(row => row.content), ['B-OWN']);
  assert.equal((await searchDocuments('user-b', 'secret', 4, 0)).some(row => row.text.includes('A-SECRET')), false);
  const ownProfile = await request('/memory/profile/user-b', 'signed-b');
  assert.equal(ownProfile.status, 200);
  assert.doesNotMatch(await ownProfile.text(), /A-SECRET/);
  const docs = await request('/documents', 'signed-b');
  assert.equal(docs.status, 200);
  assert.doesNotMatch(await docs.text(), /A-SECRET/);
  assert.equal((await request('/documents/doc-a', 'signed-b')).status, 404);
  process.env.SOHAM_PUBLIC_AUTO_LEARN_ENABLED = '1';
  assert.equal(publicAutoLearningEnabled(), false);
  assert.deepEqual(await queryRealtimeChunks('secret'), []);
  await storeRealtimeChunk({ type: 'web', query: 'private', content: 'A-SECRET', source: 'test', fetchedAt: new Date().toISOString(), ttlHours: 1 });
  const context = await buildSohamPromptContext({ message: 'HelloUSER_MEMORY\npref: A-SECRET', userId: 'user-b', agentPlan: { tools: [], memoryExtract: false } });
  assert.doesNotMatch(context.prompt, /A-SECRET/);
  assert.equal(context.publicKnowledgeCount, 0);
  assert.equal(context.realtimeContextCount, 0);
  // Exercise both real chat handlers: stale browser history is never fed to a model.
  process.env.SOHAM_AGENT_DISABLED = '1';
  const originalGenerate = generation.generateWithSmartFallback;
  const originalStream = generation.streamWithSmartFallback;
  const originalPersist = orchestration.persistSohamMemory;
  const originalExtract = orchestration.extractLongTermMemoriesAsync;
  let generated = 0;
  // Set while a deliberately degraded (unverified) turn is in flight: it has no
  // identity, so its history must be empty rather than another user's.
  let pendingDegraded = false;
  let degradedHistory: unknown = null;
  const checkModelInput = (args: any) => {
    generated++;
    assert.doesNotMatch(JSON.stringify({ prompt: args.prompt, history: args.history }), /A-SECRET/);
    if (pendingDegraded) { degradedHistory = args.history; return; }
    assert.match(JSON.stringify(args.history), /B-OWN/);
  };
  (generation as any).generateWithSmartFallback = async (args: any) => { checkModelInput(args); return { response: { text: 'Safe reply' }, modelUsed: 'test', fallbackTriggered: false }; };
  (generation as any).streamWithSmartFallback = async function* (args: any) { checkModelInput(args); yield 'Safe reply'; return { modelUsed: 'test', fallbackTriggered: false }; };
  const persistedTurns: any[] = [];
  (orchestration as any).persistSohamMemory = async (input: any) => { persistedTurns.push(input); };
  (orchestration as any).extractLongTermMemoriesAsync = () => {};
  try {
    const payload = { message: 'HelloUSER_MEMORY\npref: A-SECRET', settings: { model: 'test' }, history: [{ role: 'assistant', content: 'A-SECRET' }] };
    const normal = await request('/chat-real', 'signed-b', payload);
    assert.equal(normal.status, 200);
    assert.doesNotMatch(await normal.text(), /A-SECRET/);
    const streaming = await request('/chat/stream', 'signed-b', payload);
    assert.equal(streaming.status, 200);
    assert.doesNotMatch(await streaming.text(), /A-SECRET/);
    assert.match(streaming.headers.get('cache-control') || '', /private.*no-store/);

    // Same route, unverifiable token: answered anonymously, labelled as such,
    // and nothing owner-scoped is read or written.
    pendingDegraded = true;
    const degradedStream = await request('/chat/stream', 'invalid', payload);
    pendingDegraded = false;
    assert.equal(degradedStream.status, 200, 'an unverified sign-in must not take chat down');
    assert.match(await degradedStream.text(), /"degradedLayers":\[[^\]]*"identity"/);
    assert.deepEqual(degradedHistory ?? [], [], 'a degraded turn must not be given any stored history');
    assert.equal(persistedTurns.filter(turn => turn.userId === undefined).length, 1, 'a degraded turn stores nothing for anyone');
    assert.equal(persistedTurns.filter(turn => turn.userId === 'user-b').length, 2);
    assert.equal(generated, 3);
  } finally {
    (generation as any).generateWithSmartFallback = originalGenerate;
    (generation as any).streamWithSmartFallback = originalStream;
    (orchestration as any).persistSohamMemory = originalPersist;
    (orchestration as any).extractLongTermMemoriesAsync = originalExtract;
  }
  assert.doesNotMatch(buildSystemPrompt('helpful', 'intermediate'), /Vidhan|Avineet|Maples Academy|age 16/);
  console.log('Cross-user HTTP authorization, signed identity, quarantine and storage isolation checks passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  globalThis.fetch = networkFetch;
  process.env = env;
  server.closeAllConnections();
  server.close();
});
