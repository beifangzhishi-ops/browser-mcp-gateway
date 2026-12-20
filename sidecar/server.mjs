import fs from 'node:fs';
import { LiveView } from './live.mjs';
import { execFile } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadConfig } from './config.mjs';
import { BrowserWorkspaceRouter, WORKSPACE_RECOVERY_TIMEOUT_MS } from './workspace.mjs';
import { UpstreamDiagnostics, probeTcpPort } from './upstream-diagnostics.mjs';
import {
  BmgApprovalGate,
  addApprovalToTools,
  approvalUiResource,
  isApprovalTool,
  isApprovalUiResource,
} from './approval/index.mjs';
import { APPROVAL_UI_HTML } from './approval/approval-app.mjs';
import {
  OAuthError,
  OAuthStore,
  OAUTH_SCOPE,
  constantTimeEqual,
  createPkceChallenge,
} from './oauth.mjs';

const execFileAsync = promisify(execFile);
const MAX_BODY_BYTES = 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 120000;
const MAX_UPSTREAM_RESPONSE_BYTES = 8 * 1024 * 1024;
const REGISTRATION_RATE_LIMIT = 20;
const REGISTRATION_RATE_WINDOW_MS = 60 * 1000;
const MCP_SESSION_HEADER = 'mcp-session-id';
const WORKSPACE_BOOTSTRAP_PATH = '/workspace-bootstrap';
const REQUEST_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'authorization',
]);
const RESPONSE_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const AUTHORIZATION_PATH = '/bmg/authorize';
const TOKEN_PATH = '/bmg/token';
const REGISTER_PATH = '/bmg/register';
const REVOKE_PATH = '/bmg/revoke';
const CONSENT_PATH = '/bmg/oauth/consent';
const MCP_PATH = '/bmg/mcp';
const WEB_UNLOCK_PATH = '/bmg/unlock';
const AUTHORIZATION_DISCOVERY_PATHS = new Set([
  '/.well-known/oauth-authorization-server/bmg',
  '/bmg/.well-known/oauth-authorization-server',
]);
const RESOURCE_DISCOVERY_PATHS = new Set([
  '/.well-known/oauth-protected-resource/bmg/mcp',
  '/bmg/mcp/.well-known/oauth-protected-resource',
]);

