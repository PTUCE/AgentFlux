import type { FastifyInstance } from "fastify";
import { readFile, readdir } from "node:fs/promises";
import { extname, join } from "node:path";

// Serve only the compiled public assets, never a user-supplied path.
export async function serveWeb(app: FastifyInstance, dir: string, key: { kid: string; publicKey: string }) {
  const types: Record<string, string> = {
    ".css": "text/css",
    ".js": "text/javascript",
    ".woff2": "font/woff2",
    ".svg": "image/svg+xml",
  };
  if (![key.kid, key.publicKey].every((s) => /^[\w-]+$/.test(s))) throw new Error("Invalid public key encoding");
  const html = (await readFile(join(dir, "index.html"), "utf8"))
    .replace("__CRM_KID__", key.kid)
    .replace("__CRM_KEY__", key.publicKey);
  app.get("/", async (_, reply) => reply.type("text/html; charset=utf-8")
    .header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self'; object-src 'none'; base-uri 'none'")
    .send(html));
  const assets = (await readdir(join(dir, "assets"))).map((name) => "assets/" + name);
  for (const file of ["favicon.svg", ...assets]) {
    const type = types[extname(file)];
    if (type) app.get("/" + file, async (_, reply) => reply.type(type).send(await readFile(join(dir, file))));
  }
}
