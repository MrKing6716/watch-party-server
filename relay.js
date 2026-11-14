const http = require('node:http');
const crypto = require('node:crypto');
const WebSocket = require('ws');
const { verifyAdminToken } = require('./admin-auth');

function createRelay({ adminPublicKey } = {}) {
  const rooms = new Map();
  const usedTickets = new Map();
  const ROOM_CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  function genRoomCode() {
    let code;
    do { code = Array.from({ length: 6 }, () => ROOM_CODE_CHARS[crypto.randomInt(ROOM_CODE_CHARS.length)]).join(''); } while (rooms.has(code));
    return code;
  }
  function send(ws, message) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); }
  function broadcast(room, message, exceptId) { for (const [id, client] of room.clients) if (id !== exceptId) send(client.ws, message); }
  function participantNames(room) { return [...room.clients.values()].map(client => client.name); }
  function closeRoom(code, reason) {
    const room = rooms.get(code); if (!room) return;
    broadcast(room, { type: 'host-left', reason });
    for (const client of room.clients.values()) client.ws.roomCode = null;
    rooms.delete(code);
  }
  function leaveRoom(ws) {
    const code = ws.roomCode, room = rooms.get(code); ws.roomCode = null;
    if (!room) return;
    if (room.hostId === ws.id) { closeRoom(code, 'host-disconnected'); return; }
    const member = room.clients.get(ws.id); room.clients.delete(ws.id);
    if (member) {
      broadcast(room, { type: 'system', text: ws.isAdmin ? 'Администратор вышел из комнаты.' : `${member.name} вышел(-ла)` });
      broadcast(room, { type: 'peers', names: participantNames(room) });
    }
  }
  function snapshot() {
    const activeRooms = [...rooms.entries()].map(([code, room]) => {
      const members = [...room.clients.entries()].map(([id, client]) => ({ id, name: client.name, isHost: id === room.hostId, isAdmin: !!client.ws.isAdmin }));
      return { code, createdAt: room.createdAt, hostName: room.clients.get(room.hostId)?.name || 'Хост',
        participants: members.filter(member => !member.isAdmin).length, members, video: { ...room.state } };
    }).sort((a, b) => b.createdAt - a.createdAt);
    return { generatedAt: Date.now(), online: [...wss.clients].filter(ws => ws.readyState === WebSocket.OPEN && !ws.isAdmin).length,
      inRooms: activeRooms.reduce((sum, room) => sum + room.participants, 0), roomCount: activeRooms.length, rooms: activeRooms };
  }
  const server = http.createServer((req, res) => {
    res.setHeader('X-Watch-Party-Version', '2');
    res.setHeader('Cache-Control', 'no-store');
    const pathname = new URL(req.url, 'http://relay.local').pathname;
    if (pathname.startsWith('/admin/')) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      const token = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(req.headers.authorization || '')?.[1];
      if (!verifyAdminToken(token, adminPublicKey, 'rooms:list')) { res.writeHead(401); res.end(JSON.stringify({ error: 'unauthorized' })); return; }
      if (pathname !== '/admin/rooms' || req.method !== 'GET') { res.writeHead(404); res.end(JSON.stringify({ error: 'not-found' })); return; }
      res.writeHead(200); res.end(JSON.stringify(snapshot())); return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('watch-party relay: ok, rooms=' + rooms.size);
  });
  const wss = new WebSocket.Server({ server, maxPayload: 16384 });
  wss.on('connection', ws => {
    ws.id = crypto.randomUUID(); ws.roomCode = null; ws.isAlive = true; ws.isAdmin = false;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});
    ws.on('message', raw => {
      let data; try { data = JSON.parse(raw); } catch { return; }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;
      if (data.type === 'create') {
        leaveRoom(ws); ws.isAdmin = false;
        const name = String(data.name || 'Хост').slice(0, 24), code = genRoomCode();
        const room = { hostId: ws.id, createdAt: Date.now(), clients: new Map([[ws.id, { ws, name }]]), state: { url: '', kind: null, playing: false, time: 0 } };
        rooms.set(code, room); ws.roomCode = code;
        send(ws, { type: 'created', room: code, names: participantNames(room) }); return;
      }
      if (data.type === 'join' || data.type === 'admin-join') {
        const code = String(data.room || '').toUpperCase().trim();
        let claims = null;
        if (data.type === 'admin-join') {
          claims = verifyAdminToken(data.ticket, adminPublicKey, 'room:join');
          if (!claims || claims.room !== code || usedTickets.has(claims.jti)) { send(ws, { type: 'error', message: 'Доступ администратора не подтверждён.' }); return; }
        }
        const room = rooms.get(code);
        if (!room) { send(ws, { type: 'error', message: 'Комната не найдена' }); return; }
        if (ws.roomCode) { send(ws, { type: 'error', message: 'Сначала выйдите из текущей комнаты.' }); return; }
        if (claims) usedTickets.set(claims.jti, claims.exp);
        ws.isAdmin = !!claims;
        const name = ws.isAdmin ? '🛡 Администратор' : String(data.name || 'Гость').slice(0, 24);
        room.clients.set(ws.id, { ws, name }); ws.roomCode = code;
        broadcast(room, { type: 'system', text: ws.isAdmin ? 'Администратор вошёл в комнату.' : `${name} присоединился(-ась)` }, ws.id);
        broadcast(room, { type: 'peers', names: participantNames(room) });
        send(ws, { type: 'joined', room: code, names: participantNames(room), state: room.state, isAdmin: ws.isAdmin }); return;
      }
      const room = rooms.get(ws.roomCode), me = room?.clients.get(ws.id);
      if (!room || !me) return;
      const isHost = ws.id === room.hostId;
      if (data.type === 'chat') {
        const text = String(data.text || '').slice(0, 500);
        if (text.trim()) broadcast(room, { type: 'chat', name: me.name, text }, ws.id);
      } else if (data.type === 'video-set' && isHost) {
        if (typeof data.url !== 'string' || data.url.length > 4096 || !['direct', 'youtube', 'other'].includes(data.kind)) return;
        try { if (!['http:', 'https:'].includes(new URL(data.url).protocol)) return; } catch { return; }
        room.state = { url: data.url, kind: data.kind, playing: false, time: 0 };
        broadcast(room, { type: 'video-set', url: data.url, kind: data.kind }, ws.id);
      } else if (data.type === 'sync' && isHost) {
        if (!['play', 'pause', 'seek', 'timeupdate'].includes(data.action) || !Number.isFinite(data.time) || data.time < 0) return;
        room.state.time = data.time;
        if (data.action === 'play') room.state.playing = true;
        if (data.action === 'pause') room.state.playing = false;
        if (typeof data.playing === 'boolean') room.state.playing = data.playing;
        broadcast(room, { type: 'sync', action: data.action, time: data.time, playing: room.state.playing }, ws.id);
      }
    });
    ws.on('close', () => leaveRoom(ws));
  });
  const heartbeat = setInterval(() => {
    const now = Math.floor(Date.now() / 1000);
    for (const [ticket, expiry] of usedTickets) if (expiry <= now) usedTickets.delete(ticket);
    for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); }
  }, 30000);
  heartbeat.unref(); server.on('close', () => clearInterval(heartbeat));
  return { server, wss };
}
module.exports = { createRelay };