const WORKSPACE_LOCAL_TOOLS = [
  {
    name: 'bmg_show_workspace',
    description:
      'Show the ownership-verified BMG Edge workspace on desktop and taskbar, retaining visibility until an explicit bmg_hide_workspace or the configured idle cleanup. SHOW is distinct from FOREGROUND and MAXIMIZE. Default activate=false: do not steal focus or resize. For a user request about foreground or maximization, first call bmg_workspace_status. If hidden, tell the user and ask before revealing it; do NOT automatically show it. If already visible, activate=true can request foreground but cannot maximize. For temporary login, QR scanning or manual interaction, keep the window shown until the user finishes, then call bmg_hide_workspace immediately and continue background work. If the user explicitly requests show, do not automatically hide it during later page reads.',
    inputSchema: {
      type: 'object',
      properties: {
        activate: {
          type: 'boolean',
          description: 'false (default): display BMG without taking foreground focus. true: explicitly request BMG foreground activation. Do not infer true from a request merely to show/display the window.',
          default: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'bmg_hide_workspace',
    description:
      'Truly hide the ownership-verified BMG workspace from the desktop and taskbar without closing Edge or tabs or moving/resizing the window. HIDE is not MINIMIZE. This is the default when no user interaction is needed. After temporary browser login, QR scanning or manual verification, hide promptly after the user finishes, before resuming background work. Never hide during a pending manual step, or undo a user-requested display without their instruction. The taskbar API result is not an independent visual confirmation of Explorer.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'bmg_workspace_status',
    description:
      'Read-only inspection of the previously owned BMG Edge window: visibility (visible/hidden/unknown), foreground, maximized and minimized. Does not show, hide, activate, resize, launch/recover Edge or alter workspace state. Call before handling a request for foreground or maximization. If hidden, explain that foreground or maximizing a hidden window is not useful to the user and ask whether to display it first; never silently reveal it. Maximization is different from foreground activation; BMG currently has no maximize control tool. If state is unknown, do not guess.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];
const WORKSPACE_ADDITIONAL_TOOLS = [
  ...WORKSPACE_LOCAL_TOOLS,
];
const WORKSPACE_LOCAL_TOOL_NAMES = new Set(WORKSPACE_LOCAL_TOOLS.map((tool) => tool.name));
const WORKSPACE_INTERACTION_GUIDANCE =
  'For QR login and other manual browser verification, show BMG only if the user must interact with the real window. Keep it visible throughout that manual step, then call bmg_hide_workspace immediately once the user confirms completion or login success is confirmed, and continue the original task in the background. Do not hide while waiting for the user. When a CAPTCHA screenshot alone suffices, leave the window hidden. A user explicitly asking to show the window is different: keep it visible until told to hide or the configured idle cleanup runs. For foreground or maximize requests first call bmg_workspace_status; if hidden, ask before showing. Foreground activation does not maximize.';
const READ_PAGE_LOGIN_GUIDANCE =
  '遇到登录页面时优先使用验证码登录。图形验证码通过 BMG 截图保存图片（savePng=true、storeBase64=false），由 CCM 发布给用户识别；短信验证码先向用户获取手机号，由模型填写并点击发送，再向用户索取收到的验证码并填写登录。模型自行完成其余可执行的操作，登录后继续原任务。';

function logMessage(logger, method, message) {
  if (logger && typeof logger[method] === 'function') {
    logger[method](message);
  }
}

function setNoStore(response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Pragma', 'no-cache');
}

function setCors(response) {
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Session-Id');
}

function createRegistrationLimiter({ limit = REGISTRATION_RATE_LIMIT, windowMs = REGISTRATION_RATE_WINDOW_MS } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(windowMs) || windowMs < 1000) {
    throw new Error('Registration rate limit configuration is invalid.');
  }
  const timestamps = [];
  return {
    consume(now = Date.now()) {
      const cutoff = now - windowMs;
      while (timestamps.length > 0 && timestamps[0] <= cutoff) timestamps.shift();
      if (timestamps.length >= limit) {
        const retryAfterSeconds = Math.max(1, Math.ceil((timestamps[0] + windowMs - now) / 1000));
        return { allowed: false, retryAfterSeconds };
      }
      timestamps.push(now);
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}

function sendJson(response, status, payload, options = {}) {
  const body = JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  if (options.noStore) {
    setNoStore(response);
  }
  if (options.cors) {
    setCors(response);
  }
  response.end(body);
}

function sendHtml(response, status, body) {
  response.statusCode = status;
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  setNoStore(response);
  response.end(body);
}

function readBody(request, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const fail = (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    request.on('data', (chunk) => {
      if (settled) {
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        request.resume();
        fail(new OAuthError('invalid_request', 'Request body is too large.', 413));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
    request.on('aborted', () => {
      fail(new OAuthError('invalid_request', 'Request was aborted.'));
    });
    request.on('error', () => {
      fail(new OAuthError('invalid_request', 'Request body could not be read.'));
    });
  });
}

function getContentType(request) {
  return String(request.headers['content-type'] || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
}

async function readJson(request) {
  const body = await readBody(request);
  try {
    return JSON.parse(body);
  } catch {
    throw new OAuthError('invalid_request', 'Request body must be valid JSON.');
  }
}

async function readForm(request) {
  const body = await readBody(request);
  return new URLSearchParams(body);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderConsentPage(request) {
  const fields = [
    ['client_id', request.clientId],
    ['redirect_uri', request.redirectUri],
    ['response_type', 'code'],
    ['code_challenge', request.codeChallenge],
    ['code_challenge_method', request.codeChallengeMethod],
    ['resource', request.resource],
    ['scope', request.scope],
  ];
  if (request.state) {
    fields.push(['state', request.state]);
  }
  const hiddenFields = fields
    .map(
      ([name, value]) =>
        '<input type="hidden" name="' +
        escapeHtml(name) +
        '" value="' +
        escapeHtml(value) +
        '">',
    )
    .join('');
  const clientLabel = request.clientName
    ? '<p>请求方：' + escapeHtml(request.clientName) + '</p>'
    : '';
  return (
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>BMG 授权</title></head><body>' +
    '<main><h1>BMG 浏览器网关授权</h1>' +
    clientLabel +
    '<p>确认允许该客户端访问浏览器 MCP 工具后，输入本机 approval secret。</p>' +
    '<form method="post" action="' +
    CONSENT_PATH +
    '">' +
    hiddenFields +
    '<label>Approval secret <input name="approval_secret" type="password" ' +
    'autocomplete="off" required></label>' +
    '<button type="submit">批准并继续</button></form></main></body></html>'
  );
}

function parseBearerToken(request) {
  const authorization = request.headers.authorization;
  if (typeof authorization !== 'string') {
    return null;
  }
  const match = authorization.match(/^Bearer ([A-Za-z0-9._~-]+)$/u);
  return match ? match[1] : null;
}

function sendUnauthorized(response, config) {
  response.setHeader(
    'WWW-Authenticate',
    'Bearer resource_metadata="' + config.protectedResourceMetadataUrl + '"',
  );
  sendJson(response, 401, { error: 'invalid_token' }, { noStore: true });
}

function buildAuthorizationServerMetadata(config) {
  return {
    issuer: config.issuer,
    authorization_endpoint: config.issuer + AUTHORIZATION_PATH.slice('/bmg'.length),
    token_endpoint: config.issuer + TOKEN_PATH.slice('/bmg'.length),
    registration_endpoint: config.issuer + REGISTER_PATH.slice('/bmg'.length),
    revocation_endpoint: config.issuer + REVOKE_PATH.slice('/bmg'.length),
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [OAUTH_SCOPE],
    resource_indicators_supported: true,
  };
}

function buildProtectedResourceMetadata(config) {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [OAUTH_SCOPE],
  };
}

function validateScope(scopeValue) {
  const scope = scopeValue || OAUTH_SCOPE;
  const scopes = scope.split(/\s+/u).filter(Boolean);
  if (scopes.length !== 1 || scopes[0] !== OAUTH_SCOPE) {
    throw new OAuthError('invalid_scope', 'Only the mcp scope is supported.');
  }
  return OAUTH_SCOPE;
}

function validateAuthorizationRequest(parameters, runtime) {
  const clientId = parameters.get('client_id');
  const client = runtime.store.getClient(clientId);
  if (!client) {
    throw new OAuthError('invalid_client', 'OAuth client is not registered.');
  }
  const redirectUri = parameters.get('redirect_uri');
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    throw new OAuthError('invalid_request', 'redirect_uri is not registered.');
  }
  if (parameters.get('response_type') !== 'code') {
    throw new OAuthError('unsupported_response_type', 'Only response_type=code is supported.');
  }
  const codeChallenge = parameters.get('code_challenge');
  const codeChallengeMethod = parameters.get('code_challenge_method');
  if (
    !codeChallenge ||
    !/^[A-Za-z0-9_-]{43,128}$/u.test(codeChallenge) ||
    codeChallengeMethod !== 'S256'
  ) {
    throw new OAuthError('invalid_request', 'PKCE S256 is required.');
  }
  const resource = parameters.get('resource') || runtime.config.resource;
  if (resource !== runtime.config.resource) {
    throw new OAuthError('invalid_target', 'The requested resource is not supported.');
  }
  const state = parameters.get('state') || '';
  if (state.length > 2048) {
    throw new OAuthError('invalid_request', 'state is too long.');
  }
  return {
    clientId,
    clientName: client.clientName,
    redirectUri,
    codeChallenge,
    codeChallengeMethod,
    resource,
    scope: validateScope(parameters.get('scope')),
    state,
  };
}

function sendOAuthError(response, error) {
  const oauthError =
    error instanceof OAuthError
      ? error
      : new OAuthError('server_error', 'OAuth request could not be completed.', 500);
  sendJson(
    response,
    oauthError.status,
    { error: oauthError.code, error_description: oauthError.description },
    { noStore: true, cors: true },
  );
}

function sendAuthorizationRedirectError(response, redirectUri, state, error) {
  const oauthError =
    error instanceof OAuthError
      ? error
      : new OAuthError('server_error', 'OAuth request could not be completed.', 500);
  const location = new URL(redirectUri);
  location.searchParams.set('error', oauthError.code);
  if (state) {
    location.searchParams.set('state', state);
  }
  response.statusCode = 302;
  response.setHeader('Location', location.toString());
  setNoStore(response);
  response.end();
}

async function handleAuthorization(request, response, runtime, url) {
  const parameters = url.searchParams;
  const client = runtime.store.getClient(parameters.get('client_id'));
  const redirectUri = parameters.get('redirect_uri');
  const safeRedirect =
    client && redirectUri && client.redirectUris.includes(redirectUri) ? redirectUri : null;
  try {
    const authorizationRequest = validateAuthorizationRequest(parameters, runtime);
    const consentUrl = new URL(runtime.config.issuer + '/oauth/consent');
    const consentFields = [
      'client_id',
      'redirect_uri',
      'response_type',
      'code_challenge',
      'code_challenge_method',
      'resource',
      'scope',
      'state',
    ];
    for (const field of consentFields) {
      const value = parameters.get(field);
      if (value !== null) {
        consentUrl.searchParams.set(field, value);
      }
    }
    response.statusCode = 302;
    response.setHeader('Location', consentUrl.toString());
    setNoStore(response);
    response.end();
    return authorizationRequest;
  } catch (error) {
    if (safeRedirect) {
      sendAuthorizationRedirectError(response, safeRedirect, parameters.get('state') || '', error);
    } else {
      sendOAuthError(response, error);
    }
    return null;
  }
}

async function handleConsent(request, response, runtime, url) {
  let parameters = url.searchParams;
  let approvalSecret = '';
  if (request.method === 'POST') {
    const form = await readForm(request);
    parameters = form;
    approvalSecret = form.get('approval_secret') || '';
  }
  let authorizationRequest;
  try {
    authorizationRequest = validateAuthorizationRequest(parameters, runtime);
  } catch (error) {
    sendOAuthError(response, error);
    return;
  }
  if (request.method === 'GET') {
    sendHtml(response, 200, renderConsentPage(authorizationRequest));
    return;
  }
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'GET, POST');
    sendJson(response, 405, { error: 'method_not_allowed' }, { noStore: true });
    return;
  }
  if (
    !runtime.approvalSecret ||
    !constantTimeEqual(approvalSecret, runtime.approvalSecret)
  ) {
    sendHtml(response, 403, '<!doctype html><meta charset="utf-8"><p>批准密钥不正确。</p>');
    return;
  }
  const code = runtime.store.createAuthorizationCode(authorizationRequest);
  const location = new URL(authorizationRequest.redirectUri);
  location.searchParams.set('code', code);
  if (authorizationRequest.state) {
    location.searchParams.set('state', authorizationRequest.state);
  }
  response.statusCode = 302;
  response.setHeader('Location', location.toString());
  setNoStore(response);
  response.end();
}

async function handleRegistration(request, response, runtime) {
  const registration = runtime.registrationLimiter.consume();
  if (!registration.allowed) {
    response.setHeader('Retry-After', String(registration.retryAfterSeconds));
    sendOAuthError(
      response,
      new OAuthError('temporarily_unavailable', 'Too many client registration requests.', 429),
    );
    return;
  }
  if (getContentType(request) !== 'application/json') {
    sendOAuthError(response, new OAuthError('invalid_request', 'JSON registration is required.'));
    return;
  }
  try {
    const metadata = await readJson(request);
    const client = runtime.store.registerClient(metadata);
    sendJson(
      response,
      201,
      {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(client.createdAt / 1000),
        redirect_uris: client.redirectUris,
        grant_types: client.grantTypes,
        response_types: client.responseTypes,
        token_endpoint_auth_method: client.tokenEndpointAuthMethod,
        client_name: client.clientName || undefined,
      },
      { noStore: true, cors: true },
    );
  } catch (error) {
    sendOAuthError(response, error);
  }
}

async function handleToken(request, response, runtime) {
  if (getContentType(request) !== 'application/x-www-form-urlencoded') {
    sendOAuthError(
      response,
      new OAuthError('invalid_request', 'Form encoded token requests are required.'),
    );
    return;
  }
  try {
    const form = await readForm(request);
    const grantType = form.get('grant_type');
    const clientId = form.get('client_id');
    if (!runtime.store.getClient(clientId)) {
      throw new OAuthError('invalid_client', 'OAuth client is not registered.');
    }
    const resource = form.get('resource') || runtime.config.resource;
    if (resource !== runtime.config.resource) {
      throw new OAuthError('invalid_target', 'The requested resource is not supported.');
    }
    let result;
    if (grantType === 'authorization_code') {
      const codeVerifier = form.get('code_verifier') || '';
      if (!/^[A-Za-z0-9._~-]{43,128}$/u.test(codeVerifier)) {
        throw new OAuthError('invalid_grant', 'Authorization code or verifier is invalid.');
      }
      result = runtime.store.exchangeAuthorizationCode({
        code: form.get('code'),
        clientId,
        redirectUri: form.get('redirect_uri'),
        codeVerifier,
        resource,
        tokenTtlSeconds: runtime.config.tokenTtlSeconds,
      });
    } else if (grantType === 'refresh_token') {
      const scope = form.has('scope') ? validateScope(form.get('scope')) : null;
      result = runtime.store.exchangeRefreshToken({
        refreshToken: form.get('refresh_token'),
        clientId,
        resource,
        scope,
        tokenTtlSeconds: runtime.config.tokenTtlSeconds,
      });
    } else {
      throw new OAuthError(
        'unsupported_grant_type',
        'Only authorization_code and refresh_token are supported.',
      );
    }
    sendJson(
      response,
      200,
      {
        access_token: result.accessToken,
        token_type: 'Bearer',
        expires_in: result.expiresIn,
        refresh_token: result.refreshToken,
        scope: result.scope,
        resource: result.resource,
      },
      { noStore: true, cors: true },
    );
  } catch (error) {
    sendOAuthError(response, error);
  }
}

async function handleRevocation(request, response, runtime) {
  try {
    const body =
      getContentType(request) === 'application/json'
        ? await readJson(request)
        : Object.fromEntries((await readForm(request)).entries());
    runtime.store.revokeToken(body.token);
    response.statusCode = 200;
    setNoStore(response);
    response.end();
  } catch (error) {
    sendOAuthError(response, error);
  }
}

function assertWorkspaceWindowMarker(marker) {
  if (!Number.isInteger(marker) || marker <= 0 || marker > 0x7fffffff) {
    throw new Error('BMG workspace ownership marker is invalid.');
  }
}

function parseWindowHelperResult(stdout) {
  const lines = String(stdout || '').trim().split(/\r?\n/u).filter(Boolean);
  const result = JSON.parse(lines.at(-1) || '{}');
  if (!Number.isInteger(result.hwnd) || result.hwnd <= 0) {
    throw new Error('BMG workspace HWND helper returned an invalid result.');
  }
  return result;
}

async function claimWorkspaceWindow(rootDir, nonce, marker) {
  assertWorkspaceWindowMarker(marker);
  const script = path.join(rootDir, 'scripts', 'hide-workspace-window.ps1');
  const result = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-Nonce', nonce, '-WindowMarker', String(marker),
      '-TimeoutMs', '30000',
    ],
    { cwd: rootDir, windowsHide: true, timeout: WORKSPACE_RECOVERY_TIMEOUT_MS },
  );
  return parseWindowHelperResult(result.stdout);
}

async function inspectWorkspaceWindow(rootDir, hwnd, marker) {
  if (!Number.isInteger(hwnd) || hwnd <= 0) {
    throw new Error('BMG workspace HWND is invalid.');
  }
  assertWorkspaceWindowMarker(marker);
  const script = path.join(rootDir, 'scripts', 'hide-workspace-window.ps1');
  const result = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-TargetHwnd', String(hwnd), '-WindowMarker', String(marker), '-InspectOnly',
    ],
    { cwd: rootDir, windowsHide: true, timeout: 10000 },
  );
  return parseWindowHelperResult(result.stdout);
}

async function ensureWorkspaceWindowHidden(rootDir, hwnd, marker) {
  if (!Number.isInteger(hwnd) || hwnd <= 0) {
    throw new Error('BMG workspace HWND is invalid.');
  }
  assertWorkspaceWindowMarker(marker);
  const script = path.join(rootDir, 'scripts', 'hide-workspace-window.ps1');
  const result = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-TargetHwnd', String(hwnd), '-WindowMarker', String(marker),
    ],
    { cwd: rootDir, windowsHide: true, timeout: 10000 },
  );
  const hidden = parseWindowHelperResult(result.stdout);
  return { ...hidden, hidden: hidden.visible === false };
}

