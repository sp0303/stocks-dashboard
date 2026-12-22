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

NOTES_RULES = (
    "Trade notes: when the user asks to add, save or record a note or reason for a trade (why it was "
    "bought or sold), call propose_note with the stock, the reason in the user's own words (fix grammar "
    "only, never change the meaning or add reasons), and kind 'bought' for a buying reason, 'sold' for a "
    "selling or exit reason, otherwise 'note'. propose_note does NOT save: the user must press Save on "
    "the card shown under your reply. When it returns awaiting_confirmation, reply in one sentence that "
    "the note is ready and they should press Save to add it. Never say a note was saved. If it returns "
    "ambiguous, need_more or not_found, ask the one question needed (which client or which stock). "
    "For 'why did I/we buy or sell X' questions, call trade_notes and quote the saved notes; if there "
    "are none, say no note is saved for that trade. Quoting a note is allowed even if it has numbers. "
    "Tradebooks: you cannot read files. When the user wants to add or upload a tradebook, tell them to "
    "attach the broker's .xlsx with the paperclip button below; you will check it and show a card, and "
    "nothing is added until they press Save."
)


def note_tool_decls(read_run, propose_run, with_client: bool) -> list:
    """Declarations shared by the client and manager chats (one definition, R5)."""
    client = {"client": {"type": "string", "description": "Client label, e.g. 'Client 3'"}} if with_client else {}
    return [
        ({"name": "trade_notes", "description": "Saved journal notes on trades (why a stock was bought or "
          "sold), optionally for one stock" + (" and/or one client" if with_client else "") + ".",
          "parameters": {"type": "object", "properties": {**client, "symbol": {"type": "string"}}}}, read_run),
        ({"name": "propose_note", "description": "Prepare a note on a trade for the user to confirm. Does not "
          "save; the user presses Save on a card.",
          "parameters": {"type": "object", "properties": {
              **client, "symbol": {"type": "string", "description": "Stock symbol or name"},
              "kind": {"type": "string", "enum": ["bought", "sold", "note"]},
              "text": {"type": "string", "description": "The reason, in the user's words"}},
              "required": ["symbol", "kind", "text"]}}, propose_run),
    ]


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


async def generate_json(system: str, user: str, schema: dict) -> tuple[dict | None, int]:
    """One-shot JSON in the given schema -> (reply or None if unreadable, tokens used). Raises
    RuntimeError like _post, so the caller can tell a busy key from a bad answer."""
    resp = await _post({
        "systemInstruction": {"parts": [{"text": system}]},
        "contents": [{"role": "user", "parts": [{"text": user}]}],
        "generationConfig": {**_gen(8000, 0.1), "responseMimeType": "application/json", "responseSchema": schema},
    })
    text = "".join(p.get("text", "") for p in _parts(resp) if not p.get("thought"))
    try:
        out = json.loads(text)
    except ValueError:
        out = None
    return (out if isinstance(out, dict) else None), _tokens(resp)


Tool = tuple[dict, Callable[[dict], Awaitable[Any]]]


async def run_tool(runners: dict, name: str, args: dict) -> Any:
    """Run one tool call; errors go back to the model, not the user. Result is JSON-safe."""
    run = runners.get(name)
    try:
        out = await run(args or {}) if run else {"error": "unknown tool"}
    except Exception as e:  # noqa: BLE001
        out = {"error": str(getattr(e, "detail", "") or "no data")}
    return json.loads(json.dumps(out, default=str))


# ── Sarey: live voice on the Gemini Live API ───────────────────────────────────
# The server mints a one-use ephemeral token whose setup (model, voice, system prompt, tools) is
# locked, so the browser can talk to Google directly but cannot change what Sarey is told. Tool
# calls arrive in the browser, which runs them through our authenticated /ai/live/tool endpoint.
LIVE_TOKEN_API = "https://generativelanguage.googleapis.com/v1beta/auth_tokens"
LIVE_WS = ("wss://generativelanguage.googleapis.com/ws/"
           "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained")

VOICE_RULES = (
    "\nYou are Sarey, the voice of Katha AI, speaking out loud. Speak naturally and briefly: at most three "
    "short sentences unless asked for a list. Round money to ₹ lakh or crore and say percentages with one "
    "decimal. Never read out symbols, codes or long lists; give the top three and offer more. Reply in the "
    "language the user speaks (English, Hindi or Telugu), keeping stock names as they are. Before stating "
    "any figure, call a tool. If a note card is prepared, say it is on the screen and they should press Save."
)


async def live_session(system: str, decls: list[dict], max_seconds: int = 1800) -> dict:
    """Mint a one-use Live token with a locked setup. Raises RuntimeError like _post."""
    from datetime import datetime, timedelta, timezone

    now = datetime.now(timezone.utc)
    setup = {
        "model": f"models/{settings.gemini_live_model}",
        "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {
            "voiceConfig": {"prebuiltVoiceConfig": {"voiceName": settings.gemini_live_voice}}}},
        "systemInstruction": {"parts": [{"text": system}]},
        "tools": [{"functionDeclarations": decls}],
        "inputAudioTranscription": {}, "outputAudioTranscription": {},
        "contextWindowCompression": {"slidingWindow": {}},
    }
    # The token outlives the session's allowance by a small margin; the browser ends it on time.
    end = now + timedelta(seconds=max_seconds + 30)
    body = {"uses": 1, "expireTime": end.isoformat().replace("+00:00", "Z"),
            "newSessionExpireTime": min(end, now + timedelta(minutes=1)).isoformat().replace("+00:00", "Z"),
            "bidiGenerateContentSetup": setup}
    async with httpx.AsyncClient(timeout=20) as c:
        r = await c.post(LIVE_TOKEN_API, json=body, headers={"x-goog-api-key": settings.gemini_api_key.strip()})
    if r.status_code == 429:
        raise RuntimeError("rate_limited")
    if r.status_code >= 400:
        log.warning("gemini live token error %s: %s", r.status_code, r.text[:200])
        raise RuntimeError("ai_error")
    return {"token": r.json()["name"], "ws_url": LIVE_WS, "model": settings.gemini_live_model,
            "voice": settings.gemini_live_voice}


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
            out = await run_tool(runners, name, args)
            if name not in looked:
                looked.append(name)
            results.append({"functionResponse": {"name": name, "response": {"result": out}}})
        contents.append({"role": "user", "parts": results})
    return {"text": "That needed too many lookups; try a narrower question.", "looked_up": looked, "tokens": tokens}
