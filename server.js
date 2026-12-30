const express = require('express');
const http = require('http');
const os = require('os');
const WebSocket = require('ws');
const path = require('path');
const { Database } = require('node:sqlite');
const { setupFileTransfer } = require('./file-transfer');
const { setupSheetCollab } = require('./sheet-collab');
const { setupSpaceCollab } = require('./space-collab');

const app = express();
const PORT = 3000;
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

const db = new Database(path.join(__dirname, 'app.db'));
console.log("node:sqlite 数据库就绪");

// 建表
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
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_name TEXT UNIQUE NOT NULL,
  owner TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS group_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_name TEXT NOT NULL,
  username TEXT NOT NULL,
  UNIQUE(group_name, username)
);
`);

// 旧表兼容升级：messages 增加 kind / conv_key / msg_seq（已存在则跳过）
function safeAddColumn(table, column, def) {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
  } catch (e) {
    // 列已存在，忽略
  }
}
safeAddColumn('messages', 'kind', "TEXT DEFAULT 'private'");
safeAddColumn('messages', 'conv_key', "TEXT DEFAULT ''");
safeAddColumn('messages', 'msg_seq', "INTEGER DEFAULT 0");

// 旧行回填默认值，保证历史消息可被查到
db.exec(`UPDATE messages SET kind='private' WHERE kind IS NULL OR kind=''`);
db.exec(`UPDATE messages SET conv_key='' WHERE conv_key IS NULL`);
db.exec(`UPDATE messages SET msg_seq=0 WHERE msg_seq IS NULL`);

// 清理历史脏数据（空好友记录）
db.exec(`DELETE FROM friends WHERE user_a IS NULL OR user_b IS NULL OR user_a = '' OR user_b = ''`);

const online = new Map(); // username -> Set<ws>

// ---------- 工具函数 ----------
function getNick(username) {
  const row = db.prepare(`SELECT nickname FROM users WHERE username = ?`).get(username);
  return row ? row.nickname : username;
}

// 私聊会话 key（规范化，两人顺序无关）
function privateConvKey(a, b) {
  return [a, b].sort().join('|');
}

// 取下一个会话序号（服务端单线程处理，并发下顺序安全）
function nextSeq(convKey) {
  const row = db.prepare(`SELECT MAX(msg_seq) AS m FROM messages WHERE conv_key=?`).get(convKey);
  return (row && row.m) ? row.m + 1 : 1;
}

function groupMembers(groupName) {
  return db.prepare(`SELECT username FROM group_members WHERE group_name=?`).all(groupName).map(r => r.username);
}

function isGroupMember(groupName, username) {
  return !!db.prepare(`SELECT 1 FROM group_members WHERE group_name=? AND username=?`).get(groupName, username);
}

function isFriend(u1, u2) {
  const r = db.prepare(`
    SELECT * FROM friends
    WHERE ((user_a=? AND user_b=?) OR (user_a=? AND user_b=?)) AND status = 'accept'
  `).get(u1, u2, u2, u1);
  return !!r;
}

// 挂载文件传输模块（分片/断点续传/合并校验/下载）
setupFileTransfer({
  app, wss, db, online,
  rootDir: __dirname,
  isFriend
});

// 挂载在线表格协作模块（空间/成员权限/表格/单元格实时同步/参与者/历史版本）
setupSheetCollab({ app, wss, db, online });

// 挂载空间协作扩展模块（共享资源库 + 富文本文档多人协同）
setupSpaceCollab({ app, wss, db, online, rootDir: __dirname });

// ---------- 用户：注册 / 登录 ----------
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

app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const stmt = db.prepare(`SELECT * FROM users WHERE username=? AND password=?`);
  const row = stmt.get(username, password);
  if (!row) return res.json({ ok: false, msg: '账号或密码错误' });
  res.json({ ok: true, user: { username: row.username, nickname: row.nickname } });
});

// ---------- 好友 ----------
app.post('/api/friend-request', (req, res) => {
  const { from, to } = req.body;
  const targetName = (to || '').trim();
  if (!targetName) return res.json({ ok: false, msg: '请填写对方用户名' });
  if (from === targetName) return res.json({ ok: false, msg: '不能添加自己' });

  const target = db.prepare(`SELECT * FROM users WHERE username=?`).get(targetName);
  if (!target) return res.json({ ok: false, msg: '该用户不存在，无法发送好友申请' });

  const exist = db.prepare(`
    SELECT * FROM friends
    WHERE (user_a=? AND user_b=?) OR (user_a=? AND user_b=?)
  `).get(from, targetName, targetName, from);
  if (exist) return res.json({ ok: false, msg: '已经申请过或者已是好友' });

  try {
    db.prepare(`INSERT INTO friends (user_a, user_b, status) VALUES (?, ?, 'pending')`).run(from, targetName);
    res.json({ ok: true, msg: '好友申请已发送' });
  } catch (e) {
    res.json({ ok: false, msg: '已经申请过或者已是好友' });
  }
});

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
      `SELECT COUNT(*) AS cnt FROM messages WHERE to_user=? AND from_user=? AND is_read=0 AND kind='private'`
    ).get(u, other);
    return {
      ...item,
      isOnline: online.has(other) && online.get(other).size > 0,
      unreadCount: unreadRow ? unreadRow.cnt : 0
    };
  });
  res.json({ ok: true, data: result });
});

// 私聊历史
app.get('/api/chat', (req, res) => {
  const { a, b } = req.query;
  if (!isFriend(a, b)) return res.json({ ok: false, msg: "你们还不是好友" });
  const msgs = db.prepare(`
    SELECT m.*, u.nickname AS fromNick
    FROM messages m
    LEFT JOIN users u ON m.from_user = u.username
    WHERE m.kind='private' AND ((from_user = ? AND to_user = ?) OR (from_user = ? AND to_user = ?))
    ORDER BY m.msg_seq ASC
  `).all(a, b, b, a);
  db.prepare(`UPDATE messages SET is_read=1 WHERE to_user=? AND from_user=? AND kind='private'`).run(a, b);
  res.json({ ok: true, data: msgs });
});

// ---------- 群聊 ----------
// 创建群
app.post('/api/group/create', (req, res) => {
  const { owner, groupName } = req.body;
  const name = (groupName || '').trim();
  if (!name) return res.json({ ok: false, msg: '群名不能为空' });
  const ownerRow = db.prepare(`SELECT * FROM users WHERE username=?`).get(owner);
  if (!ownerRow) return res.json({ ok: false, msg: '用户不存在' });

  const exist = db.prepare(`SELECT 1 FROM groups WHERE group_name=?`).get(name);
  if (exist) return res.json({ ok: false, msg: '群名已存在' });

  try {
    db.prepare(`INSERT INTO groups (group_name, owner) VALUES (?, ?)`).run(name, owner);
    db.prepare(`INSERT INTO group_members (group_name, username) VALUES (?, ?)`).run(name, owner);
    res.json({ ok: true, msg: '群创建成功', groupName: name });
  } catch (e) {
    res.json({ ok: false, msg: '创建失败，群名可能已存在' });
  }
});

// 加入群
app.post('/api/group/join', (req, res) => {
  const { username, groupName } = req.body;
  const name = (groupName || '').trim();
  if (!name) return res.json({ ok: false, msg: '群名不能为空' });
  const g = db.prepare(`SELECT 1 FROM groups WHERE group_name=?`).get(name);
  if (!g) return res.json({ ok: false, msg: '群不存在' });
  const u = db.prepare(`SELECT * FROM users WHERE username=?`).get(username);
  if (!u) return res.json({ ok: false, msg: '用户不存在' });

  if (isGroupMember(name, username)) {
    return res.json({ ok: false, msg: '你已在群内' });
  }
  db.prepare(`INSERT INTO group_members (group_name, username) VALUES (?, ?)`).run(name, username);

  // 通知群内成员有新成员加入
  groupMembers(name).forEach(m => {
    const sockets = online.get(m);
    if (sockets) sockets.forEach(ws => ws.send(JSON.stringify({ type: 'memberJoined', group: name, username })));
  });
  res.json({ ok: true, msg: '已加入群 ' + name, groupName: name });
});

// 我所在的群列表（含成员、在线人数）
app.get('/api/groups/:username', (req, res) => {
  const u = req.params.username;
  const rows = db.prepare(`
    SELECT g.group_name, g.owner FROM groups g
    JOIN group_members gm ON gm.group_name = g.group_name
    WHERE gm.username = ?
  `).all(u);

  const result = rows.map(g => {
    const members = groupMembers(g.group_name);
    const onlineCount = members.filter(m => online.has(m)).length;
    return {
      groupName: g.group_name,
      owner: g.owner,
      members,
      onlineCount,
      memberCount: members.length
    };
  });
  res.json({ ok: true, data: result });
});

// 群历史消息
app.get('/api/group/history', (req, res) => {
  const { group, username } = req.query;
  if (!isGroupMember(group, username)) return res.json({ ok: false, msg: '你不是该群成员' });
  const msgs = db.prepare(`
    SELECT m.*, u.nickname AS fromNick
    FROM messages m
    LEFT JOIN users u ON m.from_user = u.username
    WHERE m.kind='group' AND m.to_user = ?
    ORDER BY m.msg_seq ASC
  `).all(group);
  res.json({ ok: true, data: msgs });
});

// ---------- WebSocket ----------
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
        // 私聊
        const { from, to, content } = msg;
        if (!isFriend(from, to)) {
          ws.send(JSON.stringify({ type: 'error', msg: "非好友不能发送私聊" }));
          return;
        }
        const time = new Date().toISOString();
        const convKey = privateConvKey(from, to);
        const seq = nextSeq(convKey);
        db.prepare(`
          INSERT INTO messages (from_user, to_user, content, created_at, kind, conv_key, msg_seq)
          VALUES (?, ?, ?, ?, 'private', ?, ?)
        `).run(from, to, content, time, convKey, seq);

        const fromNick = getNick(from);
        const payload = {
          type: 'chat', kind: 'private', from, fromNick, to,
          content, created_at: time, seq
        };

        const targetSockets = online.get(to);
        if (targetSockets) targetSockets.forEach(s => s.send(JSON.stringify(payload)));
        const selfSockets = online.get(from);
        if (selfSockets) selfSockets.forEach(s => s.send(JSON.stringify(payload)));
      } else if (msg.type === 'groupChat') {
        // 群聊
        const { from, group, content } = msg;
        if (!isGroupMember(group, from)) {
          ws.send(JSON.stringify({ type: 'error', msg: "你不是该群成员，不能发消息" }));
          return;
        }
        const time = new Date().toISOString();
        const convKey = 'g:' + group;
        const seq = nextSeq(convKey);
        db.prepare(`
          INSERT INTO messages (from_user, to_user, content, created_at, kind, conv_key, msg_seq)
          VALUES (?, ?, ?, ?, 'group', ?, ?)
        `).run(from, group, content, time, convKey, seq);

        const fromNick = getNick(from);
        const payload = {
          type: 'groupChat', kind: 'group', from, fromNick, group,
          content, created_at: time, seq
        };

        // 广播给所有群成员在线连接
        groupMembers(group).forEach(m => {
          const sockets = online.get(m);
          if (sockets) sockets.forEach(s => s.send(JSON.stringify(payload)));
        });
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

// 枚举本机非回环 IPv4 地址，供局域网其他设备访问
function lanIPs() {
  const nets = os.networkInterfaces();
  const out = [];
  // 过滤回环、虚拟/隧道/蓝牙/TAP 等非局域网接口
  const skip = /loopback|pseudo|tap|vpn|trust|tunnel|virtual|bluetooth|蓝牙/i;
  for (const name of Object.keys(nets)) {
    if (skip.test(name)) continue;
    for (const net of nets[name] || []) {
      // 排除内部地址与 169.254 自动私有地址(APIPA)
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('169.254.')) {
        out.push(net.address);
      }
    }
  }
  return out;
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`服务启动，端口：${PORT}`);
  console.log(`本机访问：http://127.0.0.1:${PORT}`);
  lanIPs().forEach(ip => console.log(`局域网访问：http://${ip}:${PORT}`));
});
