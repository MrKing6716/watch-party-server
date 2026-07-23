const http = require('http');
const WebSocket = require('ws');

const PORT = process.env.PORT || 8787;
const ROOM_CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const rooms = new Map();

function genRoomCode() {
  let code;
  do {
    code = '';
    for (let i = 0; i < 6; i++) code += ROOM_CODE_CHARS[Math.floor(Math.random() * ROOM_CODE_CHARS.length)];
  } while (rooms.has(code));
  return code;
}

function genClientId() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function send(ws, msg) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function broadcast(room, msg, exceptId) {
  for (const [id, client] of room.clients) {
    if (id === exceptId) continue;
    send(client.ws, msg);
  }
}

function participantNames(room) {
  return [...room.clients.values()].map((c) => c.name);
}

function closeRoom(roomCode, reason) {
  const room = rooms.get(roomCode);
  if (!room) return;
  broadcast(room, { type: 'host-left', reason });
  rooms.delete(roomCode);
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('watch-party relay: ok, rooms=' + rooms.size);
});

const wss = new WebSocket.Server({ server });

wss.on('connection', (ws) => {
  ws.id = genClientId();
  ws.roomCode = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }

    if (data.type === 'create') {
      const name = (data.name || 'Хост').slice(0, 24);
      const roomCode = genRoomCode();
      const room = {
        hostId: ws.id,
        clients: new Map([[ws.id, { ws, name }]]),
        state: { url: '', kind: null, playing: false, time: 0 },
      };
      rooms.set(roomCode, room);
      ws.roomCode = roomCode;
      send(ws, { type: 'created', room: roomCode, names: participantNames(room) });
      return;
    }

    if (data.type === 'join') {
      const roomCode = (data.room || '').toUpperCase().trim();
      const room = rooms.get(roomCode);
      if (!room) { send(ws, { type: 'error', message: 'Комната не найдена' }); return; }
      const name = (data.name || 'Гость').slice(0, 24);
      room.clients.set(ws.id, { ws, name });
      ws.roomCode = roomCode;
      broadcast(room, { type: 'system', text: `${name} присоединился(-ась)` }, ws.id);
      broadcast(room, { type: 'peers', names: participantNames(room) });
      send(ws, {
        type: 'joined',
        room: roomCode,
        names: participantNames(room),
        state: room.state,
      });
      return;
    }

    const room = rooms.get(ws.roomCode);
    if (!room) return;
    const me = room.clients.get(ws.id);
    if (!me) return;
    const isHost = ws.id === room.hostId;

    if (data.type === 'chat') {
      const text = String(data.text || '').slice(0, 500);
      if (!text) return;
      broadcast(room, { type: 'chat', name: me.name, text }, ws.id);
      return;
    }

    if (data.type === 'video-set' && isHost) {
      room.state = { url: data.url, kind: data.kind, playing: false, time: 0 };
      broadcast(room, { type: 'video-set', url: data.url, kind: data.kind }, ws.id);
      return;
    }

    if (data.type === 'sync' && isHost) {
      room.state.time = typeof data.time === 'number' ? data.time : room.state.time;
      if (data.action === 'play') room.state.playing = true;
      if (data.action === 'pause') room.state.playing = false;
      if (typeof data.playing === 'boolean') room.state.playing = data.playing;
      broadcast(room, { type: 'sync', action: data.action, time: data.time, playing: room.state.playing }, ws.id);
      return;
    }
  });

  ws.on('close', () => {
    const room = rooms.get(ws.roomCode);
    if (!room) return;
    if (ws.id === room.hostId) {
      closeRoom(ws.roomCode, 'host-disconnected');
      return;
    }
    const me = room.clients.get(ws.id);
    room.clients.delete(ws.id);
    if (me) {
      broadcast(room, { type: 'system', text: `${me.name} вышел(-ла)` });
      broadcast(room, { type: 'peers', names: participantNames(room) });
    }
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.on('close', () => clearInterval(heartbeat));

server.listen(PORT, '0.0.0.0', () => {
  console.log('Relay server listening on port ' + PORT);
});
