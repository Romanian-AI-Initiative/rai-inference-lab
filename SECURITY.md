# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities **privately** through GitHub's private vulnerability reporting:

1. Open the repository page on GitHub: `https://github.com/Romanian-AI-Initiative/rai-inference-lab`.
2. Go to **Security → Advisories → Report a vulnerability** (private vulnerability reporting).
3. Include a clear description, affected component/version, impact, reproduction steps or proof of concept, and any suggested mitigation.

Please **do not** open a public issue, discussion or pull request for a vulnerability before it has been assessed. Do not include real credentials, secrets, private prompts, personal data or third-party confidential information in reports; use redacted examples.

This is a volunteer community project. Reports are handled on a best-effort basis; there is no bug bounty or paid security programme.

## Supported versions

The project is pre-1.0. Security fixes are made against the latest `main` branch only.

## Security model and operator responsibilities

RAI Inference Lab is designed for **local, loopback-only** use:

- The gateway binds `127.0.0.1` only (configurable port, fixed loopback host) and is protected by Host/Origin validation, loopback-only provider URLs, redirect refusal, JSON content-type checks and request limits.
- Live inference is **disabled by default**. Enabling it (`RAI_GATEWAY_ENABLE_INFERENCE=true`) is an explicit operator decision for an approved local session.
- The gateway has **no user authentication** because it is designed for loopback-only use. Never expose the gateway, Vite preview server or providers directly through a reverse proxy, tunnel, public interface or untrusted network. The only supported public shape is the optional container deployment in [DEPLOYMENT.md](DEPLOYMENT.md): a single non-root container whose nginx ingress enforces authentication and security headers behind Coolify TLS, proxying `/api` to the loopback-only gateway with inference and providers disabled by default. The default ingress authentication is HTTP Basic Auth; the optional, opt-in GitHub OAuth mode ([AUTHENTICATION.md](AUTHENTICATION.md)) restricts access to verified active members of the configured GitHub organisation via the authenticated GitHub API, with server-side authorization-code flow, state validation, secure session cookies, CSRF/Origin enforcement, session expiry and membership revalidation, while the gateway independently enforces sessions on every API route. Never remove the ingress authentication layer.
- Local model providers (LM Studio, Ollama) are separate unauthenticated services. The operator is responsible for binding them to loopback and firewall-scoping them, and for their logging/privacy settings. Provider-side logs may retain prompt content outside the gateway boundary.
- The production preview sends CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and a restrictive permissions policy.
- Run records are opt-in local files outside the repository by default. Prompts are redacted to a SHA-256 digest and character count unless explicitly enabled; local paths and credential-like markers are redacted in exports; reasoning text is never stored, exported or displayed.

## Out of scope

- Issues requiring a deliberately exposed gateway/provider, disabled security headers or a modified threat model outside loopback-only use.
- Vulnerabilities in third-party providers, browsers, operating systems or npm dependencies (report these upstream as appropriate).
- Missing features such as user accounts, multi-user access control, remote deployment hardening or public hosting; these are outside the current design (see [LIMITATIONS.md](LIMITATIONS.md)).

## Dependency and supply-chain practice

- Dependencies are installed from the committed lockfile with `npm ci`; the gateway itself has no external runtime dependencies.
- Dependency licences and notices are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
- Releases are prepared locally and reviewed before any push; no deployment automation or cloud infrastructure is included.
