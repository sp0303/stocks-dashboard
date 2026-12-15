"""Login + session for the basic password gate.

  POST /api/auth/login            {role:'admin', password}                  -> {token, role}
  POST /api/auth/login            {role:'manager', email, password}         -> {token, role, manager}
  GET  /api/auth/me               (Bearer token)                            -> current identity
  POST /api/auth/change-password  {old_password, new_password} (manager)    -> ok
  GET  /api/auth/config           -> {google_client_id, ai}  (public, for the login page)
  POST /api/auth/google           {credential}  -> sign in or sign up with Google
"""
from __future__ import annotations

import hmac
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from app.config import settings
from app.services import auth
from app.store import get_store

router = APIRouter(prefix="/api/auth", tags=["auth"])


class LoginBody(BaseModel):
    role: str                       # 'admin' | 'manager'
    email: str | None = None
    password: str


class GoogleBody(BaseModel):
    credential: str


class ChangePasswordBody(BaseModel):
    old_password: str
    new_password: str


def _manager_public(m: dict) -> dict:
    return {"id": m["id"], "name": m.get("name"), "firm": m.get("firm"), "email": m.get("email")}


@router.post("/login")
async def login(body: LoginBody):
    if body.role == "admin":
        if not hmac.compare_digest(body.password, settings.admin_password):
            raise HTTPException(401, "wrong password")
        return {"data": {"token": auth.make_token({"role": "admin"}), "role": "admin"}}

    if body.role == "manager":
        if not body.email:
            raise HTTPException(400, "email required")
        managers = await get_store().list_managers()
        email = body.email.strip().lower()
        m = next((x for x in managers if (x.get("email") or "").strip().lower() == email), None)
        if not m or not m.get("password_hash") or not auth.verify_password(body.password, m["password_hash"]):
            raise HTTPException(401, "wrong email or password")
        if m.get("status") and m["status"] != "ACTIVE":
            raise HTTPException(403, "account disabled")
        token = auth.make_token({"role": "manager", "manager_id": m["id"]})
        return {"data": {"token": token, "role": "manager", "manager": _manager_public(m)}}

    raise HTTPException(400, "unknown role")


def _member_public(m: dict | None) -> dict | None:
    if not m:
        return None
    return {k: m.get(k) for k in ("id", "email", "name", "picture", "role")}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


@router.get("/config")
async def auth_config():
    return {"data": {"google_client_id": settings.google_client_id.strip() or None,
                     "ai": bool(settings.gemini_api_key.strip())}}


async def _session_for(m: dict) -> dict:
    """Token + identity payload for a member, by their current role."""
    store = get_store()
    if m.get("status") == "DISABLED":
        raise HTTPException(403, "your access has been turned off; contact the admin")
    role = m.get("role") or "investor"
    if role == "admin":
        tok = auth.make_token({"role": "admin", "member_id": m["id"]})
        return {"token": tok, "role": "admin", "member": _member_public(m)}
    if role == "manager":
        mgr = await store.get_manager(m.get("manager_id")) if m.get("manager_id") else None
        if not mgr:
            raise HTTPException(403, "manager account is not linked yet; contact the admin")
        if mgr.get("status") and mgr["status"] != "ACTIVE":
            raise HTTPException(403, "account disabled")
        tok = auth.make_token({"role": "manager", "manager_id": mgr["id"], "member_id": m["id"]})
        return {"token": tok, "role": "manager", "manager": _manager_public(mgr), "member": _member_public(m)}
    client = await store.get_client(m.get("client_id")) if m.get("client_id") else None
    if not client:  # first sign-in, or their book was deleted: give them a fresh empty book
        client = await store.create_client({
            "name": m.get("name") or m["email"], "email": m["email"], "client_code": None,
            "portfolio_manager_id": None, "member_id": m["id"], "self_serve": True,
            "status": "ACTIVE", "onboarded_at": _now(), "created_at": _now(),
        })
        m = await store.update_member(m["id"], {"client_id": client["id"]}) or m
    tok = auth.make_token({"role": "investor", "client_id": client["id"], "member_id": m["id"]})
    return {"token": tok, "role": "investor", "member": _member_public(m),
            "client": {"id": client["id"], "name": client.get("name")}}


@router.post("/google")
async def google_login(body: GoogleBody):
    """Sign in, or sign up on first visit. New people get the investor role and their own
    empty book. An email that already belongs to a manager links to that manager; an email
    in ADMIN_EMAILS becomes super admin."""
    claims = await run_in_threadpool(auth.verify_google_credential, body.credential)
    store = get_store()
    email = claims["email"].strip().lower()
    profile = {"email": email, "name": claims.get("name") or email,
               "picture": claims.get("picture"), "google_sub": claims["sub"], "last_login_at": _now()}
    m = await store.find_member(claims["sub"], email)
    if m:
        m = await store.update_member(m["id"], profile) or m
    else:
        role, manager_id = "investor", None
        if email in auth.admin_emails():
            role = "admin"
        else:
            mgr = next((x for x in await store.list_managers()
                        if (x.get("email") or "").strip().lower() == email), None)
            if mgr:
                role, manager_id = "manager", mgr["id"]
        m = await store.create_member({**profile, "role": role, "manager_id": manager_id,
                                       "client_id": None, "status": "ACTIVE", "created_at": _now()})
    return {"data": await _session_for(m)}


@router.get("/me")
async def me(ident: auth.Identity = Depends(auth.get_identity)):
    store = get_store()
    member = _member_public(await store.get_member(ident.member_id)) if ident.member_id else None
    if ident.role == "admin":
        return {"data": {"role": "admin", "member": member}}
    if ident.role == "investor":
        c = await store.get_client(ident.client_id) if ident.client_id else None
        if not c:
            raise HTTPException(401, "session invalid")
        return {"data": {"role": "investor", "member": member,
                         "client": {"id": c["id"], "name": c.get("name")}}}
    m = await get_store().get_manager(ident.manager_id)
    if not m:
        raise HTTPException(401, "session invalid")
    return {"data": {"role": "manager", "manager": _manager_public(m), "member": member}}


@router.post("/change-password")
async def change_password(body: ChangePasswordBody,
                          ident: auth.Identity = Depends(auth.get_identity)):
    if ident.role != "manager":
        raise HTTPException(400, "the admin password is set via ADMIN_PASSWORD in the server env")
    if len(body.new_password) < 6:
        raise HTTPException(400, "new password must be at least 6 characters")
    store = get_store()
    m = await store.get_manager(ident.manager_id)
    if not m or not m.get("password_hash") or not auth.verify_password(body.old_password, m["password_hash"]):
        raise HTTPException(403, "current password is wrong")
    await store.update_manager(ident.manager_id, {"password_hash": auth.hash_password(body.new_password)})
    return {"data": {"ok": True}}
