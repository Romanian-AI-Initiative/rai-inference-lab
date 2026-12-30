import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { PREVIEW_SECURITY_HEADERS } from '../vite.headers.ts'
import { loadConfigFromEnv } from '../server/config.ts'
import {
  configuredPublicOrigin,
  isConfiguredDeploymentUrl,
  resolveGatewayQueryUrl,
  validateGatewayRequestTarget,
  validatePublicOrigin,
} from '../src/lib/networkBoundary.ts'
import { makeConfig, rawRequest, startGateway } from './helpers.ts'

function readRepoFile(relative: string): string {
  return readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), 'utf8')
}

interface RuntimeConfigGlobal {
  __RAI_DEPLOYMENT_CONFIG__?: unknown
}
const runtimeGlobal = globalThis as RuntimeConfigGlobal

function withRuntimeConfig<T>(value: unknown, fn: () => T): T {
  const had = Object.prototype.hasOwnProperty.call(runtimeGlobal, '__RAI_DEPLOYMENT_CONFIG__')
  const previous = runtimeGlobal.__RAI_DEPLOYMENT_CONFIG__
  runtimeGlobal.__RAI_DEPLOYMENT_CONFIG__ = value
  try {
    return fn()
  } finally {
    if (had) runtimeGlobal.__RAI_DEPLOYMENT_CONFIG__ = previous
    else delete runtimeGlobal.__RAI_DEPLOYMENT_CONFIG__
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

test('public origin validator accepts only canonical explicit https origins', () => {
  assert.deepEqual(validatePublicOrigin('https://rai.example.com'), {
    ok: true,
    origin: 'https://rai.example.com',
  })
  assert.deepEqual(validatePublicOrigin('https://rai.example.com/'), {
    ok: true,
    origin: 'https://rai.example.com',
  })
  assert.deepEqual(validatePublicOrigin('https://rai.example.com:8443'), {
    ok: true,
    origin: 'https://rai.example.com:8443',
  })
  for (const raw of [
    'http://rai.example.com',
    'https://rai.example.com/path',
    'https://rai.example.com?x=1',
    'https://rai.example.com#x',
    'https://user:pass@rai.example.com',
    'https://*.example.com',
    'https://rai.example.com:443',
    'not a url',
    '',
    ' https://rai.example.com',
    'https://rai.example.com ',
    '//rai.example.com',
    'ftp://rai.example.com',
  ]) {
    assert.equal(validatePublicOrigin(raw).ok, false, raw)
  }
})

test('deployment origin allows only exact same-origin relative API paths', () => {
  const context = {
    documentOrigin: 'https://rai.example.com',
    publicOrigin: 'https://rai.example.com',
  }
  for (const path of ['/api/health', '/api/models', '/api/settings', '/api/runs']) {
    const result = validateGatewayRequestTarget(path, [path], context)
    assert.deepEqual(result, { ok: true, target: `https://rai.example.com${path}` }, path)
  }
  assert.equal(
    validateGatewayRequestTarget('/api/health', ['/api/health'], {
      documentOrigin: 'https://evil.example.com',
      publicOrigin: 'https://rai.example.com',
    }).ok,
    false,
  )
  assert.equal(
    validateGatewayRequestTarget('/api/health', ['/api/health'], {
      documentOrigin: 'http://rai.example.com',
      publicOrigin: 'https://rai.example.com',
    }).ok,
    false,
  )
  assert.equal(
    validateGatewayRequestTarget('/api/health', ['/api/health'], {
      documentOrigin: 'https://rai.example.com',
      publicOrigin: 'http://rai.example.com',
    }).ok,
    false,
  )
  // Absolute https targets are never accepted, even on the configured origin.
  assert.equal(
    validateGatewayRequestTarget('https://rai.example.com/api/health', ['/api/health'], context).ok,
    false,
  )
  assert.equal(validateGatewayRequestTarget('/api/other', ['/api/health'], context).ok, false)
  // Without an explicit deployment origin, https document origins stay rejected.
  assert.equal(
    validateGatewayRequestTarget('/api/health', ['/api/health'], {
      documentOrigin: 'https://rai.example.com',
      publicOrigin: null,
    }).ok,
    false,
  )
  const built = resolveGatewayQueryUrl(
    '/api/runs/compare',
    { ids: 'a,b' },
    ['/api/runs/compare'],
    context,
  )
  assert.deepEqual(built, {
    ok: true,
    target: 'https://rai.example.com/api/runs/compare?ids=a%2Cb',
  })
  assert.equal(
    resolveGatewayQueryUrl('/api/runs/compare', { ids: 'a' }, ['/api/runs/compare'], {
      documentOrigin: 'https://evil.example.com',
      publicOrigin: 'https://rai.example.com',
    }).ok,
    false,
  )
  // Loopback mode is unchanged even when a public origin is also configured.
  assert.deepEqual(
    validateGatewayRequestTarget('/api/chat', ['/api/chat'], {
      documentOrigin: 'http://localhost:4173',
      publicOrigin: 'https://rai.example.com',
    }),
    { ok: true, target: 'http://localhost:4173/api/chat' },
  )
})

test('runtime deployment config is opt-in and fails closed when missing or malformed', () => {
  assert.equal(withRuntimeConfig(null, () => configuredPublicOrigin()), null)
  assert.equal(withRuntimeConfig(undefined, () => configuredPublicOrigin()), null)
  assert.equal(
    withRuntimeConfig({ publicOrigin: 'http://rai.example.com' }, () => configuredPublicOrigin()),
    null,
  )
  assert.equal(
    withRuntimeConfig({ publicOrigin: 'https://rai.example.com/path' }, () => configuredPublicOrigin()),
    null,
  )
  assert.equal(
    withRuntimeConfig({ publicOrigin: 'https://rai.example.com' }, () => configuredPublicOrigin()),
    'https://rai.example.com',
  )
  withRuntimeConfig({ publicOrigin: 'https://rai.example.com' }, () => {
    assert.equal(isConfiguredDeploymentUrl('https://rai.example.com/api/chat'), true)
    assert.equal(isConfiguredDeploymentUrl('https://evil.example.com/api/chat'), false)
    assert.equal(isConfiguredDeploymentUrl('http://rai.example.com/api/chat'), false)
    assert.equal(isConfiguredDeploymentUrl('https://rai.example.com/api/chat?x=1'), false)
    assert.deepEqual(
      validateGatewayRequestTarget('/api/health', ['/api/health'], {
        documentOrigin: 'https://rai.example.com',
      }),
      { ok: true, target: 'https://rai.example.com/api/health' },
    )
  })
  assert.equal(configuredPublicOrigin(), null)
  assert.match(
    readRepoFile('public/rai-deploy-config.js'),
    /globalThis\.__RAI_DEPLOYMENT_CONFIG__ = null/,
  )
})

test('gateway public origin replaces loopback defaults and validates strictly', () => {
  const config = loadConfigFromEnv({ RAI_GATEWAY_PUBLIC_ORIGIN: 'https://rai.example.com' })
  assert.deepEqual(config.allowedOrigins, ['https://rai.example.com'])
  assert.equal(config.inferenceEnabled, false)

  const combined = loadConfigFromEnv({
    RAI_GATEWAY_PUBLIC_ORIGIN: 'https://rai.example.com/',
    RAI_GATEWAY_ALLOWED_ORIGINS: 'http://localhost:8080',
  })
  assert.deepEqual(combined.allowedOrigins, ['http://localhost:8080', 'https://rai.example.com'])

  const noProviders = loadConfigFromEnv({
    RAI_GATEWAY_OLLAMA_URL: 'off',
    RAI_GATEWAY_LMSTUDIO_URL: 'off',
  })
  assert.deepEqual(noProviders.providers, [])

  for (const value of [
    'http://rai.example.com',
    'https://rai.example.com/path',
    'https://rai.example.com?x=1',
    'https://user:pass@rai.example.com',
    'https://*.example.com',
    'https://rai.example.com#frag',
  ]) {
    assert.throws(
      () => loadConfigFromEnv({ RAI_GATEWAY_PUBLIC_ORIGIN: value }),
      /RAI_GATEWAY_PUBLIC_ORIGIN/,
      value,
    )
  }
})

test('gateway accepts the configured public Origin only via its loopback Host', async (t) => {
  const gateway = await startGateway(
    makeConfig([], { allowedOrigins: ['https://rai.example.com'] }),
  )
  t.after(() => gateway.close())

  const allowed = await rawRequest(gateway.baseUrl, {
    path: '/api/health',
    headers: { Host: `127.0.0.1:${gateway.port}`, Origin: 'https://rai.example.com' },
  })
  assert.equal(allowed.status, 200)
  assert.equal(allowed.headers['access-control-allow-origin'], 'https://rai.example.com')

  const disallowedOrigin = await rawRequest(gateway.baseUrl, {
    path: '/api/health',
    headers: { Host: `127.0.0.1:${gateway.port}`, Origin: 'https://evil.example.com' },
  })
  assert.equal(disallowedOrigin.status, 403)

  // The public Host is rejected even with an otherwise allowed Origin: the
  // ingress proxy must rewrite Host to loopback as deploy/nginx.conf does.
  const publicHost = await rawRequest(gateway.baseUrl, {
    path: '/api/health',
    headers: { Host: 'rai.example.com', Origin: 'https://rai.example.com' },
  })
  assert.equal(publicHost.status, 403)
})

test('container deployment hardens ingress, networking and inference defaults', () => {
  const dockerfile = readRepoFile('Dockerfile')
  assert.match(dockerfile, /FROM node:24-alpine AS build/)
  assert.match(dockerfile, /FROM node:24-alpine AS runtime/)
  assert.match(dockerfile, /^USER 10001:10001$/m)
  assert.match(dockerfile, /^EXPOSE 8080$/m)
  assert.equal(/EXPOSE\s+8787/.test(dockerfile), false)
  assert.match(dockerfile, /HEALTHCHECK/)
  assert.equal(/^USER\s+root$/m.test(dockerfile), false)

  const nginx = readRepoFile('deploy/nginx.conf')
  assert.match(nginx, /listen 8080;/)
  assert.match(nginx, /absolute_redirect off;/)
  assert.equal(/listen\s+8787/.test(nginx), false)
  assert.match(nginx, /include \/tmp\/rai-nginx\/auth-server\.conf;/)
  assert.match(nginx, /include \/tmp\/rai-nginx\/auth-named\.conf;/)
  assert.equal((nginx.match(/include \/tmp\/rai-nginx\/auth-static\.conf;/g) ?? []).length, 5)
  assert.equal((nginx.match(/auth_basic off;/g) ?? []).length, 2)
  assert.match(nginx, /proxy_pass http:\/\/rai_gateway;/)
  assert.match(nginx, /server 127\.0\.0\.1:8787;/)
  assert.match(nginx, /proxy_set_header Host 127\.0\.0\.1:8787;/)
  assert.match(nginx, /proxy_set_header Authorization "";/)
  assert.match(nginx, /location = \/_rai_auth \{\s*\n\s*internal;/)
  assert.match(nginx, /proxy_pass http:\/\/rai_gateway\/api\/auth\/verify;/)
  assert.match(nginx, /proxy_pass http:\/\/rai_gateway\/api\/internal\/health;/)
  assert.match(nginx, /location = \/api\/internal\/health \{\s*\n\s*return 404;/)
  assert.match(nginx, /location = \/api\/auth\/verify \{\s*\n\s*return 404;/)
  assert.match(nginx, /log_format rai_safe[^\n]*\$request_method/)
  assert.doesNotMatch(nginx, /log_format[^\n]*\$(?:uri|args|request_uri|request_body)/)
  assert.equal(/log_format[^\n]*\$request[ ;]/.test(nginx), false)
  const upstreams = [...nginx.matchAll(/proxy_pass\s+([^;]+);/g)].map((match) => match[1].trim())
  assert.ok(upstreams.length >= 3)
  for (const upstream of upstreams) {
    assert.ok(upstream === 'http://rai_gateway' || upstream.startsWith('http://rai_gateway/'), upstream)
  }

  const basicServer = readRepoFile('deploy/nginx-auth/basic-server.conf')
  assert.match(basicServer, /auth_basic "RAI Inference Lab";/)
  assert.match(basicServer, /auth_basic_user_file \/tmp\/rai-auth\/htpasswd;/)
  const githubServer = readRepoFile('deploy/nginx-auth/github-server.conf')
  assert.match(githubServer, /auth_basic off;/)
  assert.equal(/auth_basic_user_file/.test(githubServer), false)
  const githubBasicServer = readRepoFile('deploy/nginx-auth/github-basic-server.conf')
  assert.match(githubBasicServer, /auth_basic "RAI Inference Lab";/)
  assert.match(githubBasicServer, /auth_basic_user_file \/tmp\/rai-auth\/htpasswd;/)
  const githubStatic = readRepoFile('deploy/nginx-auth/github-static.conf')
  assert.match(githubStatic, /auth_request \/_rai_auth;/)
  assert.match(githubStatic, /auth_request_set \$rai_auth_error \$upstream_http_x_rai_auth_error;/)
  assert.match(githubStatic, /error_page 401 = @rai_login_401;/)
  assert.match(githubStatic, /error_page 403 = @rai_login_403;/)
  const githubNamed = readRepoFile('deploy/nginx-auth/github-named.conf')
  assert.match(githubNamed, /location @rai_login_401/)
  assert.match(githubNamed, /location @rai_login_403/)
  assert.match(githubNamed, /\/api\/auth\/login\?error=session_required/)
  assert.match(githubNamed, /\/api\/auth\/login\?error=auth_unavailable/)
  assert.match(githubNamed, /\/api\/auth\/login\?error=membership_required/)
  assert.match(dockerfile, /COPY --chown=rai:rai deploy\/nginx-auth \/app\/deploy\/nginx-auth/)
  assert.match(dockerfile, /COPY --from=build --chown=rai:rai \/app\/vite\.headers\.ts \.\/vite\.headers\.ts/)

  const headers = readRepoFile('deploy/security-headers.conf')
  for (const [name, value] of Object.entries(PREVIEW_SECURITY_HEADERS)) {
    assert.match(headers, new RegExp(`add_header ${name} "${escapeRegExp(value)}" always;`), name)
  }
  assert.match(headers, /add_header Strict-Transport-Security "max-age=31536000" always;/)

  const compose = readRepoFile('compose.yaml')
  assert.equal(/^\s+ports:/m.test(compose), false)
  assert.match(compose, /RAI_AUTH_MODE=\$\{RAI_AUTH_MODE:-basic\}/)
  assert.match(compose, /RAI_BASIC_AUTH_USER=\$\{RAI_BASIC_AUTH_USER:-\}/)
  assert.match(compose, /RAI_BASIC_AUTH_PASSWORD=\$\{RAI_BASIC_AUTH_PASSWORD:-\}/)
  assert.match(compose, /RAI_AUTH_GITHUB_CLIENT_ID=\$\{RAI_AUTH_GITHUB_CLIENT_ID:-\}/)
  assert.match(compose, /RAI_AUTH_GITHUB_CLIENT_SECRET=\$\{RAI_AUTH_GITHUB_CLIENT_SECRET:-\}/)
  assert.match(compose, /RAI_AUTH_GITHUB_ORG=\$\{RAI_AUTH_GITHUB_ORG:-Romanian-AI-Initiative\}/)
  assert.match(compose, /RAI_AUTH_SESSION_TTL_SECONDS=\$\{RAI_AUTH_SESSION_TTL_SECONDS:-28800\}/)
  assert.match(compose, /RAI_AUTH_MEMBERSHIP_TTL_SECONDS=\$\{RAI_AUTH_MEMBERSHIP_TTL_SECONDS:-300\}/)
  assert.match(compose, /RAI_GATEWAY_ENABLE_INFERENCE=false/)
  assert.match(compose, /RAI_GATEWAY_OLLAMA_URL=off/)
  assert.match(compose, /RAI_GATEWAY_LMSTUDIO_URL=off/)
  assert.match(compose, /RAI_GATEWAY_RECORD_RUNS=false/)
  assert.match(compose, /read_only: true/)
  assert.match(compose, /cap_drop:\s*\n\s*- ALL/)
  assert.match(compose, /no-new-privileges:true/)
  assert.match(compose, /mem_limit: 256m/)
  assert.match(compose, /cpus: 0\.50/)
  assert.match(compose, /pids_limit: 128/)
  assert.match(compose, /healthcheck:/)
  assert.equal(/network_mode:\s*host/.test(compose), false)
  assert.equal(/8787:/.test(compose), false)

  const entrypoint = readRepoFile('deploy/docker-entrypoint.sh')
  assert.match(entrypoint, /RAI_DEPLOY_ALLOW_INFERENCE/)
  assert.match(entrypoint, /RAI_PUBLIC_ORIGIN is required/)
  assert.match(entrypoint, /RAI_BASIC_AUTH_PASSWORD must be at least 16 characters/)
  assert.match(entrypoint, /RAI_GATEWAY_PORT=8787/)
  assert.match(entrypoint, /RAI_AUTH_MODE must be one of: basic, github, github-basic/)
  assert.match(entrypoint, /RAI_AUTH_GITHUB_CLIENT_ID is required/)
  assert.match(entrypoint, /RAI_AUTH_GITHUB_CLIENT_SECRET is required/)
  assert.match(entrypoint, /\/app\/deploy\/nginx-auth\/\$\{AUTH_MODE\}-server\.conf/)
  assert.match(entrypoint, /github-static\.conf/)
  assert.match(entrypoint, /github-named\.conf/)
})
