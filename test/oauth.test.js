import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OAuthBridge, allowedRedirect, redirectAllowlist } from '../srv/lib/oauth.js';
const credentials = { url: 'https://tenant.authentication.example', clientid: 'server-client', clientsecret: 'server-secret', xsappname: 's4q!t1' };
const callback = 'http://127.0.0.1:45678/callback';
const verifier = 'a'.repeat(43);

test('registration accepts only loopback callbacks and detects altered client IDs', () => {
  const bridge = new OAuthBridge(credentials, 'https://mcp.example');
  const client = bridge.registration({ redirect_uris: [callback], token_endpoint_auth_method: 'none' });
  assert.equal(bridge.client(client.client_id).redirect, callback);
  assert.equal(new OAuthBridge(credentials, 'https://mcp.example').client(client.client_id).redirect, callback);
  const parts = client.client_id.split('.');
  parts[1] = Buffer.from(JSON.stringify({ redirect: 'http://localhost:4000/steal' })).toString('base64url');
  assert.throws(() => bridge.client(parts.join('.')), /invalid_client/);
  for (const uri of ['invalid-url', 'https://attacker.example/callback', 'http://localhost.evil:8080/callback', 'http://user@localhost:8080/callback', 'http://localhost:8080/callback#fragment']) assert.throws(() => allowedRedirect(uri), error => error.statusCode === 400 && error.error === 'invalid_redirect_uri');
});

test('authorization requires S256 PKCE, exact registered redirect and this MCP resource', () => {
  const bridge = new OAuthBridge(credentials, 'https://mcp.example');
  assert.equal(bridge.resourceMetadata().resource, 'https://mcp.example/mcp');
  const client = bridge.registration({ redirect_uris: [callback] });
  const query = { client_id: client.client_id, response_type: 'code', redirect_uri: callback, code_challenge: verifier, code_challenge_method: 'S256', state: 'desktop-state', resource: bridge.resource };
  const upstream = new URL(bridge.authorization(query));
  assert.equal(upstream.origin, 'https://tenant.authentication.example');
  assert.equal(upstream.searchParams.get('idp'), 'sap.default');
  assert.equal(upstream.searchParams.get('client_id'), 'server-client');
  assert.equal(upstream.searchParams.get('state'), 'desktop-state');
  assert.equal(upstream.searchParams.get('code_challenge'), verifier);
  assert.equal(upstream.searchParams.get('client_secret'), null);assert.equal(upstream.searchParams.get('scope'),null,'XSUAA must retain assigned role scopes');
  assert.throws(() => bridge.authorization({ ...query, code_challenge_method: 'plain' }), /invalid_request/);
  assert.throws(() => bridge.authorization({ ...query, redirect_uri: 'http://localhost:45678/other' }), /invalid_request/);
  assert.throws(() => bridge.authorization({ ...query, resource: 'https://other.example/mcp' }), /invalid_target/);
  assert.throws(() => bridge.authorization({ ...query, resource: 'https://mcp.example/mcp/s4q' }), /invalid_target/);
  assert.throws(() => bridge.authorization({ ...query, scope: 'admin' }), /invalid_scope/);
});

