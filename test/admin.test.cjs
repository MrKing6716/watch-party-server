const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const WebSocket = require('ws');
const { createRelay } = require('../relay');
const { ADMIN_ISSUER, ADMIN_AUDIENCE } = require('../admin-auth');
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
function token(overrides = {}, signer = keys.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const value = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iss: ADMIN_ISSUER, aud: ADMIN_AUDIENCE, scope: 'rooms:list', sub: 'owner', iat: now, exp: now + 45, jti: crypto.randomUUID(), ...overrides });
  return value + '.' + crypto.sign('RSA-SHA256', Buffer.from(value), signer).toString('base64url');
}
async function setup(t) {
  const relay = createRelay({ adminPublicKey: keys.publicKey });
  relay.server.listen(0, '127.0.0.1'); await once(relay.server, 'listening');
  const origin = 'http://127.0.0.1:' + relay.server.address().port;
  t.after(async () => { for (const ws of relay.wss.clients) ws.terminate(); relay.wss.close(); await new Promise(resolve => relay.server.close(resolve)); });
  return { origin, snapshot: async () => (await fetch(origin + '/admin/rooms', { headers: { Authorization: 'Bearer ' + token() } })).json(), connect: async () => {
    const ws = new WebSocket(origin.replace('http:', 'ws:')); const messages = []; const waiters = new Set();
    ws.on('message', raw => { messages.push(JSON.parse(raw)); for (const check of waiters) check(); });
    await once(ws, 'open');
    return { ws, send: message => ws.send(JSON.stringify(message)), next: (type, predicate = () => true) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiters.delete(check); reject(new Error('Missing message ' + type)); }, 3000);
      function check() { const index = messages.findIndex(message => message.type === type && predicate(message)); if (index < 0) return; clearTimeout(timer); waiters.delete(check); resolve(messages.splice(index, 1)[0]); }
      waiters.add(check); check();
    }) };
  } };
}
test('admin list rejects anonymous, malformed, expired, wrong-scope and wrong-key tokens', async t => {
  const app = await setup(t);
  const invalid = ['', 'abc.def.xyz', token({ exp: Math.floor(Date.now() / 1000) - 1 }), token({ scope: 'room:join' }), token({ iss: 'https://other.example' }), token({ iat: Math.floor(Date.now() / 1000) + 120, exp: Math.floor(Date.now() / 1000) + 150 }), token({}, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey)];
  for (const value of invalid) assert.equal((await fetch(app.origin + '/admin/rooms', { headers: { Authorization: 'Bearer ' + value } })).status, 401);
  assert.deepEqual((await app.snapshot()).rooms, []);
});
test('counts live viewers and rooms; moderator joins visibly with a single-use room-bound ticket', async t => {
  const app = await setup(t);
  const host = await app.connect(); host.send({ type: 'create', name: 'Ведущий' }); const created = await host.next('created');
  const guest = await app.connect(); guest.send({ type: 'join', room: created.room, name: 'Зритель' }); await guest.next('joined');
  const moderator = await app.connect();
  let state = await app.snapshot(); assert.equal(state.online, 3); assert.equal(state.inRooms, 2); assert.equal(state.roomCount, 1);
  const joinToken = token({ scope: 'room:join', room: created.room });
  moderator.send({ type: 'admin-join', room: created.room, ticket: joinToken });
  assert.equal((await moderator.next('joined')).isAdmin, true);
  assert.equal((await host.next('system', message => message.text.includes('Администратор'))).text, 'Администратор вошёл в комнату.');
  state = await app.snapshot(); assert.equal(state.online, 2); assert.equal(state.inRooms, 2); assert.equal(state.rooms[0].members.filter(member => member.isAdmin).length, 1);
  const replay = await app.connect(); replay.send({ type: 'admin-join', room: created.room, ticket: joinToken }); await replay.next('error');
  replay.send({ type: 'admin-join', room: created.room, ticket: token({ scope: 'room:join', room: 'AAAAAA' }) }); await replay.next('error');
  replay.send({ type: 'admin-join', room: created.room, ticket: 'forged' }); await replay.next('error');
  assert.equal((await app.snapshot()).rooms[0].members.length, 3);
  moderator.send({ type: 'chat', text: 'Проверка комнаты' }); assert.equal((await host.next('chat')).name, '🛡 Администратор');
  host.ws.close(); await guest.next('host-left'); await moderator.next('host-left'); assert.equal((await app.snapshot()).roomCount, 0);
});
test('existing viewers keep chat and host video control; moderator cannot take over playback', async t => {
  const app = await setup(t); const host = await app.connect(); host.send({ type: 'create', name: 'Host' }); const { room } = await host.next('created');
  const guest = await app.connect(); guest.send({ type: 'join', room, name: 'Guest' }); const joined = await guest.next('joined'); assert.equal(joined.isAdmin, false);
  host.send({ type: 'video-set', kind: 'direct', url: 'https://example.com/movie.mp4' }); await guest.next('video-set');
  host.send({ type: 'sync', action: 'play', time: 12, playing: true }); assert.equal((await guest.next('sync')).time, 12);
  guest.send({ type: 'chat', text: 'hello' }); assert.equal((await host.next('chat')).text, 'hello');
  guest.send({ type: 'video-set', kind: 'other', url: 'https://evil.example' });
  const moderator = await app.connect(); moderator.send({ type: 'admin-join', room, ticket: token({ scope: 'room:join', room }) }); await moderator.next('joined');
  moderator.send({ type: 'sync', action: 'pause', time: 0, playing: false }); moderator.send({ type: 'video-set', kind: 'other', url: 'https://evil.example' });
  moderator.send({ type: 'chat', text: 'ordered barrier' }); await host.next('chat');
  assert.deepEqual((await app.snapshot()).rooms[0].video, { url: 'https://example.com/movie.mp4', kind: 'direct', playing: true, time: 12 });
});
test('moving a host into a new room does not leave an orphan room; malformed messages do not crash', async t => {
  const app = await setup(t); const host = await app.connect(); host.send({ type: 'create', name: 'Host' }); await host.next('created');
  host.send(null); host.send([]); host.send({ type: 'create', name: { unusual: true } }); await host.next('created');
  const state = await app.snapshot(); assert.equal(state.roomCount, 1); assert.equal(state.inRooms, 1);
});