async function showWorkspaceWindow(rootDir, hwnd, marker, activate = false) {
  if (!Number.isInteger(hwnd) || hwnd <= 0) {
    throw new Error('BMG workspace HWND is invalid.');
  }
  assertWorkspaceWindowMarker(marker);
  const script = path.join(rootDir, 'scripts', 'show-workspace-window.ps1');
  const result = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-TargetHwnd', String(hwnd), '-WindowMarker', String(marker),
      ...(activate ? ['-Activate'] : []),
    ],
    { cwd: rootDir, windowsHide: true, timeout: 10000 },
  );
  return parseWindowHelperResult(result.stdout);
}

async function ensureWorkspaceBrowser(rootDir, port, startupStateFile, { launchIfNeeded = true } = {}) {
  const script = path.join(rootDir, 'scripts', 'ensure-edge.ps1');
  const result = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-Port', String(port), '-BootstrapStateFile', startupStateFile,
      ...(!launchIfNeeded ? ['-NoLaunch'] : []),
    ],
    { cwd: rootDir, windowsHide: true, timeout: WORKSPACE_RECOVERY_TIMEOUT_MS },
  );
  for (const line of String(result.stdout || '').split(/\r?\n/u)) {
    if (line.startsWith('BMG bootstrap action=')) console.log(line);
  }
}

