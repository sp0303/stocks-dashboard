"""Password + Google sign-in auth and session tokens.

Three roles:
  * admin   — the Super Admin. One password (settings.admin_password / ADMIN_PASSWORD).
  * manager — logs in with email + password; scoped to their own clients only.
  * investor — a client, Google sign-in only; scoped to one book (see client_login.py).

Passwords are stored as salted PBKDF2 hashes (stdlib — no external dependency). Sessions are
stateless HMAC-signed tokens (also stdlib): `<base64url(payload)>.<hex hmac>`, carrying the
role, the manager_id (for managers) and an expiry. Not JWT, but the same shape and enough for
a password gate; swap for real OAuth later without touching call sites.

FastAPI dependencies enforce access:
  * require_admin           — admin only (Super Admin routes).
  * require_manager_scope   — admin, or the manager whose id is in the path.
  * require_client_access   — admin, or the manager who owns that client.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time
from dataclasses import dataclass

from fastapi import Depends, Header, HTTPException, Request

from app.config import settings

_ITER = 200_000
_ALGO = "pbkdf2_sha256"


# ── password hashing ──────────────────────────────────────────────
def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, _ITER)
    return f"{_ALGO}${_ITER}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, iters, salt_hex, hash_hex = stored.split("$")
        if algo != _ALGO:
            return False
        dk = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt_hex), int(iters))
        return hmac.compare_digest(dk.hex(), hash_hex)
    except (ValueError, AttributeError):
        return False


# ── stateless session tokens ──────────────────────────────────────
def _secret() -> bytes:
    return settings.auth_secret.encode()


def make_token(payload: dict, ttl_hours: int = 24 * 14) -> str:
    body = {**payload, "exp": int(time.time()) + ttl_hours * 3600}
    raw = base64.urlsafe_b64encode(json.dumps(body).encode()).decode().rstrip("=")
    sig = hmac.new(_secret(), raw.encode(), hashlib.sha256).hexdigest()
    return f"{raw}.{sig}"


def verify_token(token: str) -> dict | None:
    try:
        raw, sig = token.split(".")
    except ValueError:
        return None
    expected = hmac.new(_secret(), raw.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(sig, expected):
        return None
    try:
        body = json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)))
    except (ValueError, json.JSONDecodeError):
        return None
    if float(body.get("exp", 0)) < time.time():
        return None
    return body


# ── identity + FastAPI dependencies ───────────────────────────────
@dataclass
class Identity:
    role: str                       # 'admin' | 'manager' | 'investor'
    manager_id: str | None = None
    client_id: str | None = None    # investor: their own book
    member_id: str | None = None    # set for Google sign-ins
    view_only: bool = False         # client of a manager: may look, ask Katha and upload, not change


ROLES = ("admin", "manager", "investor")


async def get_identity(authorization: str = Header(default="")) -> Identity:
    token = authorization[7:].strip() if authorization[:7].lower() == "bearer " else ""
    body = verify_token(token) if token else None
    if not body or body.get("role") not in ROLES:
        raise HTTPException(401, "not authenticated")
    if body.get("member_id"):
        # Google members: the admin can turn access off or change a role at any time, so the
        # token only holds while the member is active and still has the role it was issued for.
        from app.store import get_store
        m = await get_store().get_member(body["member_id"])
        if not m or m.get("status") == "DISABLED" or (m.get("role") or "investor") != body["role"]:
            raise HTTPException(401, "session ended; please sign in again")
        # the manager moved or removed this person's login: the old session must not keep the book
        if body["role"] == "investor" and body.get("client_id") != m.get("client_id"):
            raise HTTPException(401, "session ended; please sign in again")
    elif body["role"] == "investor":
        raise HTTPException(401, "not authenticated")
    return Identity(role=body["role"], manager_id=body.get("manager_id"),
                    client_id=body.get("client_id"), member_id=body.get("member_id"))


# ── Google sign-in ────────────────────────────────────────────────
GOOGLE_ISSUERS = ("accounts.google.com", "https://accounts.google.com")


def verify_google_credential(credential: str) -> dict:
    """Verify a Google Identity Services ID token with Google's tokeninfo endpoint (POST body,
    never the URL). Checks audience, issuer, expiry and a verified email. Returns the claims."""
    import httpx

    if not settings.google_client_id.strip():
        raise HTTPException(503, "Google sign-in is not configured")
    try:
        r = httpx.post("https://oauth2.googleapis.com/tokeninfo",
                       data={"id_token": credential}, timeout=10)
    except httpx.HTTPError:
        raise HTTPException(502, "could not reach Google to verify sign-in")
    if r.status_code != 200:
        raise HTTPException(401, "Google sign-in was not valid")
    c = r.json()
    if c.get("aud") != settings.google_client_id.strip():
        raise HTTPException(401, "Google sign-in was for a different app")
    if c.get("iss") not in GOOGLE_ISSUERS:
        raise HTTPException(401, "Google sign-in issuer not recognised")
    if float(c.get("exp", 0)) < time.time():
        raise HTTPException(401, "Google sign-in expired")
    if str(c.get("email_verified")).lower() != "true" or not c.get("email") or not c.get("sub"):
        raise HTTPException(401, "Google account email is not verified")
    return c


def admin_emails() -> set[str]:
    return {e.strip().lower() for e in settings.admin_emails.split(",") if e.strip()}


def require_admin(ident: Identity = Depends(get_identity)) -> Identity:
    if ident.role != "admin":
        raise HTTPException(403, "admin only")
    return ident


def require_manager_scope(manager_id: str, ident: Identity = Depends(get_identity)) -> Identity:
    """Path has {manager_id}: admin sees any, a manager sees only their own."""
    if ident.role == "admin" or (ident.role == "manager" and ident.manager_id == manager_id):
        return ident
    raise HTTPException(403, "you can only access your own book")


def _managed_client_may(method: str, path: str, client_id: str) -> bool:
    """Everything a manager's client may call on their own book. Anything not listed is refused,
    so a new write endpoint is closed to them until it is added here."""
    base = f"/api/clients/{client_id}/"
    if method in ("GET", "HEAD"):
        return not path.startswith(base + "broker/")   # the broker connection is the manager's
    return method == "POST" and (path == base + "tradebooks" or path.startswith(base + "ai/"))


async def require_client_access(client_id: str, request: Request,
                                ident: Identity = Depends(get_identity)) -> Identity:
    """Path has {client_id}: admin sees any, a manager only clients they own, an investor only
    their own book. On a book a manager keeps, the client may view, ask Katha and upload."""
    from app.store import get_store
    if ident.role == "admin":
        return ident
    if ident.role == "investor":
        if not ident.client_id or ident.client_id != client_id:
            raise HTTPException(403, "you can only access your own portfolio")
        if request.method in ("GET", "HEAD") and "/broker/" not in request.url.path:
            return ident                       # the common case costs no extra lookup
        book = await get_store().get_client(client_id)
        if not book:
            raise HTTPException(404, "client not found")
        ident.view_only = not book.get("self_serve")
        if ident.view_only and not _managed_client_may(request.method, request.url.path, client_id):
            raise HTTPException(403, "your manager keeps this portfolio; ask them to make this change")
        return ident
    client = await get_store().get_client(client_id)
    if not client or client.get("portfolio_manager_id") != ident.manager_id:
        raise HTTPException(403, "you can only access your own clients")
    return ident