test('code exchange keeps the secret server-side and binds encrypted refresh tokens to the desktop client', async () => {
  const calls = [];
  const mock = async (url, options) => {
    calls.push({ url: String(url), options, form: new URLSearchParams(options.body) });
    return new Response(JSON.stringify({ access_token: 'app-user-jwt', token_type: 'bearer', expires_in: 3600, refresh_token: 'upstream-refresh-secret' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const bridge = new OAuthBridge(credentials, 'https://mcp.example', mock);
  const client = bridge.registration({ redirect_uris: [callback] });
  const tokens = await bridge.token({ client_id: client.client_id, grant_type: 'authorization_code', redirect_uri: callback, code: 'one-time-code', code_verifier: verifier, resource: bridge.resource });
  assert.equal(calls[0].form.get('code_verifier'), verifier);
  assert.equal(calls[0].options.headers.Authorization, `Basic ${Buffer.from('server-client:server-secret').toString('base64')}`);
  assert.equal(bridge.access(tokens.access_token), 'app-user-jwt');
  assert(!tokens.refresh_token.includes('upstream-refresh-secret'));
  const restart = new OAuthBridge(credentials, 'https://mcp.example', mock);
  await restart.token({ client_id: client.client_id, grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
  assert.equal(calls[1].form.get('refresh_token'), 'upstream-refresh-secret');
  const other = bridge.registration({ redirect_uris: [callback] });
  await assert.rejects(bridge.token({ client_id: other.client_id, grant_type: 'refresh_token', refresh_token: tokens.refresh_token }), /invalid_grant/);
  await assert.rejects(bridge.token({ client_id: client.client_id, grant_type: 'refresh_token', refresh_token: tokens.refresh_token + 'x' }), /invalid_grant/);
  assert.equal(calls.length, 2);
  await assert.rejects(bridge.token({ client_id: client.client_id, grant_type: 'client_credentials' }), /unsupported_grant_type/);
});

test('upstream error bodies never reach OAuth clients', async () => {
  const bridge = new OAuthBridge(credentials, 'https://mcp.example', async () => new Response('secret client credentials in upstream error', { status: 401 }));
  const client = bridge.registration({ redirect_uris: [callback] });
  await assert.rejects(bridge.token({ client_id: client.client_id, grant_type: 'authorization_code', redirect_uri: callback, code: 'code', code_verifier: verifier }), error => error.message === 'invalid_grant' && !JSON.stringify(error).includes('secret client credentials'));
});
test('manual re-authentication accepts a fresh PKCE flow for the same desktop client', () => {
  const bridge = new OAuthBridge(credentials, 'https://mcp.example');
  const client = bridge.registration({ redirect_uris: [callback] });
  const query = { client_id: client.client_id, response_type: 'code', redirect_uri: callback, code_challenge_method: 'S256' };
  const first = new URL(bridge.authorization({ ...query, state: 'initial-sign-in', code_challenge: 'a'.repeat(43) }));
  const again = new URL(bridge.authorization({ ...query, state: 'manual-sign-in', code_challenge: 'b'.repeat(43) }));
  assert.equal(again.searchParams.get('state'), 'manual-sign-in');
  assert.equal(again.searchParams.get('code_challenge'), 'b'.repeat(43));
  assert.equal(again.searchParams.get('redirect_uri'), callback);
  assert.equal(again.searchParams.get('client_id'), credentials.clientid);
  assert.notEqual(first.href, again.href);
});

test('automatic refresh keeps a fixed 72-hour session deadline across rotation and restarts', async () => {
  const originalNow = Date.now;
  const start = 1800000000000;
  let now = start, count = 0;
  Date.now = () => now;
  try {
    const mock = async () => { count++; return new Response(JSON.stringify({access_token:'app-user-jwt',token_type:'bearer',expires_in:3600,refresh_token:'upstream-'+count}),{status:200}); };
    const bridge = new OAuthBridge(credentials,'https://mcp.example',mock);
    const client = bridge.registration({redirect_uris:[callback]});
    const first = await bridge.token({client_id:client.client_id,grant_type:'authorization_code',redirect_uri:callback,code:'code',code_verifier:verifier});
    now = start + 71 * 3600000;
    const rotated = await new OAuthBridge(credentials,'https://mcp.example',mock).token({client_id:client.client_id,grant_type:'refresh_token',refresh_token:first.refresh_token});
    assert.equal(rotated.expires_in,3600);
    now = start + 72 * 3600000 - 10000;
    const final = await bridge.token({client_id:client.client_id,grant_type:'refresh_token',refresh_token:rotated.refresh_token});
    assert.equal(final.expires_in,10);
    now = start + 72 * 3600000;
    await assert.rejects(bridge.token({client_id:client.client_id,grant_type:'refresh_token',refresh_token:final.refresh_token}),e=>e.error==='invalid_grant');
    assert.equal(count,3,'expired refresh must never reach XSUAA');
    assert.throws(()=>bridge.access(final.access_token),e=>e.error==='invalid_token');
  } finally { Date.now = originalNow; }
});

test('opaque access tokens expire after an hour and reject tampering, other resources and raw JWTs',async()=>{
  const originalNow = Date.now;
  let now = 1800000000000;
  Date.now = () => now;
  try {
    const mock = async()=>new Response(JSON.stringify({access_token:'app-user-jwt',token_type:'bearer',expires_in:43200,refresh_token:'upstream'}),{status:200});
    const bridge=new OAuthBridge(credentials,'https://mcp.example',mock);
    const client=bridge.registration({redirect_uris:[callback]});
    const tokens=await bridge.token({client_id:client.client_id,grant_type:'authorization_code',redirect_uri:callback,code:'code',code_verifier:verifier});
    assert.equal(tokens.expires_in,3600);
    assert.notEqual(tokens.access_token,'app-user-jwt');
    assert.equal(new OAuthBridge(credentials,'https://mcp.example').access(tokens.access_token),'app-user-jwt');
    assert.throws(()=>bridge.access('app-user-jwt'),e=>e.error==='invalid_token');
    assert.throws(()=>bridge.access(tokens.access_token+'x'),e=>e.error==='invalid_token');
    assert.throws(()=>new OAuthBridge(credentials,'https://other.example').access(tokens.access_token),e=>e.error==='invalid_token');
    now += 3600000;
    assert.throws(()=>bridge.access(tokens.access_token),e=>e.error==='invalid_token');
  } finally { Date.now=originalNow; }
});

test('OAuth keeps role scopes in the backend JWT and never narrows them during refresh',async()=>{
 const calls=[];const request=async(url,options)=>{calls.push(new URLSearchParams(options.body));return Response.json({access_token:'full-role-user-jwt',token_type:'bearer',expires_in:3600,refresh_token:'refresh',scope:'openid s4q!t1.Reader s4q!t1.CER s4q!t1.CER_Manager s4q!t1.RelationshipAdmin'});};
 const bridge=new OAuthBridge(credentials,'https://mcp.example',request),client=bridge.registration({redirect_uris:[callback]});const first=await bridge.token({client_id:client.client_id,grant_type:'authorization_code',redirect_uri:callback,code:'code',code_verifier:verifier});assert.equal(first.scope,'openid s4q!t1.Reader');assert.equal(bridge.access(first.access_token),'full-role-user-jwt');
 await bridge.token({client_id:client.client_id,grant_type:'refresh_token',refresh_token:first.refresh_token,scope:first.scope});assert.equal(calls[1].get('scope'),null);assert.equal(calls[1].get('grant_type'),'refresh_token');
 await assert.rejects(bridge.token({client_id:client.client_id,grant_type:'refresh_token',refresh_token:first.refresh_token,scope:'s4q!t1.CER_Manager'}),e=>e.error==='invalid_scope');
});

test('exact HTTPS redirects are allowed only when listed in OAUTH_REDIRECT_ALLOWLIST', () => {
  const hosted = 'https://client.example/oauth/callback';
  assert.deepEqual(redirectAllowlist(` ${hosted} ,`), [hosted]);
  assert.throws(() => redirectAllowlist('http://client.example/callback'), /https/);
  assert.throws(() => allowedRedirect(hosted), /invalid_redirect_uri/);
  assert.equal(allowedRedirect(hosted, [hosted]), hosted);
  assert.throws(() => allowedRedirect(`${hosted}/other`, [hosted]), /invalid_redirect_uri/);
  const bridge = new OAuthBridge(credentials, 'https://mcp.example', fetch, 'sap.default', [hosted]);
  const client = bridge.registration({ redirect_uris: [hosted] });
  assert.equal(bridge.client(client.client_id).redirect, hosted);
  assert.throws(() => new OAuthBridge(credentials, 'https://mcp.example').client(client.client_id), /invalid_redirect_uri/);
});

test('the identity provider is configurable for IAS-based subaccounts', () => {
  const bridge = new OAuthBridge(credentials, 'https://mcp.example', fetch, 'sap.custom');
  const client = bridge.registration({ redirect_uris: [callback] });
  const upstream = new URL(bridge.authorization({ client_id: client.client_id, response_type: 'code', redirect_uri: callback, code_challenge: verifier, code_challenge_method: 'S256' }));
  assert.equal(upstream.searchParams.get('idp'), 'sap.custom');
  assert.equal(bridge.scope, 's4q!t1.Reader');
});
