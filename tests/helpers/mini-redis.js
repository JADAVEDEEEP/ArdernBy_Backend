// A tiny RESP (Redis protocol) server for tests: just enough of Redis for the rate limiter
// (SET ... PX ... NX, INCR, PTTL, MULTI/EXEC, plus the handshake commands ioredis sends).
// The REAL ioredis client talks to it over TCP, so two "server instances" in a test share
// counters exactly as they would through a real Redis.
const net = require("net");

const bulk = (s) => (s === null ? "$-1\r\n" : `$${Buffer.byteLength(String(s))}\r\n${s}\r\n`);
const int = (n) => `:${n}\r\n`;

function startMiniRedis() {
  const data = new Map(); // key -> { value, expiresAt }
  const log = [];
  const sockets = new Set();

  const live = (key) => {
    const entry = data.get(key);
    if (!entry) return null;
    if (entry.expiresAt && entry.expiresAt <= Date.now()) {
      data.delete(key);
      return null;
    }
    return entry;
  };

  const run = (args) => {
    const cmd = String(args[0]).toUpperCase();
    log.push(cmd);
    switch (cmd) {
      case "PING": return "+PONG\r\n";
      case "SET": {
        const key = args[1];
        const flags = args.slice(3).map((x) => String(x).toUpperCase());
        const nx = flags.includes("NX");
        const px = flags.includes("PX") ? Number(args.slice(3)[flags.indexOf("PX") + 1]) : null;
        if (nx && live(key)) return "$-1\r\n";
        data.set(key, { value: String(args[2]), expiresAt: px ? Date.now() + px : null });
        return "+OK\r\n";
      }
      case "INCR": {
        const key = args[1];
        const entry = live(key) || { value: "0", expiresAt: null };
        entry.value = String(Number(entry.value) + 1);
        data.set(key, entry);
        return int(entry.value);
      }
      case "PTTL": {
        const entry = live(args[1]);
        if (!entry) return int(-2);
        return int(entry.expiresAt ? Math.max(0, entry.expiresAt - Date.now()) : -1);
      }
      case "GET": {
        const entry = live(args[1]);
        return bulk(entry ? entry.value : null);
      }
      case "QUIT": return "+OK\r\n";
      // Handshake: ioredis tries RESP3 (HELLO) and falls back when a server does not know it,
      // like a Redis older than 6; CLIENT SETINFO / SELECT are simply accepted.
      case "HELLO": return "-ERR unknown command 'hello', with args beginning with: \r\n";
      case "CLIENT":
      case "SELECT": return "+OK\r\n";
      default: return "-ERR unknown command\r\n";
    }
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    let queued = null; // commands held inside MULTI

    // RESP arrays of bulk strings only (that is all clients send).
    const parse = () => {
      const text = buffer.toString("latin1");
      if (text[0] !== "*") return null;
      const eol = text.indexOf("\r\n");
      if (eol < 0) return null;
      const count = Number(text.slice(1, eol));
      let pos = eol + 2;
      const args = [];
      for (let i = 0; i < count; i += 1) {
        if (text[pos] !== "$") return null;
        const lineEnd = text.indexOf("\r\n", pos);
        if (lineEnd < 0) return null;
        const len = Number(text.slice(pos + 1, lineEnd));
        const start = lineEnd + 2;
        if (text.length < start + len + 2) return null;
        args.push(text.slice(start, start + len));
        pos = start + len + 2;
      }
      buffer = buffer.subarray(pos);
      return args;
    };

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let args = parse(); args; args = parse()) {
        const cmd = String(args[0]).toUpperCase();
        if (cmd === "MULTI") { queued = []; socket.write("+OK\r\n"); continue; }
        if (cmd === "EXEC") {
          const replies = (queued || []).map(run);
          queued = null;
          socket.write(`*${replies.length}\r\n${replies.join("")}`);
          continue;
        }
        if (queued) { queued.push(args); socket.write("+QUEUED\r\n"); continue; }
        socket.write(run(args));
      }
    });
    socket.on("error", () => {});
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `redis://127.0.0.1:${server.address().port}`,
        data,
        log,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

module.exports = { startMiniRedis };
