// Receives the logs of the other services in the account test (CON) on port
// 9001 and serves them as JSON on port 9002. The first line sent by each
// service is its name. Everything stays in memory.
const http = require('node:http');
const net = require('node:net');

const logs = {};

net
  .createServer((socket) => {
    let name;
    let start = '';
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      let text = chunk;
      if (!name) {
        start += chunk;
        const end = start.indexOf('\n');
        if (end < 0) return;
        name = start.slice(0, end);
        logs[name] = logs[name] || '';
        text = start.slice(end + 1);
      }
      logs[name] += text;
    });
  })
  .listen(9001);

http.createServer((_request, response) => response.end(JSON.stringify(logs))).listen(9002);