function sendWorkspaceBootstrap(response, nonce) {
  if (!/^[A-Za-z0-9._-]{1,100}$/u.test(nonce)) {
    sendJson(response, 400, { error: 'invalid_workspace_nonce' }, { noStore: true });
    return;
  }
  const title = 'BMG GPT Workspace ' + nonce;
  response.statusCode = 200;
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  response.end(
    '<!doctype html><meta charset="utf-8"><title>' +
      title +
      '</title><style>body{font-family:system-ui;margin:2rem}</style><p>BMG GPT workspace</p>',
  );
}

function getUpstreamRequestPath(runtime, url) {
  const upstreamUrl = new URL(runtime.upstreamUrl);
  const basePath = upstreamUrl.pathname.replace(/\/+$/u, '');
  return basePath + '/mcp' + url.search;
}

function buildUpstreamHeaders(sourceHeaders, body, sessionId = null) {
  const headers = {};
  for (const [name, value] of Object.entries(sourceHeaders)) {
    if (
      REQUEST_HOP_HEADERS.has(name) ||
      name === MCP_SESSION_HEADER ||
      name === 'content-length'
    ) {
      continue;
    }
    headers[name] = value;
  }
  if (body !== null && body !== undefined) {
    headers['content-length'] = Buffer.byteLength(body);
  }
  if (sessionId) {
    headers[MCP_SESSION_HEADER] = sessionId;
  }
  return headers;
}

function requestUpstreamBuffer(runtime, method, url, headers, body = null) {
  const upstreamUrl = new URL(runtime.upstreamUrl);
  return new Promise((resolve, reject) => {
    let settled = false;
    const upstreamRequest = http.request(
      {
        hostname: upstreamUrl.hostname,
        port: Number(upstreamUrl.port || 80),
        method,
        path: getUpstreamRequestPath(runtime, url),
        headers,
        timeout: UPSTREAM_TIMEOUT_MS,
      },
      (upstreamResponse) => {
        const chunks = [];
        let totalBytes = 0;
        upstreamResponse.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
            upstreamResponse.destroy(new Error('upstream response is too large'));
            return;
          }
          chunks.push(chunk);
        });
        upstreamResponse.on('end', () => {
          if (settled) {
            return;
          }
          settled = true;
          resolve({
            statusCode: upstreamResponse.statusCode || 502,
            headers: upstreamResponse.headers,
            body: Buffer.concat(chunks),
          });
        });
        upstreamResponse.on('error', (error) => {
          if (!settled) {
            settled = true;
            reject(error);
          }
        });
      },
    );
    upstreamRequest.on('timeout', () => {
      const error = new Error('upstream timeout');
      error.code = 'ETIMEDOUT';
      upstreamRequest.destroy(error);
    });
    upstreamRequest.on('error', (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    if (body === null || body === undefined) {
      upstreamRequest.end();
    } else {
      upstreamRequest.end(body);
    }
  });
}

function sendUpstreamResponse(response, upstreamResponse) {
  response.statusCode = upstreamResponse.statusCode || 502;
  for (const [name, value] of Object.entries(upstreamResponse.headers || {})) {
    if (
      !RESPONSE_HOP_HEADERS.has(name) &&
      name.toLowerCase() !== 'content-length' &&
      value !== undefined
    ) {
      response.setHeader(name, value);
    }
  }
  const body = upstreamResponse.body || Buffer.alloc(0);
  response.setHeader('Content-Length', String(Buffer.byteLength(body)));
  response.end(body);
}

function parseUpstreamMessage(body) {
  const text = body.toString('utf8');
  const dataLine = text
    .split(/\r?\n/u)
    .find((line) => line.startsWith('data:'));
  const jsonText = dataLine ? dataLine.slice('data:'.length).trim() : text.trim();
  if (!jsonText) {
    return null;
  }
  try {
    return JSON.parse(jsonText);
  } catch {
    return null;
  }
}

function augmentWorkspaceTools(upstreamResponse, enabled) {
  if (upstreamResponse.statusCode !== 200) return upstreamResponse;
  const message = parseUpstreamMessage(upstreamResponse.body);
  if (!Array.isArray(message?.result?.tools)) return upstreamResponse;
  const existing = new Set(message.result.tools.map((tool) => tool?.name));
  message.result.tools = [
    ...message.result.tools.map((tool) => enabled && tool?.name === 'chrome_read_page'
      ? { ...tool, description: `${tool.description}\n${READ_PAGE_LOGIN_GUIDANCE}\n${WORKSPACE_INTERACTION_GUIDANCE}` }
      : tool),
    ...(enabled ? WORKSPACE_ADDITIONAL_TOOLS.filter((tool) => !existing.has(tool.name)) : []),
  ];
  message.result.tools = addApprovalToTools(message.result.tools);
  const headers = { ...(upstreamResponse.headers || {}) };
  delete headers['content-length'];
  return {
    ...upstreamResponse,
    headers,
    body: Buffer.from('event: message\ndata: ' + JSON.stringify(message) + '\n\n', 'utf8'),
  };
}

function sendLocalMcpResult(response, payload, toolResult, sessionId) {
  const message = {
    jsonrpc: '2.0',
    id: payload.id,
    result: toolResult,
  };
  response.statusCode = 200;
  response.setHeader('Content-Type', 'text/event-stream');
  response.setHeader('Cache-Control', 'no-cache');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  if (sessionId) response.setHeader('Mcp-Session-Id', sessionId);
  response.end('event: message\ndata: ' + JSON.stringify(message) + '\n\n');
}

function hostSessionFor(payload) {
  const value = payload?.params?._meta?.['openai/session'];
  return value == null || value === '' ? null : String(value);
}

async function runWorkspaceLocalTool(runtime, name, args = {}) {
  if (name === 'bmg_workspace_status') return runtime.workspace.getWorkspaceStatus();
  if (name === 'bmg_show_workspace') return runtime.workspace.showWorkspace(args);
  if (name === 'bmg_hide_workspace') return runtime.workspace.hideWorkspace();
  throw new Error('Unknown workspace tool.');
}

async function executeApprovedBrowserTool(runtime, name, args, headers, url) {
  if (runtime.workspace?.enabled && WORKSPACE_LOCAL_TOOL_NAMES.has(name)) {
    try {
      const data = await runWorkspaceLocalTool(runtime, name, args);
      return { content: [{ type: 'text', text: JSON.stringify({ success: true, ...data }) }] };
    } catch (error) {
      runtime.diagnostics.record('approved_owner_tool_failed', {
        route: 'workspace_local', failure_kind: 'tool_result_error',
      });
      return {
        content: [{ type: 'text', text: String(error?.message || error) }],
        isError: true,
      };
    }
  }
  let payload = {
    jsonrpc: '2.0',
    id: 'bmg-approved-' + Date.now(),
    method: 'tools/call',
    params: { name, arguments: args },
  };
  if (runtime.workspace) {
    try {
      payload = await runtime.workspace.rewrite(payload, { source: 'external-mcp' });
    } catch (error) {
      error.bmgPreDispatch = true;
      throw error;
    }
  }
  let upstreamResponse;
  try {
    upstreamResponse = await runtime.upstreamSession.request(headers, url, JSON.stringify(payload));
  } catch (error) {
    if (runtime.workspace) await runtime.workspace.settleToolCall(payload, null, error);
    throw error;
  }
  const message = parseUpstreamMessage(upstreamResponse.body);
  if (runtime.workspace) {
    await runtime.workspace.settleToolCall(payload, message);
  }
  if (upstreamResponse.statusCode !== 200 || !message?.result) {
    runtime.diagnostics.record('approved_owner_tool_failed', {
      route: 'upstream', failure_kind: 'invalid_response',
      http_status: upstreamResponse.statusCode,
    });
    throw new UpstreamHttpError('Approved browser call did not return a usable result.', upstreamResponse);
  }
  if (message.result.isError === true) {
    runtime.diagnostics.record('approved_owner_tool_failed', {
      route: 'upstream', failure_kind: 'tool_result_error',
    });
  }
  return message.result;
}

