import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LISTEN_PORT = Number(process.env.PORT || 3000);
const UPSTREAM_HOST = "127.0.0.1";
const UPSTREAM_PORT = 3001;
const UPSTREAM_ORIGIN = `http://${UPSTREAM_HOST}:${UPSTREAM_PORT}`;

const remotionCli = path.join(__dirname, "node_modules/@remotion/cli/remotion-cli.js");

const child = spawn(
  process.execPath,
  [remotionCli, "studio", "src/index.ts", `--port=${UPSTREAM_PORT}`, "--no-open"],
  {
    cwd: __dirname,
    stdio: "inherit",
    env: process.env,
  },
);

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});

const shutdown = (signal) => {
  if (!child.killed) {
    child.kill(signal);
  }
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

function rewriteHeaders(rawHeaders) {
  const headers = { ...rawHeaders, host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}` };
  if (typeof headers.origin === "string") {
    headers.origin = UPSTREAM_ORIGIN;
  }
  if (typeof headers.referer === "string") {
    try {
      const refUrl = new URL(headers.referer);
      headers.referer = `${UPSTREAM_ORIGIN}${refUrl.pathname}${refUrl.search}`;
    } catch {
      delete headers.referer;
    }
  }
  return headers;
}

function forwardHttp(req, res, attempt = 0) {
  const proxyReq = http.request(
    {
      hostname: UPSTREAM_HOST,
      port: UPSTREAM_PORT,
      path: req.url,
      method: req.method,
      headers: rewriteHeaders(req.headers),
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on("error", (err) => {
    if (err.code === "ECONNREFUSED" && attempt < 40 && !res.headersSent) {
      setTimeout(() => forwardHttp(req, res, attempt + 1), 250);
      return;
    }
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain" });
    }
    res.end(`Studio upstream error: ${err.message}`);
  });

  req.pipe(proxyReq);
}

const server = http.createServer((req, res) => {
  res.setTimeout(0);
  forwardHttp(req, res);
});

server.on("upgrade", (req, clientSocket, head) => {
  const upstreamSocket = net.connect(UPSTREAM_PORT, UPSTREAM_HOST, () => {
    const headers = rewriteHeaders(req.headers);
    const headerLines = Object.entries(headers).flatMap(([key, value]) => {
      if (value === undefined) return [];
      if (Array.isArray(value)) return value.map((v) => `${key}: ${v}`);
      return `${key}: ${value}`;
    });
    const rawRequest =
      `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n` +
      `${headerLines.join("\r\n")}\r\n\r\n`;
    upstreamSocket.write(rawRequest);
    if (head.length > 0) {
      upstreamSocket.write(head);
    }
    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);
  });

  upstreamSocket.on("error", () => clientSocket.destroy());
  clientSocket.on("error", () => upstreamSocket.destroy());
});

server.listen(LISTEN_PORT, "0.0.0.0", () => {
  console.log(`Remotion Studio proxy listening on http://0.0.0.0:${LISTEN_PORT} -> ${UPSTREAM_ORIGIN}`);
});
