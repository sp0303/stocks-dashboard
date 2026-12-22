"""Super-admin routes: managers and members (Google sign-ins)."""
from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app.config import settings
from app.models.schemas import ManagerCreate, ManagerUpdate
from app.services import auth
from app.store import get_store

# Every Super Admin route requires the admin session.
router = APIRouter(prefix="/api/admin", tags=["admin"], dependencies=[Depends(auth.require_admin)])


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


@router.get("/managers")
async def list_managers():
    store = get_store()
    managers = await store.list_managers()
    for m in managers:
        clients = await store.list_clients(m["id"])
        m["client_count"] = len(clients)
        m.pop("password_hash", None)          # never expose the hash to the client
    return {"data": managers}


@router.post("/managers")
async def create_manager(body: ManagerCreate):
    store = get_store()
    if not (body.email or "").strip():
        raise HTTPException(400, "email is required — managers log in with email + password")
    email = body.email.strip().lower()
    if any((m.get("email") or "").strip().lower() == email for m in await store.list_managers()):
        raise HTTPException(409, "a manager with this email already exists")
    doc = {
        **body.model_dump(),
        "email": body.email.strip(),
        "status": "ACTIVE",
        "created_at": _now(),
        # Default password (settings.default_manager_password); the manager changes it later.
        "password_hash": auth.hash_password(settings.default_manager_password),
    }
    return {"data": await store.create_manager(doc)}


@router.patch("/managers/{manager_id}")
async def update_manager(manager_id: str, body: ManagerUpdate):
    store = get_store()
    patch = {k: v for k, v in body.model_dump().items() if v is not None}
    updated = await store.update_manager(manager_id, patch)
    if not updated:
        raise HTTPException(404, "manager not found")
    return {"data": updated}


@router.delete("/managers/{manager_id}")
async def delete_manager(manager_id: str):
    store = get_store()
    if not await store.get_manager(manager_id):
        raise HTTPException(404, "manager not found")
    clients = await store.list_clients(manager_id)
    if clients:
        raise HTTPException(
            409, f"manager still has {len(clients)} client(s); reassign or delete them first"
        )
    await store.delete_manager(manager_id)
    return {"data": {"deleted": manager_id}}


@router.get("/overview")
async def platform_overview():
    """Super-admin landing summary — one glance tells you the platform state."""
    store = get_store()
    managers = await store.list_managers()
    clients = await store.list_clients()
    total_trades = 0
    for c in clients:
        total_trades += await store.count_trades(c["id"])
    return {
        "data": {
            "managers": len(managers),
            "clients": len(clients),
            "total_trades": total_trades,
            "active_managers": sum(1 for m in managers if m.get("status") == "ACTIVE"),
        }
    }


# ── Members (Google sign-ins): role, access and manager mapping ───
class MemberPatch(BaseModel):
    role: str | None = None             # investor | manager | admin
    status: str | None = None           # ACTIVE | DISABLED
    manager_id: str | None = None       # investor: the manager who looks after their book
    unassign: bool = False              # investor: clear the manager


@router.get("/members")
async def list_members():
    store = get_store()
    managers = {m["id"]: m for m in await store.list_managers()}
    out = []
    for m in await store.list_members():
        c = await store.get_client(m["client_id"]) if m.get("client_id") else None
        assigned = (c or {}).get("portfolio_manager_id")
        out.append({
            **{k: m.get(k) for k in ("id", "email", "name", "picture", "role", "status",
                                     "created_at", "last_login_at", "manager_id", "client_id")},
            "trade_count": await store.count_trades(c["id"]) if c else 0,
            "assigned_manager_id": assigned,
            "assigned_manager_name": (managers.get(assigned) or {}).get("name"),
        })
    out.sort(key=lambda r: r.get("created_at") or "", reverse=True)
    return {"data": out}


@router.patch("/members/{member_id}")
async def update_member(member_id: str, body: MemberPatch, ident: auth.Identity = Depends(auth.require_admin)):
    store = get_store()
    m = await store.get_member(member_id)
    if not m:
        raise HTTPException(404, "member not found")
    if ident.member_id == member_id and (body.status == "DISABLED" or (body.role and body.role != "admin")):
        raise HTTPException(400, "you cannot remove your own admin access")
    patch: dict = {}
    if body.status is not None:
        if body.status not in ("ACTIVE", "DISABLED"):
            raise HTTPException(400, "status must be ACTIVE or DISABLED")
        patch["status"] = body.status
    if body.role is not None:
        if body.role not in auth.ROLES:
            raise HTTPException(400, "role must be investor, manager or admin")
        patch["role"] = body.role
        if body.role == "manager" and not m.get("manager_id"):
            existing = next((x for x in await store.list_managers()
                             if (x.get("email") or "").strip().lower() == m["email"]), None)
            mgr = existing or await store.create_manager({
                "name": m.get("name") or m["email"], "email": m["email"], "firm": None,
                "status": "ACTIVE", "created_at": _now(), "password_hash": None,
            })
            patch["manager_id"] = mgr["id"]
    if body.manager_id is not None or body.unassign:
        if not m.get("client_id"):
            raise HTTPException(400, "this member has no portfolio yet (they must sign in once)")
        if body.unassign and not (await store.get_client(m["client_id"]) or {}).get("self_serve"):
            raise HTTPException(409, "this person signs in to a manager's client. To end that, the "
                                     "manager removes the Gmail from the client.")
        if body.manager_id and not await store.get_manager(body.manager_id):
            raise HTTPException(404, "manager not found")
        await store.update_client(m["client_id"], {"portfolio_manager_id": None if body.unassign else body.manager_id})
    if patch:
        m = await store.update_member(member_id, patch) or m
    return {"data": {k: m.get(k) for k in ("id", "email", "role", "status", "manager_id", "client_id")}}