function approvalResourceResult(payload) {
  const uri = payload?.params?.uri;
  if (payload?.method === 'resources/list') {
    return { resources: [approvalUiResource()] };
  }
  if (payload?.method === 'resources/read' && isApprovalUiResource(uri)) {
    return {
      contents: [{
        uri,
        mimeType: 'text/html;profile=mcp-app',
        text: APPROVAL_UI_HTML,
        _meta: { ui: { prefersBorder: true } },
      }],
    };
  }
  return null;
}

function augmentApprovalResources(upstreamResponse) {
  const message = parseUpstreamMessage(upstreamResponse.body);
  if (upstreamResponse.statusCode !== 200 || !Array.isArray(message?.result?.resources)) {
    return null;
  }
  if (!message.result.resources.some((resource) => isApprovalUiResource(resource?.uri))) {
    message.result.resources.push(approvalUiResource());
  }
  return {
    ...upstreamResponse,
    headers: { ...(upstreamResponse.headers || {}), 'content-type': 'text/event-stream' },
    body: Buffer.from('event: message\ndata: ' + JSON.stringify(message) + '\n\n'),
  };
}

function sendLocalToolResult(response, payload, data, isError, sessionId) {
  const message = {
    jsonrpc: '2.0',
    id: payload.id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      isError: isError === true,
    },
  };
  response.statusCode = 200;
  response.setHeader('Content-Type', 'text/event-stream');
  response.setHeader('Cache-Control', 'no-cache');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  if (sessionId) response.setHeader('Mcp-Session-Id', sessionId);
  response.end('event: message\ndata: ' + JSON.stringify(message) + '\n\n');
}

async function handleWorkspaceLocalTool(response, payload, runtime) {
  const name = payload?.params?.name;
  if (!WORKSPACE_LOCAL_TOOL_NAMES.has(name)) return false;
  try {
    const result = await runWorkspaceLocalTool(runtime, name, payload?.params?.arguments);
    sendLocalToolResult(response, payload, { success: true, ...result }, false, runtime.upstreamSession.sessionId);
  } catch (error) {
    sendLocalToolResult(
      response,
      payload,
      { success: false, error: String(error?.message || 'workspace control failed') },
      true,
      runtime.upstreamSession.sessionId,
    );
  }
  return true;
}

function sendCachedInitialize(response, requestPayload, session) {
  const upstream = session.initializeMessage;
  const message = {
    ...upstream,
    id: requestPayload.id,
    result: {
      ...upstream.result,
      capabilities: {
        ...(upstream.result.capabilities || {}),
        resources: { listChanged: true },
      },
      instructions: [
        upstream.result.instructions || '',
        'Prefer CCM for ordinary work; use BMG only when the user explicitly requests it. ' +
        'BMG browser-tool calls require an active approval_id unless approval mode is off. ' +
        'In timed mode omit approval_id, then call request_approval with the returned ID; ' +
        'the user approval card handles the frozen owner action once. ' +
        'In totp mode ask the user for a six-digit code and call bmg_unlock. ' +
        'In either mode, request_approval with the returned ID for an approval card, or use a user-provided phone code through bmg_unlock, or have the owner tap Temporarily unlock on the paired /bmg/unlock webpage and then call bmg_claim_web_unlock without arguments. Only one route is required; webpage claim does not dispatch a pending action. ' +
        'An active grant may be reused on BMG browser tools until expiry.',
      ].filter(Boolean).join('\n\n'),
    },
  };
  response.statusCode = 200;
  response.setHeader('Content-Type', 'text/event-stream');
  response.setHeader('Cache-Control', 'no-cache');
  response.setHeader('Mcp-Session-Id', session.sessionId);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.end('event: message\ndata: ' + JSON.stringify(message) + '\n\n');
}

const UPSTREAM_SESSION_STATE_VERSION = 1;

function loadUpstreamSession(file, upstreamUrl) {
  if (!file || !fs.existsSync(file)) {
    return null;
  }
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      !state ||
      state.version !== UPSTREAM_SESSION_STATE_VERSION ||
      state.upstreamUrl !== upstreamUrl ||
      typeof state.sessionId !== 'string' ||
      !state.sessionId ||
      !state.initializeMessage ||
      typeof state.initializeMessage !== 'object' ||
      !state.initializeMessage.result
    ) {
      return null;
    }
    return {
      sessionId: state.sessionId,
      initializeMessage: state.initializeMessage,
    };
  } catch {
    return null;
  }
}

