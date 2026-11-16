import { request } from 'node:http';

// Keep passkeys, callbacks and live updates on the AgentFlux origin. The CRM
// owns authentication; no customer data enters the workflow store.
export function setupCrm(app) {
  const target = process.env.AGENTFLUX_CRM_URL && new URL(process.env.AGENTFLUX_CRM_URL);
  const origin = new URL(process.env.AGENTFLUX_CRM_ORIGIN || 'http://localhost:4310').origin;
  app.get('/api/crm', (_req, res) => res.json({ enabled: !!target, origin }));
  app.use('/crm', (req, res) => {
    if (!target) return res.status(404).send('CRM is disabled.');
    const path = req.path;
    const allowed = req.method === 'POST' ? path === '/api/v1/e' :
      req.method === 'GET' && (
        ['/', '/favicon.svg', '/api/v1/health', '/api/v1/stream', '/api/v1/bexio/callback'].includes(path)
        || /^\/assets\/[\w.-]+$/.test(path)
      );
    if (!allowed) return res.sendStatus(404);
    const headers = {};
    for (const key of ['user-agent', 'content-type', 'content-length']) {
      if (req.headers[key]) headers[key] = req.headers[key];
    }
    if (path === '/api/v1/bexio/callback' && req.headers.cookie) {
      headers.cookie = req.headers.cookie.split(';').map(v => v.trim()).filter(v => v.startsWith('crm_bexio=')).join('; ');
    }
    const upstream = request(target, { method: req.method, path: req.url, headers }, response => {
      res.status(response.statusCode);
      for (const key of ['content-type', 'cache-control', 'content-security-policy', 'set-cookie']) {
        if (response.headers[key]) res.setHeader(key, response.headers[key]);
      }
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    upstream.setTimeout(90_000, () => upstream.destroy());
    upstream.on('error', () => {
      if (!res.headersSent) res.status(503).send('CRM is unavailable.');
      else res.destroy();
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
}
