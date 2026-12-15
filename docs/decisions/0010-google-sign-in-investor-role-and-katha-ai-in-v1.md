# 0010. Google sign-in, self-serve investors and Katha AI (Gemini) in v1

* **Status**: Accepted (project owner, 15 Dec 2026)
* **Date**: 2026-12-15
* **Deciders**: Project Owner
* **Amends**: ADR-0006 (third-party IdP was rejected there); AGENTS.md §1 v1 freeze (one approved exception)

## Context

The owner wants public sign-up, member management and AI features live now, before v2 is ready. v1 is frozen for new features; this ADR records the one approved exception.

## Decision

1. **Google sign-in (Google Identity Services ID token).** The browser gets an ID token; the backend verifies it through Google's `tokeninfo` endpoint (POST body, never the URL). It checks `aud == GOOGLE_CLIENT_ID`, the issuer, expiry and `email_verified`. Only the public client ID is configured; there is no client secret and no new dependency. Password login for admin and managers stays.
2. **Members** (`members` collection): `{email, google_sub, role: investor|manager|admin, status, manager_id, client_id}`.
   * A first sign-in creates an **investor** with their own empty book: a client with `portfolio_manager_id: null` and `self_serve: true`.
   * An email that belongs to an existing manager links to that manager.
   * An email in `ADMIN_EMAILS` becomes super admin.
3. **Access** is re-checked against the member record on every request, so role changes and disabling take effect immediately. Investors reach only their own client (`require_client_access`). Mapping an investor to a manager sets `client.portfolio_manager_id`.
4. **Super Admin → Member access panel**: set the role, turn access on or off, and assign an investor's book to a manager.
5. **Katha AI on Gemini** (`GEMINI_API_KEY`, `GEMINI_MODEL`, REST, no new dependency).
   * Chat uses function calling over the existing portfolio endpoints, so every figure is the engine's figure (R5). The model never computes numbers.
   * Only figures are sent: never names, client codes or emails.
   * No buy or sell advice.
   * With no key the chat returns 503 and the UI says AI is off.

## Consequences

* Investors' books sit in the same store as managed clients; v2 migration must carry `members` and `self_serve` clients.
* Portfolio figures leave the box to Google's Gemini API. Owner accepted; names and identifiers are excluded.
* Tokens remain the v1 stateless HMAC tokens (ADR-0006's v2 design still applies to v2).
