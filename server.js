const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const PORT = 3000;

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

const server = http.createServer(app);
server.listen(PORT, '127.0.0.1', () => {
  console.log(`服务启动，端口：${PORT}`);
  console.log(`本机访问：http://127.0.0.1:${PORT}`);
});

const wss = new WebSocket.Server({ server });
console.log("WebSocket 服务就绪");

wss.on('connection', (ws) => {
  console.log("有客户端连接");
  ws.on('message', (data) => {
    console.log("收到：", data.toString());
  });
  ws.on('close', () => {
    console.log("客户端断开");
  });
  ws.send(JSON.stringify({ type: "welcome", msg: "连接成功" }));
});