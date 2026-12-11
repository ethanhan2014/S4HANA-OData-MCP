import cds from '@sap/cds';
import express, { type RequestHandler } from 'express';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { limits } from './config.js';
import { createMcpServer } from './mcp.js';
import { OAuthBridge, oauthHandler, redirectAllowlist, type XsuaaCredentials } from './oauth.js';

// Resolve CAP environment before reading .env or choosing authentication middleware.
const production = cds.env.profiles.includes('production');
const PORT = process.env.PORT ?? 4004;

const authorize = (role: string, publicUrl: string): RequestHandler => (_req, res, next) => {
  const user = cds.context?.user;
  if (!user?.is('authenticated-user')) {
    res.set('WWW-Authenticate', cds.env.requires.auth.kind === 'xsuaa'
      ? `Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource/mcp"`
      : 'Basic realm="OData MCP development"');
    res.status(401).json({ error: 'Authentication required' });
  } else if (user.is('system-user') || (!user.is(role) && !(role === 'Reader' && user.is('Administrator')))) {
    res.status(403).json({ error: 'Insufficient end-user permissions' });
  } else next();
};

/** Desktop MCP clients log in through this bridge; it hands CAP the inner XSUAA JWT only after the sealed token checks out. */
function mountOAuthBridge(app: express.Application, publicUrl: string): OAuthBridge {
  const credentials = cds.env.requires.auth.credentials as XsuaaCredentials | undefined;
  if (!credentials?.clientsecret || !credentials?.clientid || !credentials?.url || !credentials?.xsappname) {
    throw new Error('Bind the application XSUAA service before starting this server');
  }
  const bridge = new OAuthBridge(credentials, publicUrl, fetch, process.env.SAP_IDP || 'sap.default', redirectAllowlist());
  app.get(['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'], (_req, res) => res.json(bridge.resourceMetadata()));
  app.get('/.well-known/oauth-authorization-server', (_req, res) => res.json(bridge.authorizationMetadata()));
  app.post('/oauth/register', express.json({ limit: '8kb' }), oauthHandler((req, res) => res.status(201).json(bridge.registration(req.body))));
  app.get('/oauth/authorize', oauthHandler((req, res) => res.redirect(bridge.authorization(req.query))));
  app.post('/oauth/token', express.urlencoded({ extended: false, limit: '32kb' }), oauthHandler(async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' }).json(await bridge.token(req.body));
  }));
  return bridge;
}

function unsealToken(bridge: OAuthBridge): RequestHandler {
  return (req, res, next) => {
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization || '')?.[1];
    try {
      req.headers.authorization = `Bearer ${bridge.access(token)}`;
    } catch {
      // Raw XSUAA bearer tokens are rejected too: only desktop clients that completed the bridge login get in.
      return res.set('WWW-Authenticate', `Bearer resource_metadata="${bridge.publicUrl}/.well-known/oauth-protected-resource/mcp", scope="${bridge.scope}"`)
        .status(401).json({ error: 'invalid_token' });
    }
    next();
  };
}

cds.on('bootstrap', app => {
  limits();
  const publicUrl = new URL(process.env.PUBLIC_URL ?? `http://localhost:${PORT}`);
  if (production && publicUrl.protocol !== 'https:') throw new Error('Set PUBLIC_URL to the HTTPS backend application URL');
  const bridge = cds.env.requires.auth.kind === 'xsuaa' ? mountOAuthBridge(app, publicUrl.origin) : undefined;

  app.use('/whitelist', ...cds.middlewares.before, authorize('Administrator', publicUrl.origin), (_req, res, next) => {
    res.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  }, express.static(fileURLToPath(new URL('../whitelist/', import.meta.url))));

  app.use('/mcp', (req, res, next) => {
    const allowedOrigins = production ? [publicUrl.origin] : [publicUrl.origin, `http://127.0.0.1:${publicUrl.port}`];
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return res.status(403).json({ error: 'Origin is not allowed' });
    next();
  }, ...(bridge ? [unsealToken(bridge)] : []), ...cds.middlewares.before, authorize('Reader', publicUrl.origin));
  app.post('/mcp', express.json({ limit: '64kb' }), async (req, res) => {
    // One server per request keeps user tokens isolated and avoids instance affinity on CF.
    const user = cds.context?.user;
    const server = createMcpServer(user?.authInfo?.token.jwt, user?.id);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({ error: 'MCP request failed' });
    }
  });
  app.all('/mcp', (_req, res) => res.set('Allow', 'POST').status(405).end());
});

export default cds.server;
