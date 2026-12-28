const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const { Database } = require('node:sqlite');

const app = express();
const PORT = 3000;
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

const db = new Database(path.join(__dirname, 'app.db'));
console.log("node:sqlite 数据库就绪");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password TEXT NOT NULL,
  nickname TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS friends (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_a TEXT NOT NULL,
  user_b TEXT NOT NULL,
  status TEXT NOT NULL,
  UNIQUE(user_a, user_b)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_user TEXT NOT NULL,
  to_user TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  is_read INTEGER DEFAULT 0
);
`);

const online = new Map(); // username -> Set<ws>

// 根据用户名查昵称
function getNick(username) {
  const row = db.prepare(`SELECT nickname FROM users WHERE username = ?`).get(username);
  return row ? row.nickname : username;
}

// 注册
app.post('/api/register', (req, res) => {
  const { username, password, nickname } = req.body;
  if (!username || !password || !nickname) {
    return res.json({ ok: false, msg: '全部字段不能为空' });
  }
  try {
    const stmt = db.prepare(`INSERT INTO users (username, password, nickname) VALUES (?, ?, ?)`);
    stmt.run(username, password, nickname);
    res.json({ ok: true, msg: '注册成功' });
  } catch (e) {
    res.json({ ok: false, msg: '用户名已存在' });
  }
});

// 登录
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const stmt = db.prepare(`SELECT * FROM users WHERE username=? AND password=?`);
  const row = stmt.get(username, password);
  if (!row) return res.json({ ok: false, msg: '账号或密码错误' });
  res.json({ ok: true, user: { username: row.username, nickname: row.nickname } });
});

// 发送好友申请
app.post('/api/friend-request', (req, res) => {
  const { from, to } = req.body;
  const targetName = to.trim();
  if (!targetName) return res.json({ ok: false, msg: '请填写对方用户名' });
  if (from === targetName) return res.json({ ok: false, msg: '不能添加自己' });

  const target = db.prepare(`SELECT * FROM users WHERE username=?`).get(targetName);
  if (!target) {
    return res.json({ ok: false, msg: '该用户不存在，无法发送好友申请' });
  }

  const exist = db.prepare(`
    SELECT * FROM friends
    WHERE (user_a=? AND user_b=?) OR (user_a=? AND user_b=?)
  `).get(from, targetName, targetName, from);
  if (exist) {
    return res.json({ ok: false, msg: '已经申请过或者已是好友' });
  }

  try {
    const stmt = db.prepare(`INSERT INTO friends (user_a, user_b, status) VALUES (?, ?, 'pending')`);
    stmt.run(from, targetName);
    res.json({ ok: true, msg: '好友申请已发送' });
  } catch (e) {
    res.json({ ok: false, msg: '已经申请过或者已是好友' });
  }
});

function isFriend(u1, u2) {
  const r = db.prepare(`
    SELECT * FROM friends
    WHERE ((user_a=? AND user_b=?) OR (user_a=? AND user_b=?)) AND status = 'accept'
  `).get(u1, u2, u2, u1);
  return !!r;
}

// 同意/拒绝好友申请
app.post('/api/friend-handle', (req, res) => {
  const { id, action } = req.body;
  const row = db.prepare(`SELECT * FROM friends WHERE id=?`).get(id);
  if (!row) return res.json({ ok: false, msg: '记录不存在' });

  const status = action === 'accept' ? 'accept' : 'reject';
  db.prepare(`UPDATE friends SET status=? WHERE id=?`).run(status, id);

  if (action === 'accept') {
    [row.user_a, row.user_b].forEach(u => {
      const sockets = online.get(u);
      if (sockets) sockets.forEach(ws => ws.send(JSON.stringify({ type: 'friendAccepted' })));
    });
  }
  res.json({ ok: true });
});

// 好友列表
app.get('/api/friends/:username', (req, res) => {
  const u = req.params.username;
  const all = db.prepare(`
    SELECT f.*,
      CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END AS otherUser,
      us.nickname AS otherNickname
    FROM friends f
    LEFT JOIN users us ON us.username = (CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END)
    WHERE f.user_a = ? OR f.user_b = ?
  `).all(u, u, u, u);

  const result = all.map(item => {
    const other = item.otherUser;
    const unreadRow = db.prepare(
      `SELECT COUNT(*) AS cnt FROM messages WHERE to_user=? AND from_user=? AND is_read=0`
    ).get(u, other);
    return {
      ...item,
      isOnline: online.has(other) && online.get(other).size > 0,
      unreadCount: unreadRow ? unreadRow.cnt : 0
    };
  });
  res.json({ ok: true, data: result });
});

// 获取私聊消息，带上发送者昵称
app.get('/api/chat', (req, res) => {
  const { a, b } = req.query;
  if (!isFriend(a, b)) return res.json({ ok: false, msg: "你们还不是好友" });
  const msgs = db.prepare(`
    SELECT m.*, u.nickname AS fromNick
    FROM messages m
    LEFT JOIN users u ON m.from_user = u.username
    WHERE (from_user = ? AND to_user = ?) OR (from_user = ? AND to_user = ?)
    ORDER BY created_at ASC
  `).all(a, b, b, a);
  db.prepare(`UPDATE messages SET is_read=1 WHERE to_user=? AND from_user=?`).run(a, b);
  res.json({ ok: true, data: msgs });
});

wss.on('connection', (ws) => {
  let currentUser = null;
  console.log("有客户端连接");

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw);
      if (msg.type === 'loginBind') {
        currentUser = msg.username;
        if (!online.has(currentUser)) online.set(currentUser, new Set());
        online.get(currentUser).add(ws);
        console.log(`${currentUser} 上线`);
        ws.send(JSON.stringify({ type: 'bindOk' }));
      } else if (msg.type === 'chat') {
        const { from, to, content } = msg;
        if (!isFriend(from, to)) {
          ws.send(JSON.stringify({ type: 'error', msg: "非好友不能发送私聊" }));
          return;
        }
        const time = new Date().toISOString();
        db.prepare(`INSERT INTO messages (from_user, to_user, content, created_at) VALUES (?, ?, ?, ?)`)
          .run(from, to, content, time);

        const fromNick = getNick(from);
        const payload = {
          type: 'chat',
          from,
          fromNick,
          to,
          content,
          created_at: time
        };

        // 推送给接收方
        const targetSockets = online.get(to);
        if (targetSockets) {
          targetSockets.forEach(s => s.send(JSON.stringify(payload)));
        }
        // 回发给发送方自己
        const selfSockets = online.get(from);
        if (selfSockets) {
          selfSockets.forEach(s => s.send(JSON.stringify(payload)));
        }
      }
    } catch (err) {
      console.error(err);
    }
  });

  ws.on('close', () => {
    if (currentUser) {
      const sockets = online.get(currentUser);
      if (sockets) {
        sockets.delete(ws);
        if (sockets.size === 0) {
          online.delete(currentUser);
          console.log(`${currentUser} 完全下线`);
        }
      }
    }
    console.log("一个客户端断开");
  });
});

server.listen(PORT, () => {
  console.log(`服务启动，端口：${PORT}`);
  console.log(`本机访问：http://127.0.0.1:${PORT}`);
});