"""Which book a Google account opens, and who may set that link (ADR-0011).

A manager stores a client's Gmail on the client (`login_email`). The normalised form
(`login_email_key`) is unique and indexed, so sign-in is one lookup. The older free-text
`email` field never grants access: it was typed as contact detail, not as a login.
"""
from __future__ import annotations

import re
from datetime import datetime, timezone

from fastapi import HTTPException

_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
TAKEN = "this Gmail is already the login for another client"


class LoginTaken(Exception):
    """Raised by the store when the unique login index rejects a write."""


def email_key(email: str | None) -> str | None:
    """Same mailbox, same key. Gmail ignores dots, capitals and anything after a plus."""
    e = (email or "").strip().lower()
    if not _EMAIL.match(e):
        return None
    local, domain = e.rsplit("@", 1)
    if domain in ("gmail.com", "googlemail.com"):
        local, domain = local.split("+", 1)[0].replace(".", ""), "gmail.com"
    return f"{local}@{domain}" if local else None


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


async def check(store, email: str | None, client: dict | None = None) -> dict:
    """Validate a login Gmail for a client and return the fields to store. Blank clears it."""
    from app.services import auth

    if not (email or "").strip():
        return {"login_email": None, "login_email_key": None, "login_last_at": None}
    key = email_key(email)
    if not key:
        raise HTTPException(422, "enter a valid Gmail address")
    if client and client.get("self_serve"):
        raise HTTPException(409, "this client signed up on their own and already signs in with their Google account")
    other = await store.find_client_by_login(key)
    if other and other["id"] != (client or {}).get("id"):
        raise HTTPException(409, TAKEN)
    staff = {email_key(e) for e in auth.admin_emails()}
    staff |= {email_key(m.get("email")) for m in await store.list_managers()}
    members = [m for m in await store.list_members() if email_key(m.get("email")) == key]
    if key in staff or any((m.get("role") or "investor") != "investor" for m in members):
        raise HTTPException(409, "this Gmail belongs to a manager or admin login, so it cannot be a client's login")
    for m in members:  # never swap someone's private book out from under them
        own = await _own_book(store, m)
        if own and await store.count_trades(own["id"]):
            raise HTTPException(409, "this person already has their own portfolio here with trades. "
                                     "Ask the Super Admin to assign that portfolio to you.")
    return {"login_email": email.strip().lower(), "login_email_key": key, "login_last_at": None}


async def revoke(store, client_id: str, new_email: str | None = None) -> None:
    """End client sessions now (the token names a book the member no longer has): everyone on this
    book, and the person newly linked to it, who may be signed in to an empty book of their own.
    Their next sign-in opens the right one."""
    key = email_key(new_email)
    for m in await store.list_members():
        if (m.get("role") or "investor") != "investor":
            continue
        if m.get("client_id") == client_id or (key and email_key(m.get("email")) == key):
            own = await _own_book(store, m)
            await store.update_member(m["id"], {"client_id": None, "own_client_id": own["id"] if own else None})


async def _own_book(store, m: dict) -> dict | None:
    for cid in (m.get("own_client_id"), m.get("client_id")):
        c = await store.get_client(cid) if cid else None
        if c and c.get("self_serve") and c.get("member_id") == m["id"]:
            return c
    return None


async def book_for(store, m: dict) -> tuple[dict, dict]:
    """The book this investor opens: the client a manager linked to their Gmail, else their own
    self-serve book, else a new empty one. Returns (member, client)."""
    key = email_key(m.get("email"))
    own = await _own_book(store, m)
    client = await store.find_client_by_login(key) if key else None
    if client:
        client = await store.update_client(client["id"], {"login_last_at": _now()}) or client
    else:
        client = own = own or await store.create_client({
            "name": m.get("name") or m["email"], "email": m["email"], "client_code": None,
            "portfolio_manager_id": None, "member_id": m["id"], "self_serve": True,
            "status": "ACTIVE", "onboarded_at": _now(), "created_at": _now(),
        })
    patch = {"client_id": client["id"], "own_client_id": own["id"] if own else None}
    if any(m.get(k) != v for k, v in patch.items()):
        m = await store.update_member(m["id"], patch) or m
    return m, client


def public(client: dict) -> dict:
    """What the client's own screen needs. `managed`: kept by a manager, so view and upload only."""
    return {"id": client["id"], "name": client.get("name"), "client_code": client.get("client_code"),
            "managed": not client.get("self_serve")}
