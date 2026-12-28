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

// 清理脏数据（启动时执行一次）
db.exec(`DELETE FROM friends WHERE user_a IS NULL OR user_b IS NULL OR user_a = '' OR user_b = ''`);

const online = new Map();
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

// 发送好友申请：严格校验用户存在
app.post('/api/friend-request', (req, res) => {
  const { from, to } = req.body;
  const targetName = to.trim();
  if (!targetName) return res.json({ ok: false, msg: '请填写对方用户名' });
  if (from === targetName) return res.json({ ok: false, msg: '不能添加自己' });

  // 校验用户是否存在
  const target = db.prepare(`SELECT * FROM users WHERE username=?`).get(targetName);
  if (!target) {
    return res.json({ ok: false, msg: '该用户不存在，无法发送好友申请' });
  }

  // 检查已有关系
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

// 判断两人是否为好友
function isFriend(u1, u2) {
  const r = db.prepare(`
    SELECT * FROM friends
    WHERE ((user_a=? AND user_b=?) OR (user_a=? AND user_b=?)) AND status = 'accept'
  `).get(u1, u2, u2, u1);
  return !!r;
}

// 同意/拒绝好友申请：一方同意，双方互为好友
app.post('/api/friend-handle', (req, res) => {
  const { id, action } = req.body;
  const row = db.prepare(`SELECT * FROM friends WHERE id=?`).get(id);
  if (!row) return res.json({ ok: false, msg: '记录不存在' });

  const status = action === 'accept' ? 'accept' : 'reject';
  db.prepare(`UPDATE friends SET status=? WHERE id=?`).run(status, id);

  if (action === 'accept') {
    // 如果对方反向也发了申请，一并置为同意
    db.prepare(`UPDATE friends SET status='accept' WHERE user_a=? AND user_b=?`)
      .run(row.user_b, row.user_a);
    // 给双方推送好友变更通知
    [row.user_a, row.user_b].forEach(u => {
      const ws = online.get(u);
      if (ws) ws.send(JSON.stringify({ type: 'friendAccepted' }));
    });
  }
  res.json({ ok: true });
});

// 获取好友列表，带上对方昵称
app.get('/api/friends/:username', (req, res) => {
  const u = req.params.username;
  const all = db.prepare(`
    SELECT f.*, u.nickname AS otherNickname, u.username AS otherUser
    FROM friends f
    LEFT JOIN users u ON (
      (f.user_a = ? AND u.username = f.user_b)
      OR (f.user_b = ? AND u.username = f.user_a)
    )
    WHERE (f.user_a = ? OR f.user_b = ?)
  `).all(u, u, u, u);

  const result = all
    .filter(item => item.user_a && item.user_b)
    .map(item => ({
      ...item,
      isOnline: online.has(item.otherUser)
    }));
  res.json({ ok: true, data: result });
});

// 获取私聊消息
app.get('/api/chat', (req, res) => {
  const { a, b } = req.query;
  if (!isFriend(a, b)) return res.json({ ok: false, msg: "你们还不是好友" });
  const msgs = db.prepare(`
    SELECT * FROM messages
    WHERE (from_user = ? AND to_user = ?) OR (from_user = ? AND to_user = ?)
    ORDER BY created_at ASC
  `).all(a, b, b, a);
  db.prepare(`UPDATE messages SET is_read=1 WHERE to_user=? AND from_user=?`).run(a, b);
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
        if (!isFriend(from, to)) {
          ws.send(JSON.stringify({ type: 'error', msg: "非好友不能发送私聊" }));
          return;
        }
        const time = new Date().toISOString();
        db.prepare(`INSERT INTO messages (from_user, to_user, content, created_at) VALUES (?, ?, ?, ?)`).run(from, to, content, time);

        // 未读计数
        const userUnread = unreadMap.get(to);
        if (userUnread) {
          userUnread.set(from, (userUnread.get(from) || 0) + 1);
        }

        // 发给接收方
        const targetWs = online.get(to);
        if (targetWs) {
          targetWs.send(JSON.stringify({
            type: 'chat',
            from,
            to,
            content,
            created_at: time
          }));
        }
        // 发给发送方自己，保证两边界面都收到消息
        ws.send(JSON.stringify({
          type: 'chat',
          from,
          to,
          content,
          created_at: time
        }));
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