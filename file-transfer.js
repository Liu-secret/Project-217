// 文件传输模块：分片上传/中转、断点续传、合并落盘、SHA-256 校验、下载
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function setupFileTransfer({ app, wss, db, online, rootDir, isFriend }) {
  const tmpDir = path.join(rootDir, 'data', 'uploads', 'tmp');
  const filesDir = path.join(rootDir, 'data', 'uploads', 'files');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(filesDir, { recursive: true });

  db.exec(`
    CREATE TABLE IF NOT EXISTS file_transfers (
      transfer_id TEXT PRIMARY KEY,
      from_user TEXT NOT NULL,
      to_user TEXT NOT NULL,
      file_name TEXT NOT NULL,
      size INTEGER NOT NULL,
      mime TEXT,
      sha256 TEXT,
      chunk_size INTEGER,
      total_chunks INTEGER,
      received_bytes INTEGER DEFAULT 0,
      status TEXT DEFAULT 'uploading',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS file_chunks (
      transfer_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      offset INTEGER NOT NULL,
      size INTEGER NOT NULL,
      PRIMARY KEY(transfer_id, chunk_index)
    );
  `);

  // 每条连接待落盘的下一个分片（文本元数据 -> 紧随的二进制帧）
  const pendingChunk = new Map();

  function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
  }

  function getTransfer(tid) {
    return db.prepare(`SELECT * FROM file_transfers WHERE transfer_id=?`).get(tid);
  }

  function receivedChunks(tid) {
    return db.prepare(`SELECT chunk_index FROM file_chunks WHERE transfer_id=?`).all(tid)
      .map(r => r.chunk_index);
  }

  function safeName(name) {
    return String(name).replace(/[\\/:*?"<>|]/g, '_');
  }

  // 合并分片 -> 完整文件，校验 SHA-256
  function finalizeTransfer(tid) {
    const t = getTransfer(tid);
    if (!t || t.status === 'done') return;
    const chunks = db.prepare(`SELECT chunk_index, size FROM file_chunks WHERE transfer_id=? ORDER BY chunk_index ASC`).all(tid);
    if (chunks.length !== t.total_chunks) {
      console.log(`[文件] ${tid} 分片未齐：${chunks.length}/${t.total_chunks}`);
      return;
    }

    const dir = path.join(filesDir, safeName(t.from_user));
    fs.mkdirSync(dir, { recursive: true });
    const finalName = `${tid}__${safeName(t.file_name)}`;
    const finalPath = path.join(dir, finalName);

    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(finalPath);
    let offset = 0;

    for (const c of chunks) {
      const partPath = path.join(tmpDir, tid, String(c.chunk_index));
      const buf = fs.readFileSync(partPath);
      hash.update(buf);
      out.write(buf);
      offset += buf.length;
    }
    out.end();

    const actualHash = hash.digest('hex');
    const ok = !t.sha256 || actualHash === t.sha256;

    db.prepare(`UPDATE file_transfers SET status=?, received_bytes=?, updated_at=CURRENT_TIMESTAMP WHERE transfer_id=?`)
      .run(ok ? 'done' : 'failed', t.size, tid);

    // 清理临时分片
    const partDir = path.join(tmpDir, tid);
    try { fs.rmSync(partDir, { recursive: true, force: true }); } catch (e) {}

    console.log(`[文件] ${tid} 合并完成 ${t.file_name} 大小=${t.size} SHA256校验=${ok ? '一致' : '不一致'}`);

    const payload = {
      type: 'fileDone',
      transferId: tid,
      fileName: t.file_name,
      size: t.size,
      sha256: actualHash,
      expectedSha256: t.sha256,
      verified: ok
    };
    [t.from_user, t.to_user].forEach(u => {
      const socks = online.get(u);
      if (socks) socks.forEach(s => s.send(JSON.stringify(payload)));
    });
  }

  // ---------- WebSocket 文件消息 ----------
  wss.on('connection', (ws) => {
    ws.on('message', (raw, isBinary) => {
      // 二进制帧：对应上一条 fileChunk 元数据
      if (isBinary) {
        const pc = pendingChunk.get(ws);
        if (!pc) return;
        pendingChunk.delete(ws);

        const t = getTransfer(pc.transferId);
        if (!t) return;

        const partDir = path.join(tmpDir, pc.transferId);
        fs.mkdirSync(partDir, { recursive: true });
        const partPath = path.join(partDir, String(pc.index));
        fs.writeFileSync(partPath, raw);

        const exists = db.prepare(`SELECT 1 FROM file_chunks WHERE transfer_id=? AND chunk_index=?`).get(pc.transferId, pc.index);
        if (!exists) {
          db.prepare(`INSERT INTO file_chunks (transfer_id, chunk_index, offset, size) VALUES (?,?,?,?)`)
            .run(pc.transferId, pc.index, pc.offset, pc.size);
        }

        const recv = db.prepare(`SELECT COALESCE(SUM(size),0) AS s FROM file_chunks WHERE transfer_id=?`).get(pc.transferId);
        db.prepare(`UPDATE file_transfers SET received_bytes=?, updated_at=CURRENT_TIMESTAMP WHERE transfer_id=?`)
          .run(recv.s, pc.transferId);

        // 转发分片元数据 + 二进制给接收方
        const meta = {
          type: 'fileChunk',
          transferId: pc.transferId,
          index: pc.index,
          offset: pc.offset,
          size: pc.size
        };
        const target = online.get(t.to_user);
        if (target) target.forEach(s => {
          s.send(JSON.stringify(meta));
          s.send(raw);
        });

        const progress = {
          type: 'fileProgress',
          transferId: pc.transferId,
          index: pc.index,
          receivedBytes: recv.s,
          totalChunks: t.total_chunks,
          size: t.size
        };
        const self = online.get(t.from_user);
        if (self) self.forEach(s => s.send(JSON.stringify(progress)));

        finalizeTransfer(pc.transferId);
        return;
      }

      // 文本帧
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }

      if (msg.type === 'fileMeta') {
        const { transferId, from, to, fileName, size, mime, sha256, chunkSize, totalChunks } = msg;
        if (!isFriend(from, to)) {
          ws.send(JSON.stringify({ type: 'fileError', transferId, msg: '非好友不能发送文件' }));
          return;
        }
        const exist = getTransfer(transferId);
        if (!exist) {
          db.prepare(`
            INSERT INTO file_transfers (transfer_id, from_user, to_user, file_name, size, mime, sha256, chunk_size, total_chunks, received_bytes, status)
            VALUES (?,?,?,?,?,?,?,?,?,0,'uploading')
          `).run(transferId, from, to, fileName, size, mime, sha256, chunkSize, totalChunks);
        }
        const forward = { type: 'fileMeta', transferId, from, to, fileName, size, mime, sha256, chunkSize, totalChunks };
        const target = online.get(to);
        if (target) target.forEach(s => s.send(JSON.stringify(forward)));
        ws.send(JSON.stringify({ type: 'fileMetaAck', transferId }));
        console.log(`[文件] 接收元数据 ${fileName} 大小=${size} 发送方=${from} 接收方=${to}`);

      } else if (msg.type === 'fileChunk') {
        // 记录待落盘分片，下一个二进制帧对应它
        pendingChunk.set(ws, { transferId: msg.transferId, index: msg.index, offset: msg.offset, size: msg.size });

      } else if (msg.type === 'fileResume') {
        // 断点续传查询：返回已完成分片索引与状态
        const t = getTransfer(msg.transferId);
        if (!t) {
          ws.send(JSON.stringify({ type: 'fileResumeAck', transferId: msg.transferId, exists: false, done: false, chunks: [] }));
          return;
        }
        ws.send(JSON.stringify({
          type: 'fileResumeAck',
          transferId: msg.transferId,
          exists: true,
          done: t.status === 'done',
          chunks: receivedChunks(msg.transferId),
          receivedBytes: t.received_bytes
        }));
        console.log(`[文件] 断点续传查询 ${msg.transferId} 已完成分片=${receivedChunks(msg.transferId).length}/${t.total_chunks}`);
      }
    });
  });

  // ---------- HTTP 接口 ----------
  // 我收发过的文件列表
  app.get('/api/files/list', (req, res) => {
    const user = req.query.user;
    const rows = db.prepare(`
      SELECT * FROM file_transfers WHERE from_user=? OR to_user=? ORDER BY created_at DESC
    `).all(user, user);
    res.json({ ok: true, data: rows });
  });

  // 下载完整文件
  app.get('/api/files/download/:transferId', (req, res) => {
    const t = getTransfer(req.params.transferId);
    if (!t) return res.status(404).json({ ok: false, msg: '文件不存在' });
    if (t.status !== 'done') return res.status(409).json({ ok: false, msg: '文件尚未传输完成' });

    const dir = path.join(filesDir, safeName(t.from_user));
    const finalPath = path.join(dir, `${t.transfer_id}__${safeName(t.file_name)}`);
    if (!fs.existsSync(finalPath)) return res.status(404).json({ ok: false, msg: '文件已清理' });

    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(t.file_name)}`);
    res.setHeader('Content-Type', t.mime || 'application/octet-stream');
    fs.createReadStream(finalPath).pipe(res);
  });
}

module.exports = { setupFileTransfer };
