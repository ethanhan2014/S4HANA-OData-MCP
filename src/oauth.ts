import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';

export type XsuaaCredentials = { url: string; clientid: string; clientsecret: string; xsappname: string };
type Fetch = typeof fetch;
const SESSION_SECONDS = 72 * 60 * 60;
const oauthError = (error: string, statusCode = 400) => Object.assign(new Error(error), { error, statusCode });

/** Desktop clients use loopback callbacks; exact HTTPS callbacks can be allowed via OAUTH_REDIRECT_ALLOWLIST. */
export function allowedRedirect(value: unknown, allowlist: readonly string[] = []): string {
  if (typeof value !== 'string' || value.length > 512) throw oauthError('invalid_redirect_uri');
  let uri: URL;
  try { uri = new URL(value); } catch { throw oauthError('invalid_redirect_uri'); }
  if (uri.username || uri.password || uri.hash) throw oauthError('invalid_redirect_uri');
  if (uri.protocol === 'https:' && allowlist.includes(uri.href)) return uri.href;
  if (uri.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(uri.hostname) || !uri.port || uri.search) {
    throw oauthError('invalid_redirect_uri');
  }
  return uri.href;
}

export function redirectAllowlist(value = process.env.OAUTH_REDIRECT_ALLOWLIST ?? ''): string[] {
  return value.split(',').map(item => item.trim()).filter(Boolean).map(item => {
    const uri = new URL(item);
    if (uri.protocol !== 'https:') throw new Error('OAUTH_REDIRECT_ALLOWLIST accepts only https:// URIs');
    return uri.href;
  });
}

export class OAuthBridge {
  readonly resource: string;
  readonly scope: string;
  private readonly signingKey: Buffer;
  private readonly refreshKey: Buffer;
  private readonly accessKey: Buffer;

  constructor(readonly credentials: XsuaaCredentials, readonly publicUrl: string, private readonly request: Fetch = fetch, readonly idp = 'sap.default', private readonly allowlist: readonly string[] = []) {
    this.publicUrl = new URL(publicUrl).origin;
    this.resource = `${this.publicUrl}/mcp`;
    this.scope = `${credentials.xsappname}.Reader`;
    this.signingKey = Buffer.from(hkdfSync('sha256', credentials.clientsecret, 'odata-mcp-template', 'client-registration', 32));
    this.refreshKey = Buffer.from(hkdfSync('sha256', credentials.clientsecret, 'odata-mcp-template', 'refresh-token', 32));
    this.accessKey = Buffer.from(hkdfSync('sha256', credentials.clientsecret, 'odata-mcp-template', 'access-token', 32));
  }

  registration(metadata: any): any {
    if (!metadata || typeof metadata !== 'object' || !Array.isArray(metadata.redirect_uris) || metadata.redirect_uris.length !== 1 || (metadata.token_endpoint_auth_method && metadata.token_endpoint_auth_method !== 'none')) {
      throw oauthError('invalid_client_metadata');
    }
    const redirect = allowedRedirect(metadata.redirect_uris[0], this.allowlist);
    const payload = Buffer.from(JSON.stringify({ redirect, nonce: randomBytes(16).toString('base64url') })).toString('base64url');
    const signature = createHmac('sha256', this.signingKey).update(payload).digest('base64url');
    // Signed registration IDs survive restarts without storing client secrets or a client database.
    return { client_id: `mcp.${payload}.${signature}`, client_id_issued_at: Math.floor(Date.now() / 1000), redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };
  }

  client(clientId: unknown): { redirect: string } {
    if (typeof clientId !== 'string' || clientId.length > 2048) throw oauthError('invalid_client', 401);
    const [prefix, payload, signature, extra] = clientId.split('.');
    if (prefix !== 'mcp' || !payload || !signature || extra) throw oauthError('invalid_client', 401);
    const expected = createHmac('sha256', this.signingKey).update(payload).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw oauthError('invalid_client', 401);
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return { redirect: allowedRedirect(data.redirect, this.allowlist) };
  }

  private checkResource(value: unknown): void {
    if (value !== undefined && value !== this.resource) throw oauthError('invalid_target');
  }

  private checkScopes(value: unknown): string {
    if (value !== undefined && typeof value !== 'string') throw oauthError('invalid_scope');
    const scopes = value ? (value as string).split(' ') : ['openid', this.scope];
    if (scopes.some(scope => !['openid', this.scope].includes(scope))) throw oauthError('invalid_scope');
    return ['openid', this.scope].join(' ');
  }

  authorization(query: any): string {
    const client = this.client(query.client_id);
    this.checkResource(query.resource);
    if (query.response_type !== 'code' || query.redirect_uri !== client.redirect || query.code_challenge_method !== 'S256' || typeof query.code_challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(query.code_challenge)) {
      throw oauthError('invalid_request');
    }
    if (query.state !== undefined && (typeof query.state !== 'string' || query.state.length > 1024)) throw oauthError('invalid_request');
    const url = new URL('/oauth/authorize', this.credentials.url);
    this.checkScopes(query.scope);
    // Let XSUAA include assigned role scopes; an explicit transport scope would remove them.
    url.search = new URLSearchParams({ response_type: 'code', client_id: this.credentials.clientid, redirect_uri: client.redirect, code_challenge: query.code_challenge, code_challenge_method: 'S256', ...(query.state ? { state: query.state } : {}), ...(this.idp ? { idp: this.idp } : {}) }).toString();
    return url.href;
  }

