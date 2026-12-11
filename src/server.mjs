// Node HTTP adapter (Render, local development). No framework: converts IncomingMessage to a web Request.
import { createServer } from 'node:http';
import { loadEnvFile } from './config/env.mjs';

loadEnvFile();
const { handle } = await import('./app.mjs');

const PORT = Number(process.env.PORT) || 8787;
const MAX_BODY = 64 * 1024;

const server = createServer(async (incoming, outgoing) => {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of incoming) {
      size += chunk.length;
      if (size > MAX_BODY) {
        outgoing.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const host = incoming.headers.host ?? `localhost:${PORT}`;
    // Behind a TLS-terminating proxy the public scheme matters: admin same-origin checks compare it.
    const proto = process.env.TRUST_PROXY === '1' && String(incoming.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https' ? 'https' : 'http';
    const req = new Request(`${proto}://${host}${incoming.url}`, {
      method: incoming.method,
      headers: Object.entries(incoming.headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]])),
      body: ['GET', 'HEAD'].includes(incoming.method) ? undefined : Buffer.concat(chunks),
    });
    // Behind Render's proxy the client address is the first X-Forwarded-For entry.
    const ip = process.env.TRUST_PROXY === '1'
      ? String(incoming.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || incoming.socket.remoteAddress
      : incoming.socket.remoteAddress;
    const res = await handle(req, { ip });
    const headers = Object.fromEntries(res.headers);
    const cookies = res.headers.getSetCookie();
    if (cookies.length) headers['set-cookie'] = cookies; // Object.fromEntries would merge them into one
    outgoing.writeHead(res.status, headers);
    outgoing.end(Buffer.from(await res.arrayBuffer()));
  } catch (error) {
    console.error('Server error:', error);
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end();
  }
});

server.listen(PORT, () => console.log(`NF Skills reel bootcamp API on http://localhost:${PORT}`));
