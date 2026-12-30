// 空间协作扩展模块：共享资源库（上传/下载/重命名/移动/删除）+ 富文本文档多人实时协同
const fs = require('fs');
const path = require('path');

function setupSpaceCollab({ app, wss, db, online, rootDir }) {
  const resDir = path.join(rootDir, 'data', 'space_resources');
  fs.mkdirSync(resDir, { recursive: true });

  db.exec(`
    CREATE TABLE IF NOT EXISTS space_resources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      space_name TEXT NOT NULL,
      name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      size INTEGER DEFAULT 0,
      mime TEXT,
      uploaded_by TEXT NOT NULL,
      parent_dir TEXT NOT NULL DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS docs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      space_name TEXT NOT NULL,
      title TEXT NOT NULL,
      owner TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // ---------- 权限辅助（角色与表格模块一致：owner/editor 可编辑，viewer 只读） ----------
  function memberRole(space, username) {
    const row = db.prepare(`SELECT role FROM space_members WHERE space_name=? AND username=?`).get(space, username);
    return row ? row.role : null;
  }
  function isMember(space, username) { return memberRole(space, username) !== null; }
  function canEdit(space, username) {
    const r = memberRole(space, username);
    return r === 'owner' || r === 'editor';
  }
  function safeName(n) { return String(n).replace(/[\\/:*?"<>|]/g, '_'); }
  function isOnline(u) { return online.has(u) && online.get(u).size > 0; }

  // 空间房间（空间主页在线连接）与文档房间（正在编辑同一文档的连接）
  const spaceWatchers = new Map();
  const docWatchers = new Map();
  const wsUser = new Map();

  function addWatcher(map, key, ws) {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(ws);
  }
  function removeWatcher(map, key, ws) {
    const set = map.get(key);
    if (set) { set.delete(ws); if (set.size === 0) map.delete(key); }
  }
  function broadcastSpace(space, payload, exceptWs) {
    const set = spaceWatchers.get(space);
    if (set) set.forEach(ws => { if (ws !== exceptWs) ws.send(JSON.stringify(payload)); });
  }
  function broadcastDoc(docId, payload, exceptWs) {
    const set = docWatchers.get(docId);
    if (set) set.forEach(ws => { if (ws !== exceptWs) ws.send(JSON.stringify(payload)); });
  }

  function getResource(id) {
    return db.prepare(`SELECT * FROM space_resources WHERE id=?`).get(Number(id));
  }
  function getDoc(docId) {
    return db.prepare(`SELECT * FROM docs WHERE id=?`).get(Number(docId));
  }

  // ==================== 共享资源 HTTP ====================
  // 上传资源（base64 dataURL，不引入 multipart 依赖）
  app.post('/api/resource/upload', (req, res) => {
    const { space, name, mime, dataUrl } = req.body || {};
    const by = req.body && req.body.by;
    if (!isMember(space, by)) return res.json({ ok: false, msg: '你不是该空间成员，无法上传' });
    if (!canEdit(space, by)) return res.json({ ok: false, msg: '只读成员不能上传资源' });
    if (!name || !dataUrl) return res.json({ ok: false, msg: '文件内容为空' });

    const m = /^data:([^;]+)?;base64,(.*)$/.exec(dataUrl);
    if (!m) return res.json({ ok: false, msg: '文件编码格式不正确' });
    const buffer = Buffer.from(m[2], 'base64');
    if (buffer.length === 0) return res.json({ ok: false, msg: '文件内容为空' });

    const safe = safeName(name);
    const dup = db.prepare(`SELECT 1 FROM space_resources WHERE space_name=? AND parent_dir='' AND name=?`)
      .get(space, safe);
    if (dup) return res.json({ ok: false, msg: '该空间下已存在同名资源「' + name + '」' });

    const info = db.prepare(`
      INSERT INTO space_resources (space_name, name, stored_name, size, mime, uploaded_by, parent_dir)
      VALUES (?, ?, ?, ?, ?, ?, '')
    `).run(space, safe, '', buffer.length, mime || m[1] || 'application/octet-stream', by);
    const id = Number(info.lastInsertRowid);
    const stored = `${id}__${safe}`;
    fs.writeFileSync(path.join(resDir, stored), buffer);
    db.prepare(`UPDATE space_resources SET stored_name=? WHERE id=?`).run(stored, id);

    broadcastSpace(space, { type: 'resourceUpdate', action: 'upload', space });
    res.json({ ok: true, msg: '上传成功', id });
  });

  // 资源列表
  app.get('/api/resources/:space', (req, res) => {
    const space = req.params.space;
    const user = req.query.user;
    if (!isMember(space, user)) return res.json({ ok: false, msg: '无权访问该空间资源' });
    const rows = db.prepare(`SELECT * FROM space_resources WHERE space_name=? ORDER BY id ASC`).all(space);
    res.json({ ok: true, data: rows });
  });

  // 重命名
  app.post('/api/resource/rename', (req, res) => {
    const { space, id, name, by } = req.body || {};
    const r = getResource(id);
    if (!r || r.space_name !== space) return res.json({ ok: false, msg: '资源不存在' });
    if (!canEdit(space, by)) return res.json({ ok: false, msg: '只读成员不能重命名' });
    const newName = (name || '').trim();
    if (!newName) return res.json({ ok: false, msg: '名称不能为空' });
    const safeNew = safeName(newName);
    const dup = db.prepare(`SELECT 1 FROM space_resources WHERE space_name=? AND parent_dir=? AND name=? AND id<>?`)
      .get(space, r.parent_dir, safeNew, id);
    if (dup) return res.json({ ok: false, msg: '同目录下已存在同名资源「' + newName + '」' });
    db.prepare(`UPDATE space_resources SET name=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(safeNew, id);
    broadcastSpace(space, { type: 'resourceUpdate', action: 'rename', space });
    res.json({ ok: true });
  });

  // 移动（调整所在目录/分组）
  app.post('/api/resource/move', (req, res) => {
    const { space, id, parentDir, by } = req.body || {};
    const r = getResource(id);
    if (!r || r.space_name !== space) return res.json({ ok: false, msg: '资源不存在' });
    if (!canEdit(space, by)) return res.json({ ok: false, msg: '只读成员不能移动' });
    db.prepare(`UPDATE space_resources SET parent_dir=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
      .run(String(parentDir || ''), id);
    broadcastSpace(space, { type: 'resourceUpdate', action: 'move', space });
    res.json({ ok: true });
  });

  // 删除
  app.post('/api/resource/delete', (req, res) => {
    const { space, id, by } = req.body || {};
    const r = getResource(id);
    if (!r || r.space_name !== space) return res.json({ ok: false, msg: '资源不存在' });
    if (!canEdit(space, by)) return res.json({ ok: false, msg: '只读成员不能删除' });
    const filePath = path.join(resDir, r.stored_name);
    try { fs.rmSync(filePath, { force: true }); } catch (e) {}
    db.prepare(`DELETE FROM space_resources WHERE id=?`).run(id);
    broadcastSpace(space, { type: 'resourceUpdate', action: 'delete', space });
    res.json({ ok: true });
  });

  // 下载
  app.get('/api/resource/download/:id', (req, res) => {
    const r = getResource(req.params.id);
    if (!r) return res.status(404).json({ ok: false, msg: '资源不存在' });
    if (!isMember(r.space_name, req.query.user)) return res.status(403).json({ ok: false, msg: '无权下载' });
    const filePath = path.join(resDir, r.stored_name);
    if (!fs.existsSync(filePath)) return res.status(404).json({ ok: false, msg: '文件已清理' });
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(r.name)}`);
    res.setHeader('Content-Type', r.mime || 'application/octet-stream');
    fs.createReadStream(filePath).pipe(res);
  });

  // ==================== 富文本文档 HTTP ====================
  app.post('/api/doc/create', (req, res) => {
    const { space, title, owner } = req.body || {};
    if (!isMember(space, owner)) return res.json({ ok: false, msg: '你不是该空间成员' });
    const t = (title || '').trim() || '未命名文档';
    const dup = db.prepare(`SELECT 1 FROM docs WHERE space_name=? AND title=?`).get(space, t);
    if (dup) return res.json({ ok: false, msg: '该空间下已存在同名文档「' + t + '」' });
    const info = db.prepare(`INSERT INTO docs (space_name, title, owner, body) VALUES (?, ?, ?, '')`)
      .run(space, t, owner);
    broadcastSpace(space, { type: 'docUpdate', action: 'create', space });
    res.json({ ok: true, msg: '文档创建成功', docId: Number(info.lastInsertRowid), title: t });
  });

  app.get('/api/docs/:space', (req, res) => {
    const space = req.params.space;
    const user = req.query.user;
    if (!isMember(space, user)) return res.json({ ok: false, msg: '无权访问该空间文档' });
    const rows = db.prepare(`SELECT id, space_name, title, owner, created_at FROM docs WHERE space_name=? ORDER BY id ASC`).all(space);
    res.json({ ok: true, data: rows });
  });

  app.get('/api/doc/open', (req, res) => {
    const { docId, username } = req.query;
    const doc = getDoc(docId);
    if (!doc) return res.json({ ok: false, msg: '文档不存在' });
    if (!isMember(doc.space_name, username)) return res.json({ ok: false, msg: '你不是该空间成员，无法查看' });
    res.json({
      ok: true,
      doc: { id: doc.id, title: doc.title, space: doc.space_name, body: doc.body },
      role: memberRole(doc.space_name, username)
    });
  });

  // 删除文档
  app.post('/api/doc/delete', (req, res) => {
    const { space, id, by } = req.body || {};
    const doc = getDoc(id);
    if (!doc || doc.space_name !== space) return res.json({ ok: false, msg: '文档不存在' });
    if (!canEdit(space, by)) return res.json({ ok: false, msg: '只读成员不能删除文档' });
    db.prepare(`DELETE FROM docs WHERE id=?`).run(doc.id);
    const watchers = docWatchers.get(doc.id);
    if (watchers) docWatchers.delete(doc.id);
    broadcastSpace(space, { type: 'spaceUpdated', space });
    res.json({ ok: true });
  });

  // ==================== WebSocket 协同帧 ====================
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }

      if (msg.type === 'loginBind') { wsUser.set(ws, msg.username); return; }
      const from = msg.from || wsUser.get(ws);
      if (!from) return;

      if (msg.type === 'spaceEnter') {
        if (isMember(msg.space, from)) addWatcher(spaceWatchers, msg.space, ws);
      } else if (msg.type === 'spaceLeave') {
        removeWatcher(spaceWatchers, msg.space, ws);
      } else if (msg.type === 'docEnter') {
        const doc = getDoc(msg.docId);
        if (doc && isMember(doc.space_name, from)) addWatcher(docWatchers, doc.id, ws);
      } else if (msg.type === 'docLeave') {
        removeWatcher(docWatchers, Number(msg.docId), ws);
      } else if (msg.type === 'docUpdate') {
        const doc = getDoc(msg.docId);
        if (!doc || !isMember(doc.space_name, from)) return;
        if (!canEdit(doc.space_name, from)) {
          ws.send(JSON.stringify({ type: 'docError', msg: '你是只读成员，不能编辑文档' }));
          return;
        }
        const body = String(msg.body == null ? '' : msg.body);
        db.prepare(`UPDATE docs SET body=? WHERE id=?`).run(body, doc.id);
        broadcastDoc(doc.id, { type: 'docUpdate', docId: doc.id, body, from }, ws);
      }
    });

    ws.on('close', () => {
      spaceWatchers.forEach((set, space) => { if (set.has(ws)) set.delete(ws); });
      docWatchers.forEach((set, id) => { if (set.has(ws)) set.delete(ws); });
      wsUser.delete(ws);
    });
  });
}

module.exports = { setupSpaceCollab };