  private seal(value: any, key: Buffer, aad: string, prefix: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(aad));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return [prefix, nonce.toString('base64url'), encrypted.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.');
  }

  private open(token: unknown, key: Buffer, aad: string, expectedPrefix: string, error: string): any {
    try {
      if (typeof token !== 'string' || token.length > 20000) throw new Error();
      const [prefix, nonce, encrypted, tag, extra] = token.split('.');
      if (prefix !== expectedPrefix || extra || !nonce || !encrypted || !tag || [nonce, encrypted, tag].some(part => !/^[A-Za-z0-9_-]+$/.test(part) || Buffer.from(part, 'base64url').toString('base64url') !== part)) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64url'));
      decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString());
    } catch { throw oauthError(error, error === 'invalid_token' ? 401 : 400); }
  }

  access(token: unknown): string {
    const value = this.open(token, this.accessKey, this.resource, 'a1', 'invalid_token');
    if (typeof value.jwt !== 'string' || !value.jwt || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= Math.floor(Date.now() / 1000)) throw oauthError('invalid_token', 401);
    return value.jwt;
  }

  async token(body: any): Promise<any> {
    const client = this.client(body.client_id);
    this.checkResource(body.resource);
    const form = new URLSearchParams();
    let sessionExpiresAt = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
    let upstreamRefreshToken: string | undefined;
    if (body.grant_type === 'authorization_code') {
      if (body.redirect_uri !== client.redirect || typeof body.code !== 'string' || !body.code || typeof body.code_verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier)) throw oauthError('invalid_request');
      form.set('grant_type', 'authorization_code');
      form.set('code', body.code);
      form.set('redirect_uri', client.redirect);
      form.set('code_verifier', body.code_verifier);
    } else if (body.grant_type === 'refresh_token') {
      const value = this.open(body.refresh_token, this.refreshKey, body.client_id + this.resource, 'r2', 'invalid_grant');
      if (typeof value.upstreamRefreshToken !== 'string' || !value.upstreamRefreshToken || !Number.isSafeInteger(value.sessionExpiresAt) || value.sessionExpiresAt <= Math.floor(Date.now() / 1000)) throw oauthError('invalid_grant');
      sessionExpiresAt = value.sessionExpiresAt;
      upstreamRefreshToken = value.upstreamRefreshToken;
      form.set('grant_type', 'refresh_token');
      form.set('refresh_token', upstreamRefreshToken!);
      if (body.scope !== undefined) this.checkScopes(body.scope);
    } else throw oauthError('unsupported_grant_type');

    const response = await this.request(new URL('/oauth/token', this.credentials.url), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${Buffer.from(`${this.credentials.clientid}:${this.credentials.clientsecret}`).toString('base64')}` },
      body: form
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw oauthError(response.status < 500 ? 'invalid_grant' : 'server_error', response.status < 500 ? 400 : 502);
    }
    const tokens: any = await response.json();
    if (typeof tokens.access_token !== 'string' || !tokens.access_token || tokens.token_type?.toLowerCase() !== 'bearer' || !Number.isSafeInteger(tokens.expires_in) || tokens.expires_in <= 0 || (tokens.refresh_token !== undefined && (typeof tokens.refresh_token !== 'string' || !tokens.refresh_token))) throw oauthError('server_error', 502);
    upstreamRefreshToken = tokens.refresh_token || upstreamRefreshToken;
    if (!upstreamRefreshToken) throw oauthError('server_error', 502);
    const now = Math.floor(Date.now() / 1000);
    const expiresIn = Math.min(3600, tokens.expires_in, sessionExpiresAt - now);
    if (expiresIn <= 0) throw oauthError('invalid_grant');
    return {
      access_token: this.seal({ jwt: tokens.access_token, expiresAt: now + expiresIn }, this.accessKey, this.resource, 'a1'),
      token_type: 'Bearer', expires_in: expiresIn,
      scope: typeof tokens.scope === 'string' ? tokens.scope.split(' ').filter((scope: string) => ['openid', this.scope].includes(scope)).join(' ') : undefined,
      refresh_token: this.seal({ upstreamRefreshToken, sessionExpiresAt }, this.refreshKey, body.client_id + this.resource, 'r2')
    };
  }

  resourceMetadata(): any { return { resource: this.resource, authorization_servers: [this.publicUrl], scopes_supported: ['openid', this.scope], bearer_methods_supported: ['header'] }; }
  authorizationMetadata(): any {
    return { issuer: this.publicUrl, authorization_endpoint: `${this.publicUrl}/oauth/authorize`, token_endpoint: `${this.publicUrl}/oauth/token`, registration_endpoint: `${this.publicUrl}/oauth/register`, response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'], scopes_supported: ['openid', this.scope] };
  }
}

export function oauthHandler(handler: (req: Request, res: Response) => any) {
  return (req: Request, res: Response) => Promise.resolve().then(() => handler(req, res)).catch((error: any) => {
    res.status(error.statusCode || 502).json({ error: error.error || 'server_error' });
  });
}
