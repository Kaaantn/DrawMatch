const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// In-memory state
const queue = [];   // { id, nickname, fingerprint, preview, joinedAt }
const rooms = {};   // roomId -> { users, messages, score, drawings }

const ADMIN_TOKEN = Buffer.from('admin:admin123').toString('base64');

// ─── Similarity (IoU of dark pixels) ───────────────────────────────────────
function calcSimilarity(f1, f2) {
  if (!f1 || !f2 || f1.length !== f2.length) return 0;
  let relevant = 0, matching = 0;
  for (let i = 0; i < f1.length; i++) {
    const d1 = f1[i] < 200;
    const d2 = f2[i] < 200;
    if (d1 || d2) {
      relevant++;
      if (d1 === d2) matching++;
    }
  }
  if (relevant < 30) return 0; // too few drawn pixels
  return Math.round((matching / relevant) * 100);
}

// ─── Admin API ──────────────────────────────────────────────────────────────
app.post('/api/admin/login', (req, res) => {
  const { username, password } = req.body;
  if (username === 'admin' && password === 'admin123') {
    res.json({ ok: true, token: ADMIN_TOKEN });
  } else {
    res.status(401).json({ ok: false });
  }
});

app.get('/api/admin/stats', (req, res) => {
  if (req.headers['authorization'] !== ADMIN_TOKEN) {
    return res.status(401).json({ ok: false });
  }
  res.json({
    online: io.sockets.sockets.size,
    waiting: queue.length,
    rooms: Object.keys(rooms).length,
    queueList: queue.map(u => ({
      nickname: u.nickname,
      waiting: Math.round((Date.now() - u.joinedAt) / 1000)
    })),
    roomList: Object.entries(rooms).map(([id, r]) => ({
      id: id.slice(-8),
      users: r.users.map(u => u.nickname),
      score: r.score,
      messages: r.messages.length
    }))
  });
});

// ─── Socket.io ─────────────────────────────────────────────────────────────
io.on('connection', (socket) => {

  socket.on('scan', ({ nickname, fingerprint, preview }) => {
    // Find best matching candidate in queue
    let best = null, bestScore = 0, bestIdx = -1;

    for (let i = 0; i < queue.length; i++) {
      if (queue[i].id === socket.id) continue;
      const score = calcSimilarity(fingerprint, queue[i].fingerprint);
      if (score > bestScore) {
        bestScore = score;
        best = queue[i];
        bestIdx = i;
      }
    }

    // 30sn+ bekliyorsa herkesle eşleş, yoksa min %5 benzerlik yeterli
    const waitingTooLong = best && (Date.now() - best.joinedAt) > 30000;
    if (best && (bestScore >= 5 || waitingTooLong)) {
      // Match found
      queue.splice(bestIdx, 1);
      const roomId = 'room_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);

      const users = [
        { id: best.id, nickname: best.nickname },
        { id: socket.id, nickname }
      ];

      rooms[roomId] = {
        users,
        messages: [],
        score: bestScore,
        drawings: {
          [best.id]: best.preview,
          [socket.id]: preview
        }
      };

      socket.join(roomId);
      const partnerSocket = io.sockets.sockets.get(best.id);
      if (partnerSocket) partnerSocket.join(roomId);

      io.to(roomId).emit('matched', {
        roomId,
        score: bestScore,
        drawings: rooms[roomId].drawings,
        users: users.map(u => ({ id: u.id, nickname: u.nickname }))
      });

    } else {
      // No match yet, add to queue
      const existing = queue.findIndex(u => u.id === socket.id);
      if (existing !== -1) queue.splice(existing, 1);
      queue.push({ id: socket.id, nickname, fingerprint, preview, joinedAt: Date.now() });
      socket.emit('waiting');
    }
  });

  socket.on('cancel_scan', () => {
    const idx = queue.findIndex(u => u.id === socket.id);
    if (idx !== -1) queue.splice(idx, 1);
  });

  socket.on('chat_message', ({ roomId, text }) => {
    const room = rooms[roomId];
    if (!room) return;
    const user = room.users.find(u => u.id === socket.id);
    if (!user) return;
    const clean = String(text).trim().slice(0, 500);
    if (!clean) return;

    const msg = { from: user.nickname, text: clean, ts: Date.now() };
    room.messages.push(msg);
    if (room.messages.length > 300) room.messages.shift();
    io.to(roomId).emit('chat_message', msg);
  });

  socket.on('leave_room', ({ roomId }) => {
    if (rooms[roomId]) {
      socket.to(roomId).emit('partner_left');
      delete rooms[roomId];
    }
    socket.leave(roomId);
  });

  socket.on('disconnect', () => {
    const qi = queue.findIndex(u => u.id === socket.id);
    if (qi !== -1) queue.splice(qi, 1);

    for (const [roomId, room] of Object.entries(rooms)) {
      if (room.users.some(u => u.id === socket.id)) {
        socket.to(roomId).emit('partner_left');
        delete rooms[roomId];
        break;
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`DrawMatch running → http://localhost:${PORT}`);
});
