# 0011. Clients sign in with Google and open only their own book (v1)

* **Status**: Accepted (project owner, 22 Dec 2026)
* **Date**: 2026-12-22
* **Deciders**: Project Owner
* **Amends**: ADR-0010 (sign-in and access); AGENTS.md §1 (v1 freeze: the owner builds new features in v1)

## Context

The app has three kinds of user: Super Admin, manager, client. The first two worked. A client who signed in with Google always got a new empty book, even when a manager already kept a book for them.

## Decision

1. **One Gmail opens one book.** At sign-in (`services/client_login.py: book_for`) the order is:

   ```text
   Google ID token verified → member (role investor)
     1. a client whose login_email_key equals this Gmail  → the manager's book for them
     2. else the person's own self-serve book             → theirs, no manager
     3. else a new empty self-serve book                  → upload-first screen
   ```

2. **Data.** No migration; every field is optional.

   | Where | Field | Meaning |
   |---|---|---|
   | client | `login_email` | the Gmail as the manager typed it, lower case |
   | client | `login_email_key` | normalised: Gmail dots, capitals and `+suffix` ignored. Unique partial index |
   | client | `login_last_at` | the client's last sign-in; cleared when the Gmail changes |
   | client | `self_serve`, `member_id` | the person made this book themselves (ADR-0010) |
   | member | `client_id` | the book they open now |
   | member | `own_client_id` | their self-serve book, kept while a manager's book is linked |

   The older free-text `email` on a client is contact detail and **never** grants access.

3. **Managers add, change and remove the Gmail** in Add client and Edit client. It is refused when it is not an email (422), or when it belongs to another client, to a manager or admin, or to a person who already has their own book with trades (409). In the last case the Super Admin assigns that book to the manager instead.

4. **Changing or removing a Gmail ends access at once.** The session token names a book. Every request compares it with the member's current `client_id`, and a mismatch is a 401. The same happens when the client is deleted. Marking a client INACTIVE does **not** end sign-in; removing the Gmail does.

5. **Rights on a book.** "Managed" means a client without `self_serve`.

   | | Super Admin | Manager | Managed client | Self-serve client |
   |---|---|---|---|---|
   | Which books | all | own clients | own book only | own book only |
   | View everything, manager's trade notes included | yes | yes | yes | yes |
   | Ask Katha, voice | yes | yes | yes, cannot save notes | yes |
   | Upload a tradebook | yes | yes | own account only | yes |
   | Edit, tag, delete, corporate actions, watchlist changes | yes | yes | no | yes |
   | Broker connection | yes | yes | no | yes |
   | Set the login Gmail | yes | yes | no | no |

   The rule sits in one place, `require_client_access`. For a managed client it is an **allow-list** (GET except `/broker/…`, `POST …/tradebooks`, `POST …/ai/*`), so a new write endpoint is closed to them until someone adds it. The screens hide what the server refuses; the server is the control.

   A self-serve book the Super Admin assigns to a manager keeps `self_serve`, so its owner can still edit it.

6. **A client's upload must be their own tradebook.** The file's account must match the book's broker code. A managed book with no code yet accepts the file only if the holder's name matches the client's name. Errors shown to a client never name another client.

7. **Screens.** `client.managed` is sent only in the client's own session (`/auth/me` and sign-in): `true` managed, `false` self-serve, absent when a manager or admin is viewing. An empty book shows one thing, the upload box, and requests nothing else. The manager's client list shows the Gmail and the last sign-in.

8. **Speed.** Sign-in is one indexed lookup. A client's GET costs no extra database read. Clients are indexed on `id` and `portfolio_manager_id`; trade counts are read together, not one by one. `GET …/trades?limit=0` returns only the total and the date span, so the page no longer downloads the whole ledger for that. Saving a Gmail refreshes one row, not the whole manager book.

## Consequences

* A manager who types the wrong Gmail gives that person the client's book until it is corrected. The list shows the Gmail and last sign-in so this is visible.
* Only Google accounts can sign in as clients.
* A self-serve client without a manager gets no watchlist emails: alerts go to the manager's address.
* v2 must carry `login_email`, `login_email_key` and `own_client_id`.

## Tests

`backend/tests/test_client_login.py`: matching, refusals, immediate sign-out, the rights table and the upload guards.
