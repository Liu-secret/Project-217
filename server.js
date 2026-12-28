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
  status TEXT NOT NULL, -- pending / accept / reject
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

// 在线用户：username -> ws
const online = new Map();
// 未读计数：{接收者: {发送者: 数量}}
const unreadMap = new Map();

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
  if (from === to) return res.json({ ok: false, msg: '不能加自己' });
  try {
    const stmt = db.prepare(`INSERT INTO friends (user_a, user_b, status) VALUES (?, ?, 'pending')`);
    stmt.run(from, to);
    res.json({ ok: true, msg: '好友申请已发送' });
  } catch (e) {
    res.json({ ok: false, msg: '已经申请过或者已是好友' });
  }
});

// 同意/拒绝好友申请
app.post('/api/friend-handle', (req, res) => {
  const { id, action } = req.body;
  const status = action === 'accept' ? 'accept' : 'reject';
  db.prepare(`UPDATE friends SET status=? WHERE id=?`).run(status, id);
  res.json({ ok: true });
});

// 获取好友列表 + 在线状态
app.get('/api/friends/:username', (req, res) => {
  const u = req.params.username;
  const all = db.prepare(`
    SELECT * FROM friends WHERE (user_a = ? OR user_b = ?)
  `).all(u, u);
  const result = all.map(item => {
    const other = item.user_a === u ? item.user_b : item.user_a;
    return {
      ...item,
      otherUser: other,
      isOnline: online.has(other)
    };
  });
  res.json({ ok: true, data: result });
});

// 获取私聊消息，并且标记已读
app.get('/api/chat', (req, res) => {
  const { a, b } = req.query;
  const msgs = db.prepare(`
    SELECT * FROM messages
    WHERE (from_user = ? AND to_user = ?) OR (from_user = ? AND to_user = ?)
    ORDER BY created_at ASC
  `).all(a, b, b, a);
  // 打开对话，把对方发给我的消息标记为已读
  db.prepare(`UPDATE messages SET is_read=1 WHERE to_user=? AND from_user=?`).run(a, b);
  // 清空内存里的未读计数
  if (unreadMap.has(a)) {
    unreadMap.get(a).delete(b);
  }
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
        online.set(currentUser, ws);
        if (!unreadMap.has(currentUser)) unreadMap.set(currentUser, new Map());
        console.log(`${currentUser} 上线`);
        ws.send(JSON.stringify({ type: 'bindOk' }));
      } else if (msg.type === 'chat') {
        const { from, to, content } = msg;
        const time = new Date().toISOString();
        db.prepare(`INSERT INTO messages (from_user, to_user, content, created_at) VALUES (?, ?, ?, ?)`).run(from, to, content, time);

        // 未读计数 +1
        const userUnread = unreadMap.get(to);
        if (userUnread) {
          userUnread.set(from, (userUnread.get(from) || 0) + 1);
        }

        const targetWs = online.get(to);
        if (targetWs) {
          targetWs.send(JSON.stringify({
            type: 'chat',
            from,
            to,
            content,
            created_at: time,
            unread: userUnread?.get(from) || 0
          }));
        }
      }
    } catch (err) {
      console.error(err);
    }
  });

  ws.on('close', () => {
    if (currentUser) {
      online.delete(currentUser);
      console.log(`${currentUser} 下线`);
    }
    console.log("客户端断开");
  });
});

server.listen(PORT, () => {
  console.log(`服务启动，端口：${PORT}`);
  console.log(`本机访问：http://127.0.0.1:${PORT}`);
});