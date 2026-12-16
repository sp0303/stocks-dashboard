"""Katha AI on Gemini: narration and portfolio chat over figures the engine already computed.

The model is never a source of numbers. Chat answers come from tool calls that return the
same figures the dashboard shows (R5); only figures go to Gemini, never the client's name,
code or email. Ratios stay decimals in tool output (R12) and the prompt tells the model to
show them as percentages. Plain REST through httpx, no extra dependency.
"""
from __future__ import annotations

import json
import logging
from typing import Any, Awaitable, Callable

import httpx

from app.config import settings

log = logging.getLogger(__name__)
API = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
MAX_TOOL_ROUNDS = 4

CHAT_SYSTEM = (
    "You are Katha AI, the analyst inside an Indian equity portfolio app. Answer questions about "
    "the user's own portfolio using ONLY the tools; call a tool before stating any figure and never "
    "invent or estimate numbers. Units: fields whose name ends in _pct, and pct, win_rate and "
    "unrealized_pct, are already percentages (24.4 = 24.4%); every other ratio (total_return, cagr, xirr, "
    "volatility, max_drawdown, alpha, monthly return) is a decimal (0.271 = 27.1%). Capital deployed is "
    "peak_capital; current invested is current_invested. Money is in Indian rupees (use ₹ and lakh/crore where natural). CAGR is null "
    "under a year; say so instead of guessing. Explain what drove results in plain language. "
    "Never give buy, sell or hold advice, price targets or tips; if asked, say you can explain the "
    "portfolio but cannot advise. Plain text, no markdown tables or headers, at most 150 words. "
    "If the tools have no data, say the user needs to upload a tradebook first. Every number you state "
    "must appear in a tool result (rounding and ₹ lakh/crore are fine); never add, average or estimate. "
    "If the tools do not contain the answer, reply exactly: I don't have that in your portfolio data. "
    "Never use outside knowledge (company news, fundamentals, market views, forecasts) and decline "
    "questions unrelated to this portfolio in one sentence."
)


def _gen(max_tokens: int, temperature: float) -> dict:
    """Gemini 3 models are tuned for the default temperature (lower can loop on tool calls), and
    thinking is kept low: it counts against the daily token budget."""
    if settings.gemini_model.startswith("gemini-3"):
        return {"maxOutputTokens": max_tokens, "thinkingConfig": {"thinkingLevel": "low"}}
    return {"maxOutputTokens": max_tokens, "temperature": temperature}


def _tokens(resp: dict) -> int:
    try:
        return int((resp.get("usageMetadata") or {}).get("totalTokenCount") or 0)
    except (TypeError, ValueError):
        return 0


def enabled() -> bool:
    return bool(settings.gemini_api_key.strip())


async def _post(payload: dict) -> dict:
    url = API.format(model=settings.gemini_model)
    async with httpx.AsyncClient(timeout=45) as c:
        r = await c.post(url, json=payload, headers={"x-goog-api-key": settings.gemini_api_key.strip()})
    if r.status_code == 429:
        raise RuntimeError("rate_limited")
    if r.status_code >= 400:
        # Never log the request (it carries portfolio figures) or the key; status + short reason only.
        log.warning("gemini error %s: %s", r.status_code, r.text[:200])
        raise RuntimeError("ai_error")
    return r.json()


def _parts(resp: dict) -> list[dict]:
    try:
        return resp["candidates"][0]["content"]["parts"] or []
    except (KeyError, IndexError, TypeError):
        return []


async def generate_text(system: str, user: str) -> str | None:
    """One-shot text generation (summaries). None if disabled or on any failure."""
    if not enabled():
        return None
    try:
        resp = await _post({
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": [{"role": "user", "parts": [{"text": user}]}],
            "generationConfig": _gen(600, 0.4),
        })
    except Exception:  # noqa: BLE001 - callers fall back to deterministic text
        return None
    text = "".join(p.get("text", "") for p in _parts(resp)).strip()
    return text or None


Tool = tuple[dict, Callable[[dict], Awaitable[Any]]]


async def chat(history: list[dict], tools: list[Tool], system: str = CHAT_SYSTEM) -> dict:
    """history: [{role:'user'|'assistant', text}], ending on a user turn.
    Returns {text, looked_up:[tool names], tokens}. Raises RuntimeError('rate_limited'|'ai_error')."""
    contents = [{"role": "model" if h["role"] == "assistant" else "user",
                 "parts": [{"text": str(h["text"])[:2000]}]} for h in history[-12:]]
    decls = [t[0] for t in tools]
    runners = {t[0]["name"]: t[1] for t in tools}
    looked: list[str] = []
    tokens = 0
    for _ in range(MAX_TOOL_ROUNDS + 1):
        resp = await _post({
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": contents,
            "tools": [{"functionDeclarations": decls}],
            "generationConfig": _gen(2048, 0.3),
        })
        tokens += _tokens(resp)
        parts = _parts(resp)
        calls = [p["functionCall"] for p in parts if "functionCall" in p]
        if not calls:
            text = "".join(p.get("text", "") for p in parts).strip()
            return {"text": text or "I couldn't find an answer to that.", "looked_up": looked, "tokens": tokens}
        contents.append({"role": "model", "parts": parts})
        results = []
        for call in calls:
            name, args = call.get("name"), call.get("args") or {}
            run = runners.get(name)
            try:
                out = await run(args) if run else {"error": "unknown tool"}
            except Exception as e:  # noqa: BLE001 - surface to the model, not the user
                out = {"error": str(getattr(e, "detail", "") or "no data")}
            if name not in looked:
                looked.append(name)
            results.append({"functionResponse": {"name": name, "response": {"result": json.loads(json.dumps(out, default=str))}}})
        contents.append({"role": "user", "parts": results})
    return {"text": "That needed too many lookups; try a narrower question.", "looked_up": looked, "tokens": tokens}
