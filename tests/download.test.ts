import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { verifyPublic } from "../scripts/github.ts";
import { digest } from "../scripts/local.ts";

test("a stalled large response can be verified through public byte ranges", async (t) => {
  const rangeSize = 4 * 1024 * 1024;
  const bytes = Buffer.alloc(rangeSize * 4 + 1);
  for (let offset = 0; offset < bytes.length; offset += rangeSize) {
    bytes[offset] = 1 + offset / rangeSize;
  }
  const requested: number[] = [];
  const server = createServer((request, response) => {
    if (!request.headers.range) {
      response.writeHead(200, { "Content-Length": bytes.length, "Accept-Ranges": "bytes" });
      response.flushHeaders();
      return;
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range);
    if (!match) {
      response.writeHead(416).end();
      return;
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    requested.push(start);
    response.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${bytes.length}` });
    response.end(bytes.subarray(start, end + 1));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/bundle.hbc`;
  await verifyPublic(url, digest(bytes), bytes.length);
  assert.deepEqual(requested.sort((left, right) => left - right), [0, 1, 2, 3, 4].map((index) => index * rangeSize));
  await assert.rejects(verifyPublic(url, "0".repeat(64), bytes.length), /SHA-256/);
});
