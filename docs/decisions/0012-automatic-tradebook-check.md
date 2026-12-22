# 0012. Automatic tradebook check, with an AI review of every row (v1)

- **Status:** Accepted (project owner, 22 Dec 2026)
- **Date:** 22 Dec 2026
- **Deciders:** Project owner
- **Amends:** ADR-0010 (the model now reads tradebook rows; everything else there stands)

## Context

The owner asked that after every upload the whole tradebook and every dashboard figure be validated
with the AI already in use, for all tradebooks, and that trades carry flags such as intraday or IPO.
A language model is unreliable at arithmetic, and ADR-0010 says it never computes numbers.

## Decision

`services/book_check.py` checks a book in three layers, in this order of trust:

1. **Second calculation.** Every headline figure is worked out again from the raw trades by separate
   code that does not call the engine. A difference is shown on the page and logged.
2. **Rule flags.** Intraday, sold without a buy, likely IPO, bought on listing day, split or bonus,
   split missing, futures and options, possible duplicate, unusual price, wrong row, no live price,
   added by hand.
3. **AI review.** Gemini reads every row with its flags and may add a remark with one of five codes.
   A remark is dropped if it quotes a number it was not sent, names a row that does not exist, or
   reads like buy or sell advice.

- It runs in the background after an upload, an edit or a delete. Books without a current check are
  queued at startup and when opened. One book is checked at a time.
- The check never changes a trade or a figure.
- Sent to Gemini: date, symbol, side, quantity, price, exchange, series, segment, flags and the
  figures. Never sent: names, client codes, emails, order or trade ids.
- Its token limit is `ai_daily_tokens_check` per book per day, separate from chat.

## Consequences

- If Gemini is off, busy or over the limit, layers 1 and 2 still run and the page says so.
- The two calculations share the same prices and corporate actions, so a wrong price or a split
  missing at the source is caught only by the price flags.
- A change to a metric rule must be made in both the engine and `recalculate`.
