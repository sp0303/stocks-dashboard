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
6. **Trade notes from chat (17 Dec 2026).** The chat can read the existing `trade_tags.note` and **draft** a dated, labelled line ("Bought/Sold/Note (date): …") for one trade.
   * A draft is never saved by the model. The UI shows a card, and only the user's **Save** calls `POST /api/clients/{id}/trades/{fp}/note/append`.
   * The endpoint appends; it never overwrites, and a repeated line is a no-op.
   * The note goes on the lot the Trade Log shows: the latest buy of the closed round trips, else the latest buy.
   * No schema change.
7. **Voice: dictation and "Sarey" live voice (17 Dec 2026).**
   * **Dictation** uses the browser's own speech recognition (🎙). It fills the box and the user presses Send. **Read aloud** (🔊) uses the browser's speech synthesis. Nothing new is sent to Google beyond what text chat sends.
   * **Sarey** is a live voice conversation on the Gemini Live API (`gemini_live_model`, default `gemini-live-1`: paid-tier price equal to gemini-4-live — $3/1M audio in, $12/1M audio out — plus a 95% implicit-cache discount). `POST …/ai/live/session` mints a **one-use ephemeral token** whose setup (model, voice, prompt, tools) is locked server-side. The browser streams mic audio straight to Google. Tool calls run through `POST …/ai/live/tool`, using the same tools as text chat (R5). nginx is unchanged.
   * **Owner decision:** voice speaks **real client names**, so names, figures and the user's audio reach Google during voice sessions. Text chat still sends only "Client N" labels.
   * The key is on the **paid tier** (owner, 17 Dec 2026), so voice sessions are not used by Google to improve its products.
   * Voice time is capped at **5 minutes per day per manager book** (owner, 17 Dec 2026), and the same for each client portfolio. Settings `ai_voice_seconds_manager` / `ai_voice_seconds_client` = 300. It resets at midnight IST and is stored as `ai_usage.voice_s` on the manager/client document. It is separate from the text token budget.
   * Audio goes from the browser to Google, so the server cannot meter it. A session start reserves all remaining seconds. `POST …/ai/live/session/{id}/end` refunds the unused part, measured on the server clock. A session that never reports keeps the full reservation, so the error is always toward the limit. There is one session at a time, and fewer than 10 s left means 429.
   * The browser shows a countdown and hangs up at the limit. The ephemeral token expires at the allowance plus 30 s.
   * Notes are still drafts until the user presses Save.
8. **Tradebooks from the chat, and the holding narrative on Gemini (17 Dec 2026).**
   * 📎 in Ask Katha attaches a broker tradebook. The server checks it with `?dry_run=true` on the existing upload endpoints: the same parse, routing and account guards, and **no writes**. The chat shows a card naming the client, the trade count and dates. **Save** runs the normal upload; Cancel imports nothing. The model never reads the file.
   * The "Holding highlights" narrative used Ollama or Cloudflare, and neither is configured in production, so it always showed the rules-based text. It now asks Gemini first (`generate_text` on the same indicator facts, cached per client and facts). If Gemini is off or fails, it falls back to Ollama/Cloudflare, then to rules. The response carries `source`.

## Consequences

* Investors' books sit in the same store as managed clients; v2 migration must carry `members` and `self_serve` clients.
* Portfolio figures leave the box to Google's Gemini API. Owner accepted; names and identifiers are excluded.
* Tokens remain the v1 stateless HMAC tokens (ADR-0006's v2 design still applies to v2).
