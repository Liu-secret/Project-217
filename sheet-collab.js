// 在线表格多人实时协作模块：协作空间、成员权限、表格/单元格、实时同步、参与者在线、LWW 冲突处理
function setupSheetCollab({ app, wss, db, online }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS spaces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      space_name TEXT UNIQUE NOT NULL,
      owner TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS space_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      space_name TEXT NOT NULL,
      username TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'editor',
      UNIQUE(space_name, username)
    );
    CREATE TABLE IF NOT EXISTS sheets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      space_name TEXT NOT NULL,
      title TEXT NOT NULL,
      owner TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sheet_cells (
      sheet_id INTEGER NOT NULL,
      row INTEGER NOT NULL,
      col INTEGER NOT NULL,
      value TEXT,
      updated_by TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(sheet_id, row, col)
    );
    CREATE TABLE IF NOT EXISTS sheet_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sheet_id INTEGER NOT NULL,
      snapshot TEXT NOT NULL,
      note TEXT,
      created_by TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const MAX_VERSIONS = 30; // 每表最多保留最近 30 个历史版本

  // 读取当前表格全部单元格并快照为历史版本
  function snapshotSheet(sheetId, by, note) {
    const cells = db.prepare(`SELECT row, col, value FROM sheet_cells WHERE sheet_id=?`).all(sheetId);
    const snapshot = JSON.stringify({ cells });
    db.prepare(`INSERT INTO sheet_versions (sheet_id, snapshot, note, created_by) VALUES (?, ?, ?, ?)`)
      .run(sheetId, snapshot, note || '', by || '');
    // 清理超出上限的旧版本
    const old = db.prepare(`SELECT id FROM sheet_versions WHERE sheet_id=? ORDER BY id DESC LIMIT -1 OFFSET ?`)
      .all(sheetId, MAX_VERSIONS);
    old.forEach(v => db.prepare(`DELETE FROM sheet_versions WHERE id=?`).run(v.id));
  }

  // ---------- 辅助：成员与权限 ----------
  function memberRole(spaceName, username) {
    const row = db.prepare(`SELECT role FROM space_members WHERE space_name=? AND username=?`)
      .get(spaceName, username);
    return row ? row.role : null;
  }

  function isMember(spaceName, username) {
    return memberRole(spaceName, username) !== null;
  }

  function canEdit(spaceName, username) {
    const r = memberRole(spaceName, username);
    return r === 'owner' || r === 'editor';
  }

  function membersOf(spaceName) {
    return db.prepare(`SELECT username, role FROM space_members WHERE space_name=?`)
      .all(spaceName);
  }

  function isOnline(u) {
    return online.has(u) && online.get(u).size > 0;
  }

  function getSheet(sheetId) {
    return db.prepare(`SELECT * FROM sheets WHERE id=?`).get(sheetId);
  }

  // 房间：sheetId -> Set<ws>（正在查看该表的在线连接）
  const roomWatchers = new Map();
  const wsUser = new Map(); // ws -> username

  function addWatcher(sheetId, ws) {
    if (!roomWatchers.has(sheetId)) roomWatchers.set(sheetId, new Set());
    roomWatchers.get(sheetId).add(ws);
  }

  function removeWatcher(sheetId, ws) {
    const set = roomWatchers.get(sheetId);
    if (set) { set.delete(ws); if (set.size === 0) roomWatchers.delete(sheetId); }
  }

  // 广播参与者列表（成员 + 在线状态 + 角色）给房间内所有连接
  function broadcastPresence(sheetId) {
    const sheet = getSheet(sheetId);
    if (!sheet) return;
    const members = membersOf(sheet.space_name).map(m => ({
      username: m.username,
      role: m.role,
      online: isOnline(m.username)
    }));
    const payload = { type: 'presence', sheetId, space: sheet.space_name, members };
    const watchers = roomWatchers.get(sheetId);
    if (watchers) watchers.forEach(ws => ws.send(JSON.stringify(payload)));
  }

  function broadcastToRoom(sheetId, payload, exceptWs) {
    const watchers = roomWatchers.get(sheetId);
    if (!watchers) return;
    watchers.forEach(ws => { if (ws !== exceptWs) ws.send(JSON.stringify(payload)); });
  }

  // 空间级变更通知（表格/成员变动后，刷新空间内所有在线成员的主页列表）
  function broadcastSpaceUpdated(spaceName) {
    membersOf(spaceName).forEach(m => {
      const socks = online.get(m.username);
      if (socks) socks.forEach(ws => ws.send(JSON.stringify({ type: 'spaceUpdated', space: spaceName })));
    });
  }

  // ---------- HTTP：协作空间 ----------
  // 创建空间（创建者为 owner）
  app.post('/api/space/create', (req, res) => {
    const { owner, spaceName } = req.body;
    const name = (spaceName || '').trim();
    if (!name) return res.json({ ok: false, msg: '空间名不能为空' });
    const ownerRow = db.prepare(`SELECT * FROM users WHERE username=?`).get(owner);
    if (!ownerRow) return res.json({ ok: false, msg: '用户不存在' });

    const exist = db.prepare(`SELECT 1 FROM spaces WHERE space_name=?`).get(name);
    if (exist) return res.json({ ok: false, msg: '空间名已存在' });

    try {
      db.prepare(`INSERT INTO spaces (space_name, owner) VALUES (?, ?)`).run(name, owner);
      db.prepare(`INSERT INTO space_members (space_name, username, role) VALUES (?, ?, 'owner')`)
        .run(name, owner);
      res.json({ ok: true, msg: '空间创建成功', spaceName: name });
    } catch (e) {
      res.json({ ok: false, msg: '创建失败，空间名可能已存在' });
    }
  });

  // 加入空间（默认 editor）
  app.post('/api/space/join', (req, res) => {
    const { username, spaceName } = req.body;
    const name = (spaceName || '').trim();
    if (!name) return res.json({ ok: false, msg: '空间名不能为空' });
    const g = db.prepare(`SELECT 1 FROM spaces WHERE space_name=?`).get(name);
    if (!g) return res.json({ ok: false, msg: '空间不存在' });
    const u = db.prepare(`SELECT * FROM users WHERE username=?`).get(username);
    if (!u) return res.json({ ok: false, msg: '用户不存在' });

    if (isMember(name, username)) return res.json({ ok: false, msg: '你已在该空间内' });
    db.prepare(`INSERT INTO space_members (space_name, username, role) VALUES (?, ?, 'editor')`)
      .run(name, username);
    res.json({ ok: true, msg: '已加入空间 ' + name, spaceName: name });
  });

  // 我所在的空间列表（含成员数、在线数、我的角色）
  app.get('/api/spaces/:username', (req, res) => {
    const u = req.params.username;
    const rows = db.prepare(`
      SELECT s.space_name, s.owner FROM spaces s
      JOIN space_members sm ON sm.space_name = s.space_name
      WHERE sm.username = ?
    `).all(u);

    const result = rows.map(s => {
      const members = membersOf(s.space_name);
      const onlineCount = members.filter(m => isOnline(m.username)).length;
      const myRole = memberRole(s.space_name, u);
      return {
        spaceName: s.space_name,
        owner: s.owner,
        myRole,
        members,
        memberCount: members.length,
        onlineCount
      };
    });
    res.json({ ok: true, data: result });
  });

  // 空间成员列表
  app.get('/api/space/members', (req, res) => {
    const { space } = req.query;
    const members = membersOf(space).map(m => ({
      ...m,
      online: isOnline(m.username)
    }));
    res.json({ ok: true, data: members });
  });

  // owner 设置成员角色（editor / viewer）
  app.post('/api/space/set-role', (req, res) => {
    const { owner, spaceName, target, role } = req.body;
    if (!['editor', 'viewer'].includes(role)) return res.json({ ok: false, msg: '角色只能是 editor 或 viewer' });
    if (memberRole(spaceName, owner) !== 'owner') return res.json({ ok: false, msg: '只有空间创建者可设置角色' });
    if (!isMember(spaceName, target)) return res.json({ ok: false, msg: '目标用户不在空间内' });
    db.prepare(`UPDATE space_members SET role=? WHERE space_name=? AND username=?`)
      .run(role, spaceName, target);
    res.json({ ok: true });
  });

  // 移出空间成员（仅创建者，不能移出自己或其他创建者）
  app.post('/api/space/remove-member', (req, res) => {
    const { owner, spaceName, target } = req.body || {};
    if (memberRole(spaceName, owner) !== 'owner') return res.json({ ok: false, msg: '只有空间创建者可移出成员' });
    if (!target || target === owner) return res.json({ ok: false, msg: '不能移出自己' });
    if (!isMember(spaceName, target)) return res.json({ ok: false, msg: '目标用户不在空间内' });
    if (memberRole(spaceName, target) === 'owner') return res.json({ ok: false, msg: '不能移出其他创建者' });
    db.prepare(`DELETE FROM space_members WHERE space_name=? AND username=?`).run(spaceName, target);
    broadcastSpaceUpdated(spaceName);
    res.json({ ok: true });
  });

  // ---------- HTTP：表格 ----------
  app.post('/api/sheet/create', (req, res) => {
    const { owner, spaceName, title } = req.body;
    const t = (title || '').trim() || '未命名表格';
    if (!isMember(spaceName, owner)) return res.json({ ok: false, msg: '你不是该空间成员' });
    const dup = db.prepare(`SELECT 1 FROM sheets WHERE space_name=? AND title=?`).get(spaceName, t);
    if (dup) return res.json({ ok: false, msg: '该空间下已存在同名表格「' + t + '」' });
    const info = db.prepare(`INSERT INTO sheets (space_name, title, owner) VALUES (?, ?, ?)`)
      .run(spaceName, t, owner);
    res.json({ ok: true, msg: '表格创建成功', sheetId: Number(info.lastInsertRowid), title: t });
  });

  app.get('/api/sheets/:space', (req, res) => {
    const space = req.params.space;
    const rows = db.prepare(`SELECT * FROM sheets WHERE space_name=? ORDER BY id ASC`).all(space);
    res.json({ ok: true, data: rows });
  });

  // 打开表格：校验成员，返回角色 + 全部单元格
  app.get('/api/sheet/open', (req, res) => {
    const { sheetId, username } = req.query;
    const sheet = getSheet(Number(sheetId));
    if (!sheet) return res.json({ ok: false, msg: '表格不存在' });
    if (!isMember(sheet.space_name, username)) return res.json({ ok: false, msg: '你不是该空间成员，无法查看' });

    const cells = db.prepare(`SELECT row, col, value, updated_by FROM sheet_cells WHERE sheet_id=?`)
      .all(sheet.id);
    res.json({
      ok: true,
      sheet: { id: sheet.id, title: sheet.title, space: sheet.space_name },
      role: memberRole(sheet.space_name, username),
      cells
    });
  });

  // 历史版本列表
  app.get('/api/sheet/versions', (req, res) => {
    const { sheetId, username } = req.query;
    const sheet = getSheet(Number(sheetId));
    if (!sheet) return res.json({ ok: false, msg: '表格不存在' });
    if (!isMember(sheet.space_name, username)) return res.json({ ok: false, msg: '无权查看版本' });
    const rows = db.prepare(`SELECT id, note, created_by, created_at FROM sheet_versions WHERE sheet_id=? ORDER BY id DESC`).all(sheet.id);
    res.json({ ok: true, data: rows });
  });

  // 恢复指定历史版本，并同步给房间内其他客户端
  app.post('/api/sheet/restore', (req, res) => {
    const { sheetId, versionId, username } = req.body || {};
    const sheet = getSheet(Number(sheetId));
    if (!sheet) return res.json({ ok: false, msg: '表格不存在' });
    if (!isMember(sheet.space_name, username)) return res.json({ ok: false, msg: '无权操作' });
    if (!canEdit(sheet.space_name, username)) return res.json({ ok: false, msg: '只读成员不能恢复版本' });
    const v = db.prepare(`SELECT * FROM sheet_versions WHERE id=? AND sheet_id=?`).get(Number(versionId), sheet.id);
    if (!v) return res.json({ ok: false, msg: '版本不存在' });

    let snapshot;
    try { snapshot = JSON.parse(v.snapshot); } catch { return res.json({ ok: false, msg: '版本数据损坏' }); }

    db.prepare(`DELETE FROM sheet_cells WHERE sheet_id=?`).run(sheet.id);
    (snapshot.cells || []).forEach(c => {
      db.prepare(`INSERT INTO sheet_cells (sheet_id, row, col, value, updated_by) VALUES (?,?,?,?,?)`)
        .run(sheet.id, c.row, c.col, c.value, v.created_by || '');
    });
    snapshotSheet(sheet.id, username, '恢复历史版本 #' + v.id);

    const cells = (snapshot.cells || []).map(c => ({ row: c.row, col: c.col, value: c.value }));
    broadcastToRoom(sheet.id, { type: 'sheetRestore', sheetId: sheet.id, cells });
    res.json({ ok: true });
  });

  // 删除表格（连同单元格、历史版本一并清理）
  app.post('/api/sheet/delete', (req, res) => {
    const { sheetId, username } = req.body || {};
    const sheet = getSheet(Number(sheetId));
    if (!sheet) return res.json({ ok: false, msg: '表格不存在' });
    if (!isMember(sheet.space_name, username)) return res.json({ ok: false, msg: '无权操作该表格' });
    if (!canEdit(sheet.space_name, username)) return res.json({ ok: false, msg: '只读成员不能删除表格' });
    db.prepare(`DELETE FROM sheet_cells WHERE sheet_id=?`).run(sheet.id);
    db.prepare(`DELETE FROM sheet_versions WHERE sheet_id=?`).run(sheet.id);
    db.prepare(`DELETE FROM sheets WHERE id=?`).run(sheet.id);
    broadcastSpaceUpdated(sheet.space_name);
    res.json({ ok: true });
  });

  // ---------- WebSocket：协作帧 ----------
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }

      if (msg.type === 'loginBind') {
        wsUser.set(ws, msg.username);
        return;
      }

      const from = msg.from || wsUser.get(ws);
      if (!from) return;

      if (msg.type === 'sheetEnter') {
        const sheet = getSheet(Number(msg.sheetId));
        if (!sheet || !isMember(sheet.space_name, from)) {
          ws.send(JSON.stringify({ type: 'sheetError', msg: '无权查看该表格' }));
          return;
        }
        addWatcher(sheet.id, ws);
        broadcastPresence(sheet.id);

      } else if (msg.type === 'sheetLeave') {
        removeWatcher(Number(msg.sheetId), ws);
        broadcastPresence(Number(msg.sheetId));

      } else if (msg.type === 'cellUpdate' || msg.type === 'cellClear') {
        const sheet = getSheet(Number(msg.sheetId));
        if (!sheet || !isMember(sheet.space_name, from)) return;
        if (!canEdit(sheet.space_name, from)) {
          ws.send(JSON.stringify({ type: 'sheetError', msg: '你是只读成员，不能编辑' }));
          return;
        }
        const row = Number(msg.row), col = Number(msg.col);
        const value = msg.type === 'cellClear' ? '' : String(msg.value == null ? '' : msg.value);

        // LWW：服务端按收到顺序覆盖写，记录最后修改人/时间
        db.prepare(`
          INSERT INTO sheet_cells (sheet_id, row, col, value, updated_by, updated_at)
          VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(sheet_id, row, col) DO UPDATE SET
            value = excluded.value, updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP
        `).run(sheet.id, row, col, value, from);

        snapshotSheet(sheet.id, from, '单元格修改');
        broadcastToRoom(sheet.id, {
          type: 'cellUpdate', sheetId: sheet.id, row, col, value, from
        }, ws);

      } else if (msg.type === 'structure') {
        // 增删行列：action = addRow/delRow/addCol/delCol
        const sheet = getSheet(Number(msg.sheetId));
        if (!sheet || !isMember(sheet.space_name, from)) return;
        if (!canEdit(sheet.space_name, from)) {
          ws.send(JSON.stringify({ type: 'sheetError', msg: '你是只读成员，不能调整结构' }));
          return;
        }
        const action = msg.action, index = Number(msg.index);
        const sid = sheet.id;

        if (action === 'addRow') {
          db.prepare(`UPDATE sheet_cells SET row = row + 1 WHERE sheet_id=? AND row>=?`).run(sid, index);
        } else if (action === 'delRow') {
          db.prepare(`DELETE FROM sheet_cells WHERE sheet_id=? AND row=?`).run(sid, index);
          db.prepare(`UPDATE sheet_cells SET row = row - 1 WHERE sheet_id=? AND row>?`).run(sid, index);
        } else if (action === 'addCol') {
          db.prepare(`UPDATE sheet_cells SET col = col + 1 WHERE sheet_id=? AND col>=?`).run(sid, index);
        } else if (action === 'delCol') {
          db.prepare(`DELETE FROM sheet_cells WHERE sheet_id=? AND col=?`).run(sid, index);
          db.prepare(`UPDATE sheet_cells SET col = col - 1 WHERE sheet_id=? AND col>?`).run(sid, index);
        }

        snapshotSheet(sid, from, '结构调整');
        broadcastToRoom(sid, { type: 'structure', sheetId: sid, action, index, from }, ws);
      }
    });

    ws.on('close', () => {
      // 退出所有房间
      roomWatchers.forEach((set, sid) => {
        if (set.has(ws)) { set.delete(ws); if (set.size === 0) roomWatchers.delete(sid); broadcastPresence(sid); }
      });
      wsUser.delete(ws);
    });
  });
}

module.exports = { setupSheetCollab };