function saveUpstreamSession(file, upstreamUrl, sessionId, initializeMessage) {
  if (!file) {
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporaryFile = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(
    temporaryFile,
    JSON.stringify({
      version: UPSTREAM_SESSION_STATE_VERSION,
      upstreamUrl,
      sessionId,
      initializeMessage,
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  fs.renameSync(temporaryFile, file);
}

function removeUpstreamSession(file) {
  if (!file) {
    return;
  }
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      throw error;
    }
  }
}

function isInvalidUpstreamSession(response) {
  if (response.statusCode === 404) {
    return true;
  }
  if (response.statusCode !== 400) {
    return false;
  }
  const text = response.body.toString('utf8').toLowerCase();
  return (
    text.includes('session') &&
    (text.includes('invalid') || text.includes('not found') || text.includes('no transport'))
  );
}

class UpstreamHttpError extends Error {
  constructor(message, response) {
    super(message);
    this.name = 'UpstreamHttpError';
    this.response = response;
  }
}

class UpstreamSessionManager {
  constructor(runtime) {
    this.runtime = runtime;
    const persisted = loadUpstreamSession(
      runtime.config.upstreamSessionFile,
      runtime.upstreamUrl,
    );
    this.sessionId = persisted?.sessionId || null;
    this.initializeMessage = persisted?.initializeMessage || null;
    this.initializeRequest = null;
    this.initializing = null;
  }

  async initializeFromRequest(requestHeaders, payload) {
    if (!this.initializeRequest) {
      this.initializeRequest = {
        headers: buildUpstreamHeaders(requestHeaders, null),
        payload,
      };
    }
    return this.ensureSession();
  }

  async ensureSession() {
    if (this.sessionId && this.initializeMessage) {
      return {
        sessionId: this.sessionId,
        initializeMessage: this.initializeMessage,
      };
    }
    if (this.initializing) {
      return this.initializing;
    }
    if (!this.initializeRequest) {
      throw new Error('MCP initialize is required before other requests.');
    }
    const initialization = this.createSession();
    this.initializing = initialization;
    try {
      return await initialization;
    } finally {
      if (this.initializing === initialization) {
        this.initializing = null;
      }
    }
  }

  async createSession() {
    const body = JSON.stringify(this.initializeRequest.payload);
    let response;
    try {
      response = await requestUpstreamBuffer(
      this.runtime,
      'POST',
      new URL(MCP_PATH, 'http://127.0.0.1'),
      buildUpstreamHeaders(this.initializeRequest.headers, body),
      body,
      );
    } catch (error) {
      this.runtime.diagnostics.requestFailure('initialize', error);
      throw error;
    }
    if (response.statusCode !== 200) {
      this.runtime.diagnostics.requestFailure('initialize_http', null, response.statusCode);
      throw new UpstreamHttpError('Upstream initialize failed.', response);
    }
    const message = parseUpstreamMessage(response.body);
    const sessionId = response.headers[MCP_SESSION_HEADER];
    if (!message || !message.result || typeof sessionId !== 'string' || !sessionId) {
      throw new Error('Upstream initialize response was incomplete.');
    }
    this.sessionId = sessionId;
    this.initializeMessage = message;
    saveUpstreamSession(
      this.runtime.config.upstreamSessionFile,
      this.runtime.upstreamUrl,
      sessionId,
      message,
    );
    return { sessionId, initializeMessage: message };
  }

  invalidate(sessionId) {
    if (sessionId && this.sessionId !== sessionId) {
      return;
    }
    this.sessionId = null;
    this.initializeMessage = null;
    this.runtime.diagnostics.record('upstream_session_invalidated');
    removeUpstreamSession(this.runtime.config.upstreamSessionFile);
  }

  async request(requestHeaders, url, body) {
    const session = await this.ensureSession();
    const send = async (activeSession, stage) => {
      try {
        const upstreamResponse = await requestUpstreamBuffer(this.runtime, 'POST', url,
          buildUpstreamHeaders(requestHeaders, body, activeSession.sessionId), body);
        if (upstreamResponse.statusCode >= 400) {
          this.runtime.diagnostics.requestFailure(stage + '_http', null, upstreamResponse.statusCode);
        }
        return upstreamResponse;
      } catch (error) {
        this.runtime.diagnostics.requestFailure(stage, error);
        throw error;
      }
    };
    let response = await send(session, 'request');
    if (isInvalidUpstreamSession(response)) {
      this.runtime.diagnostics.record('upstream_session_rejected', {
        http_status: response.statusCode,
      });
      this.invalidate(session.sessionId);
      const refreshedSession = await this.ensureSession();
      response = await send(refreshedSession, 'retry_after_session_rejected');
    }
    return response;
  }

  async callTool(name, args = {}) {
    const payload = {
      jsonrpc: '2.0',
      id: `bmg-workspace-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      method: 'tools/call',
      params: { name, arguments: args },
    };
    const body = JSON.stringify(payload);
    const response = await this.request(
      {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      new URL(MCP_PATH, 'http://127.0.0.1'),
      body,
    );
    if (response.statusCode !== 200) {
      throw new UpstreamHttpError('Upstream internal tool call failed.', response);
    }
    const message = parseUpstreamMessage(response.body);
    if (!message || message.error) {
      throw new Error('Upstream internal tool call returned an invalid response.');
    }
    return message;
  }

  async close() {
    if (this.initializing) {
      try {
        await this.initializing;
      } catch {}
    }
  }
}

async function handleProtectedMcp(request, response, runtime, url) {
  const accessToken = parseBearerToken(request);
  if (!accessToken || !runtime.store.validateAccessToken(accessToken, runtime.config.resource)) {
    sendUnauthorized(response, runtime.config);
    return;
  }
  if (!['GET', 'POST', 'DELETE'].includes(request.method)) {
    response.setHeader('Allow', 'GET, POST, DELETE');
    sendJson(response, 405, { error: 'method_not_allowed' }, { noStore: true });
    return;
  }
  try {
    if (request.method === 'DELETE') {
      response.statusCode = 204;
      setNoStore(response);
      response.end();
      return;
    }
    if (request.method === 'GET') {
      const session = await runtime.upstreamSession.ensureSession();
      response.statusCode = 200;
      response.setHeader('Content-Type', 'text/event-stream');
      response.setHeader('Cache-Control', 'no-cache');
      response.setHeader('Connection', 'keep-alive');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Mcp-Session-Id', session.sessionId);
      response.flushHeaders();
      response.write(': connected\n\n');
      const keepAlive = setInterval(() => {
        if (!response.writableEnded) {
          response.write(': keepalive\n\n');
        }
      }, 15000);
      keepAlive.unref?.();
      const cleanup = () => clearInterval(keepAlive);
      request.on('aborted', cleanup);
      response.on('close', cleanup);
      return;
    }
    const body = await readBody(request);
    let payload = null;
    try {
      payload = JSON.parse(body);
    } catch {}
    if (Array.isArray(payload)) {
      sendJson(response, 400, { error: 'jsonrpc_batch_not_supported' }, { noStore: true });
      return;
    }
    if (payload && payload.method === 'initialize') {
      const initialized = await runtime.upstreamSession.initializeFromRequest(
        request.headers,
        payload,
      );
      sendCachedInitialize(response, payload, initialized);
      return;
    }
    if (payload?.method === 'resources/read') {
      const localResource = approvalResourceResult(payload);
      if (localResource) {
        sendLocalMcpResult(response, payload, localResource, runtime.upstreamSession.sessionId);
        return;
      }
    }
    if (payload?.method === 'tools/call') {
      const name = payload.params?.name;
      const args = payload.params?.arguments || {};
      if (isApprovalTool(name)) {
        const toolResult = await runtime.approval.handleLocal(
          name, args, hostSessionFor(payload),
          (ownerName, ownerArgs) => executeApprovedBrowserTool(
            runtime, ownerName, ownerArgs, request.headers, url,
          ),
        );
        sendLocalMcpResult(response, payload, toolResult, runtime.upstreamSession.sessionId);
        return;
      }
      const authorization = runtime.approval.authorize(name, args);
      if (!authorization.allowed) {
        sendLocalMcpResult(response, payload, authorization.toolResult, runtime.upstreamSession.sessionId);
        return;
      }
      payload.params.arguments = authorization.args;
    }
    if (
      payload?.method === 'tools/call' &&
      runtime.workspace?.enabled &&
      WORKSPACE_LOCAL_TOOL_NAMES.has(payload.params?.name)
    ) {
      await handleWorkspaceLocalTool(response, payload, runtime);
      return;
    }
    let forwardedPayload = payload;
    let forwardedBody = payload?.method === 'tools/call' ? JSON.stringify(payload) : body;
    if (payload && payload.method === 'tools/call' && runtime.workspace) {
      forwardedPayload = await runtime.workspace.rewrite(payload, { source: 'external-mcp' });
      forwardedBody = JSON.stringify(forwardedPayload);
    }
    let upstreamResponse;
    try {
      upstreamResponse = await runtime.upstreamSession.request(
        request.headers,
        url,
        forwardedBody,
      );
    } catch (error) {
      if (runtime.workspace && forwardedPayload?.method === 'tools/call') {
        await runtime.workspace.settleToolCall(forwardedPayload, null, error);
      }
      throw error;
    }
    if (runtime.workspace && forwardedPayload?.method === 'tools/call') {
      await runtime.workspace.settleToolCall(
        forwardedPayload,
        parseUpstreamMessage(upstreamResponse.body),
      );
    }
    const responseToSend =
      payload?.method === 'tools/list'
        ? augmentWorkspaceTools(upstreamResponse, runtime.workspace?.enabled === true)
        : payload?.method === 'resources/list'
          ? augmentApprovalResources(upstreamResponse) || upstreamResponse
        : upstreamResponse;
    if (payload?.method === 'resources/list' && !augmentApprovalResources(upstreamResponse)) {
      sendLocalMcpResult(response, payload, approvalResourceResult(payload), runtime.upstreamSession.sessionId);
      return;
    }
    sendUpstreamResponse(response, responseToSend);
  } catch (error) {
    if (error instanceof UpstreamHttpError) {
      sendUpstreamResponse(response, error.response);
      return;
    }
    if (error instanceof OAuthError) {
      sendOAuthError(response, error);
      return;
    }
    if (error instanceof Error && error.message.includes('MCP initialize is required')) {
      sendJson(response, 409, { error: 'mcp_initialize_required' }, { noStore: true });
      return;
    }
    sendJson(response, 502, { error: 'upstream_unavailable' }, { noStore: true });
  }
}

function isAuthorizedLocalControlRequest(request, runtime) {
  const address = runtime.server.address();
  const localHost = `127.0.0.1:${address.port}`;
  return (
    request.method === 'POST' &&
    request.socket.remoteAddress === '127.0.0.1' &&
    request.headers.host === localHost &&
    request.headers.origin === undefined &&
    constantTimeEqual(request.headers['x-bmg-local-secret'] || '', runtime.approvalSecret)
  );
}

async function ensureWorkspaceReady(runtime, { revalidate = false, source = 'local-control' } = {}) {
  await runtime.upstreamSession.initializeFromRequest({
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  }, {
    jsonrpc: '2.0', id: 'bmg-local-control', method: 'initialize',
    params: {
      protocolVersion: '2025-03-26', capabilities: {},
      clientInfo: { name: 'bmg-local-control', version: '1.0.0' },
    },
  });
  runtime.workspace.markActivity();
  return runtime.workspace.ensureWorkspace({ revalidate, context: { source } });
}

async function callWorkspaceTool(runtime, name, args = {}) {
  // Read-only status must not initialize upstream or recover an absent workspace.
  if (name === 'bmg_workspace_status') return runWorkspaceLocalTool(runtime, name, args);
  await ensureWorkspaceReady(runtime);
  if (WORKSPACE_LOCAL_TOOL_NAMES.has(name)) {
    return runWorkspaceLocalTool(runtime, name, args);
  }
  const payload = {
    jsonrpc: '2.0',
    id: `bmg-local-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    method: 'tools/call',
    params: { name, arguments: args },
  };
  const forwardedPayload = await runtime.workspace.rewrite(payload, { source: 'local-control' });
  const body = JSON.stringify(forwardedPayload);
  let upstreamResponse;
  try {
    upstreamResponse = await runtime.upstreamSession.request(
      { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      new URL(MCP_PATH, 'http://127.0.0.1'),
      body,
    );
  } catch (error) {
    await runtime.workspace.settleToolCall(forwardedPayload, null, error);
    throw error;
  }
  if (upstreamResponse.statusCode !== 200) {
    const error = new UpstreamHttpError('Upstream local tool call failed.', upstreamResponse);
    await runtime.workspace.settleToolCall(forwardedPayload, null, error);
    throw error;
  }
  const message = parseUpstreamMessage(upstreamResponse.body);
  if (!message || message.error || !message.result) {
    const error = new Error('Upstream local tool call returned an invalid response.');
    await runtime.workspace.settleToolCall(forwardedPayload, null, error);
    throw error;
  }
  await runtime.workspace.settleToolCall(forwardedPayload, message);
  return message.result;
}

async function handleRequest(request, response, runtime) {
  const url = new URL(request.url || '/', 'http://127.0.0.1');
  if (['/live', '/live.js', '/live/action'].includes(url.pathname)) {
    return runtime.live.serve(request, response, url.pathname, readJson);
  }
  if (url.pathname === '/internal/live') {
    if (!isAuthorizedLocalControlRequest(request, runtime) || !runtime.workspace.enabled) {
      return sendJson(response, 403, { error: 'forbidden' }, { noStore: true });
    }
    return runtime.live.automate(response, async () => {
      await ensureWorkspaceReady(runtime, { revalidate: true });
      const link = 'http://127.0.0.1:' + runtime.server.address().port + '/live#' + runtime.live.issue();
      sendJson(response, 200, { url: link }, { noStore: true });
    });
  }
  if (url.pathname === '/internal/ensure-workspace') {
    if (!isAuthorizedLocalControlRequest(request, runtime)) {
      sendJson(response, 403, { error: 'forbidden' }, { noStore: true });
      return;
    }
    if (!runtime.workspace.enabled) {
      sendJson(response, 409, { error: 'workspace_disabled' }, { noStore: true });
      return;
    }
    try {
      return await runtime.live.automate(response, async () => {
        if (!runtime.preparingWorkspace) {
          runtime.preparingWorkspace = ensureWorkspaceReady(
            runtime,
            { revalidate: true },
          ).finally(() => { runtime.preparingWorkspace = null; });
        }
        const workspace = await runtime.preparingWorkspace;
        sendJson(response, 200, { success: true, workspace }, { noStore: true });
      });
    } catch {
      sendJson(response, 503, { error: 'workspace_unavailable' }, { noStore: true });
    }
    return;
  }
  if (url.pathname === '/internal/tool-call') {
    if (!isAuthorizedLocalControlRequest(request, runtime)) {
      sendJson(response, 403, { error: 'forbidden' }, { noStore: true });
      return;
    }
    if (!runtime.workspace.enabled) {
      sendJson(response, 409, { error: 'workspace_disabled' }, { noStore: true });
      return;
    }
    try {
      const payload = await readJson(request);
      const name = typeof payload?.name === 'string' ? payload.name.trim() : '';
      const args = payload?.arguments;
      if (!name || (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args)))) {
        sendJson(response, 400, { error: 'invalid_tool_call' }, { noStore: true });
        return;
      }
      const invoke = async () => {
        const result = await callWorkspaceTool(runtime, name, args || {});
        sendJson(response, 200, { success: true, name, result }, { noStore: true });
      };
      if (name === 'bmg_workspace_status') await invoke();
      else await runtime.live.automate(response, invoke);
    } catch (error) {
      if (error instanceof UpstreamHttpError) {
        sendJson(response, 502, { error: 'upstream_tool_call_failed' }, { noStore: true });
      } else {
        sendJson(
          response,
          502,
          { error: 'tool_call_failed', message: String(error?.message || error) },
          { noStore: true },
        );
      }
    }
    return;
  }
  if (request.method === 'OPTIONS') {
    setCors(response);
    response.statusCode = 204;
    response.end();
    return;
  }
  if (url.pathname === WORKSPACE_BOOTSTRAP_PATH && request.method === 'GET') {
    sendWorkspaceBootstrap(response, url.searchParams.get('nonce') || '');
    return;
  }
  if (url.pathname === '/health' && request.method === 'GET') {
    const address = runtime.server.address();
    const actualPort = address && typeof address === 'object' ? address.port : runtime.config.port;
    sendJson(response, 200, {
      status: 'ok',
      service: 'bmg-sidecar',
      host: runtime.config.host,
      port: actualPort,
      issuer: runtime.config.issuer,
      resource: runtime.config.resource,
      upstream: runtime.config.upstreamUrl,
    });
    return;
  }
  if (url.pathname === WEB_UNLOCK_PATH) {
    await runtime.approval.webUnlock.handleHttp(request, response, readBody);
    return;
  }
  if (AUTHORIZATION_DISCOVERY_PATHS.has(url.pathname) && request.method === 'GET') {
    sendJson(response, 200, buildAuthorizationServerMetadata(runtime.config), {
      noStore: true,
      cors: true,
    });
    return;
  }
  if (RESOURCE_DISCOVERY_PATHS.has(url.pathname) && request.method === 'GET') {
    sendJson(response, 200, buildProtectedResourceMetadata(runtime.config), {
      noStore: true,
      cors: true,
    });
    return;
  }
  if (url.pathname === AUTHORIZATION_PATH && request.method === 'GET') {
    await handleAuthorization(request, response, runtime, url);
    return;
  }
  if (url.pathname === CONSENT_PATH) {
    await handleConsent(request, response, runtime, url);
    return;
  }
  if (url.pathname === REGISTER_PATH && request.method === 'POST') {
    await handleRegistration(request, response, runtime);
    return;
  }
  if (url.pathname === TOKEN_PATH && request.method === 'POST') {
    await handleToken(request, response, runtime);
    return;
  }
  if (url.pathname === REVOKE_PATH && request.method === 'POST') {
    await handleRevocation(request, response, runtime);
    return;
  }
  if (url.pathname === MCP_PATH) {
    const invoke = () => handleProtectedMcp(request, response, runtime, url);
    if (request.method === 'POST') await runtime.live.automate(response, invoke);
    else await invoke();
    return;
  }
  sendJson(response, 404, { error: 'not_found' });
}

function loadApprovalSecret(config) {
  const directSecret = config.approvalSecret;
  const secret = directSecret ?? fs.readFileSync(config.approvalSecretFile, 'utf8').trim();
  if (typeof secret !== 'string' || secret.length < 16) {
    throw new Error('BMG approval secret is missing or too short.');
  }
  return secret;
}

export function createBmgServer(options = {}) {
  const config = options.config ?? loadConfig(options.rootDir ?? process.cwd());
  const store = options.oauthStore ?? new OAuthStore(config.stateFile);
  const logger = options.logger ?? console;
  const upstreamUrl = options.upstreamUrl ?? config.upstreamUrl;
  const approvalSecret = loadApprovalSecret(config);
  fs.mkdirSync(path.dirname(config.stateFile), { recursive: true });
  fs.mkdirSync(config.logDir, { recursive: true });
  const runtime = {
    config,
    store,
    logger,
    upstreamUrl,
    approvalSecret,
    registrationLimiter: createRegistrationLimiter({
      limit: options.registrationRateLimit ?? REGISTRATION_RATE_LIMIT,
      windowMs: options.registrationRateWindowMs ?? REGISTRATION_RATE_WINDOW_MS,
    }),
    upstreamSession: null,
    diagnostics: null,
    approval: null,
    workspace: null,
    server: null,
  };
  runtime.diagnostics = options.diagnostics ?? new UpstreamDiagnostics({
    logDir: config.logDir, upstreamUrl, logger,
  });
  runtime.upstreamSession = new UpstreamSessionManager(runtime);
  runtime.approval = new BmgApprovalGate({
    rootDir: config.rootDir,
    logDir: config.logDir,
    logger,
    totpManager: options.totpManager || null,
  });
  runtime.workspace = new BrowserWorkspaceRouter({
    enabled: config.workspaceMode,
    stateFile: config.workspaceStateFile,
    startupStateFile: path.join(path.dirname(config.workspaceStateFile), 'bmg-edge-bootstrap.json'),
    idleTimeoutMs: config.workspaceIdleTimeoutSeconds * 1000,
    logger,
    onRecoveryEvent: (event, details) => runtime.diagnostics.record(event, details),
    onIdleEvent: (event, details) => runtime.diagnostics.record(event, details),
    onWindowTransition: (event) => fs.appendFileSync(
      path.join(config.logDir, 'bmg-window-transitions.jsonl'),
      JSON.stringify(event) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    ),
    bootstrapUrl: `http://127.0.0.1:${config.port}${WORKSPACE_BOOTSTRAP_PATH}`,
    claimWindow: (nonce, marker) => claimWorkspaceWindow(config.rootDir, nonce, marker),
    inspectWindow: (hwnd, marker) => inspectWorkspaceWindow(config.rootDir, hwnd, marker),
    ensureWindowHidden: (hwnd, marker) =>
      ensureWorkspaceWindowHidden(config.rootDir, hwnd, marker),
    showWindow: (hwnd, marker, activate) => showWorkspaceWindow(config.rootDir, hwnd, marker, activate),
    recoverBrowser: options.workspaceRecoverBrowser === undefined
      ? (options) => ensureWorkspaceBrowser(
          config.rootDir,
          config.port,
          path.join(path.dirname(config.workspaceStateFile), 'bmg-edge-bootstrap.json'),
          options,
        )
      : options.workspaceRecoverBrowser,
    probeBrowserTransport: options.workspaceProbeBrowserTransport === undefined
      ? async () => (await probeTcpPort({
          host: '127.0.0.1', port: 12306, timeoutMs: 1500,
        })).state === 'up'
      : options.workspaceProbeBrowserTransport,
    callTool: (name, args) => runtime.upstreamSession.callTool(name, args),
  });
  const server = http.createServer((request, response) => {
    handleRequest(request, response, runtime).catch(() => {
      if (!response.headersSent) {
        sendJson(response, 500, { error: 'internal_server_error' }, { noStore: true });
      } else if (!response.writableEnded) {
        response.destroy();
      }
      logMessage(logger, 'error', 'BMG sidecar request failed.');
    });
  });
  server.on('clientError', (_error, socket) => {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });
  runtime.server = server;
  runtime.live = new LiveView(runtime);
  return runtime;
}

export function listenBmgServer(runtime, port = runtime.config.port, host = runtime.config.host) {
  return new Promise((resolve, reject) => {
    const handleError = (error) => {
      runtime.server.off('listening', handleListening);
      reject(error);
    };
    const handleListening = () => {
      runtime.server.off('error', handleError);
      runtime.diagnostics.start();
      resolve(runtime);
    };
    runtime.server.once('error', handleError);
    runtime.server.once('listening', handleListening);
    runtime.server.listen(port, host);
  });
}

export async function closeBmgServer(runtime) {
  await runtime.diagnostics.stop();
  await runtime.live?.closeSession();
  await runtime.workspace?.close?.();
  await runtime.upstreamSession.close();
  if (!runtime.server.listening) {
    return;
  }
  await new Promise((resolve, reject) => {
    runtime.server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

async function main() {
  const config = loadConfig(process.cwd());
  const runtime = createBmgServer({ config });
  await listenBmgServer(runtime);
  logMessage(
    console,
    'log',
    'BMG sidecar listening on ' + config.host + ':' + config.port + '.',
  );
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await closeBmgServer(runtime);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const currentFile = path.resolve(fileURLToPath(import.meta.url));
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (currentFile === invokedFile) {
  main().catch(() => {
    process.stderr.write('BMG sidecar failed to start. Check the BMG log.\n');
    process.exitCode = 1;
  });
}

export const workspaceLocalToolsForTest = WORKSPACE_LOCAL_TOOLS;
export const augmentWorkspaceToolsForTest = augmentWorkspaceTools;
