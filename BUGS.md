# Harmony - Known Issues

Open defects and documented limitations of the Harmony codebase, security findings included: what an
operator should know before running an instance.

Every entry was checked against the tree for 1.9.8 (November 2026). Fixed entries are removed; the
CHANGELOG and git history record each fix. IDs are stable and never reused.

Report security issues through the process in SECURITY.md, not here.

---

## Open defects

### L21 - Apps before 1.9.9 can show a DM participant in a call as someone else

Since 1.9.9 the server records who is in a direct-message call: `dm_call_participants`, written only
by `join_dm_call`, `heartbeat_dm_call` and `leave_dm_call` as the caller's own profile, swept 60 s
after a member's last heartbeat, with each change broadcast as `call-membership` on
`dm-call:<conversation>`. 1.9.9 clients read nothing else. Apps before 1.9.9 still read membership
from Realtime presence on that channel, whose key the client chooses, and 1.9.9 clients still track
presence there for them, so `can_track_on_topic` still admits `dm-call:`. To such an app, a
participant of the conversation can therefore appear as another participant in the call. Presence
decides nothing else: rings stop only on answers the database names (`send_signal`), call signals
carry a database-set sender, and only participants of that conversation can do this.

1.9.9 clients count a member without a row only when the database named it as a ring's caller or
an answer's sender, and only while its presence key stays (or 30 s after that ring or answer until
it shows), so an older app's member is listed. A participant tracking presence under such a member's
key keeps it listed after it has gone, until its leave signal; it cannot list anyone the database
never named.

Presence tracking on `dm-call:` is dropped in the release after 1.9.9, and `can_track_on_topic`
stops admitting it (`ROADMAP.md`, Next).

---

## Documented limitations

Design-level gaps that ship knowingly. Each has a planned replacement in `ROADMAP.md` under v2.0.

### H11 - Megolm signing keys come from the server

Encrypted conversations take each sender's Ed25519 signing key from the database
(`src/services/encryption/`). The client pins the first key it sees per sender and device (trust on
first use); when the key changes, it raises `harmony-identity-changed` as an advisory and accepts the new
key. A server, or whoever controls its database, can substitute a sender's key and sign messages in
that sender's name. There is no verification ceremony between people.

Megolm stops being Harmony's main encryption in v2: MLS (RFC 9420) credentials bind each member's
signing key, and key changes are revisited there rather than on Megolm.

### M6 - Replayed Megolm messages are caught per device

A server can store one encrypted message twice; both copies decrypt and verify, since the sender's
signature does not cover the message's row. Each device records which message held each session
index and marks a later copy **Repeated**, content shown. The record lives on that device: a new
device, or one restored from a key backup, does not recognise copies stored before it saw the
original. MLS in v2 rejects replays by itself, since each message key is deleted after one use.

### M36 - ActivityPub private keys are stored in plain text

`user_private_keys.private_key` holds each local actor's RSA private key as PEM, readable by the
service role only (row-level security). Every database dump and backup therefore carries every local
account's signing key; anyone holding a backup can sign activities as those accounts. Mastodon stores
`accounts.private_key` the same way.

Planned for v2: envelope encryption under an instance key generated on upgrade and kept outside the
database.

---

## Performance notes

Patterns from the full performance audit that are still present. They are costs, not defects.

- **P-α** - array linear scans on hot reactive paths (post-interaction realtime, notifications, voice
  users, autosuggest).
- **P-β** - per-render content pipeline (regex compile, DOMPurify, `JSON.parse`, date format) in
  `useContentRenderer`, `markdownParser`, `MessageDisplay`, `ProviderEmbedSwitch`.
- **P-γ** - long-lived `setInterval` polling: the bot gateway reads new messages every 1 s and edits,
  reactions, members and moderation every 2 s (`bot-gateway/src/gateway/EventDispatcher.ts`).
  `NOTIFY` or Realtime would replace it.
- **P-δ** - sequential `await` in loops where `IN(...)` or `Promise.all` would batch (federated mention
  resolution, follower inbox collection, Megolm session sharing).
- **P-ε** - Maps without bounds in long-running services (fediverse embed cache, federation L1 cache
  promotion).
- **P-ζ** - per-request signer and public-key parse on the federation hot path; outbound delivery
  without `https.Agent({ keepAlive: true })`.
- **P-η** - main-thread crypto: Megolm signature verification per decrypt, HRTF panners, 100k PBKDF2
  iterations on weak devices.
