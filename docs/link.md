# dori link — sealed request channel and `dori exec`

This document covers the sealed (end-to-end encrypted) channel that rides the pair link:
pair-time key exchange, the `POST /exec` wire format, the command allowlist, replay handling,
and the boundary to the gateway.

It follows the **pairbridge #5/#6** contract shape (`SealedMessage { v, counter, nonce,
ciphertext }`, a P-256 public `deviceKey`, an `e2eeSalt`, ECDH -> HKDF-SHA256 -> AES-256-GCM,
and the lexicographically smaller device id as side A). The code is dori's own small module,
`src/link-seal.ts`; pairbridge is not a dependency. The HKDF `info` and AEAD additional data
are the pairbridge JSON arrays byte for byte, so the two implementations can interoperate when
they are given the same session id, salt and keys.

The TLS fingerprint pinning from [dori-link.md](dori-link.md) stays the outer layer. The sealed
channel is the inner layer: the HTTP body is ciphertext, and the bearer token alone cannot
forge a command.

## Commands

```bash
# On the agent machine: print a one-use code, the TLS fingerprint and the LAN address.
dori link

# On the new machine: compare the fingerprint, enter the code, and exchange keys.
dori link 192.168.0.12:7799
dori link 192.168.0.12:7799 --fingerprint ab:cd:… --code 3F7K-92QD --name box2

# Run a whitelisted command on the paired device and exit with its code.
dori exec box2 -- dori status
dori exec box2 --cwd /srv/app -- dori status

# The SEAL column shows whether the pair stored both key halves and the last reply counter.
dori devices
```

## Pairing keys

Each side generates a static P-256 key pair at pair time and keeps the private half:

| Field | Where | Meaning |
|---|---|---|
| `deviceKey` | `devices.json`, `agent-tokens.json` | The peer's public P-256 JWK: `kty: "EC"`, `crv: "P-256"`, `x`, `y` (unpadded base64url, 32 bytes each). |
| `devicePrivateKey` | `devices.json` (client, 0600) | This client's own private JWK, including `d`. It never leaves the client. |
| `privateKey` | `state/agent-e2ee.json` (agent, 0600) | The agent's own private JWK. |
| `e2eeSalt` | `devices.json`, `agent-tokens.json` | 32 random bytes, unpadded base64url (43 characters), chosen by the client at pair time. |

A **device id** is the unpadded base64url SHA-256 of the RFC 7638 canonical public JWK
(`{"crv":"P-256","kty":"EC","x":"…","y":"…"}`), the same fingerprint pairbridge uses. Both
sides compute both ids from the public keys, so no id is sent on the wire. Side A is the
lexicographically smaller id, side B the other; the ordering is part of the key schedule.

Pair request (`POST /pair`, over pinned TLS):

```json
{
  "code": "3F7K92QD",
  "name": "laptop",
  "deviceKey": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" },
  "e2eeSalt": "…43 characters…"
}
```

Pair response:

```json
{
  "token": "…",
  "name": "laptop",
  "host": "box2",
  "fingerprint": "ab:cd:…",
  "deviceKey": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" },
  "e2eeSalt": "…the same salt…"
}
```

Both sides fail closed:

- The agent validates `deviceKey` and `e2eeSalt` **before** consuming the one-use code. A pair
  without either answers `400` and leaves the code usable.
- The client refuses a response without a public P-256 `deviceKey`, or with a different
  `e2eeSalt`, and saves no device. An old agent that does not echo the fields cannot be paired
  with this client.
- A stored device or token from an older build (no `deviceKey` / `e2eeSalt`) still parses, but
  `/exec` refuses it with `403` and `dori exec` says "pair it again". `/status` keeps working.

## Key schedule

1. ECDH over P-256 between the two static `deviceKey` halves; the shared secret is the 32-byte
   x-coordinate.
2. HKDF-SHA256 with `salt = base64url_decode(e2eeSalt)` and
   `info = UTF-8(JSON.stringify(["pairbridge-e2ee-v1", "key", sessionId, senderId, recipientId]))`
   into a 32-byte AES-256-GCM key.
3. `sessionId = "dori-link-v1:<A>:<B>"`, where A and B are the two device ids in lexicographic
   order.
4. Two directional keys: `send` uses `(local, peer)`, `receive` uses `(peer, local)`. A message
   cannot be reflected back to its sender.
5. AES-256-GCM with a fresh 12-byte nonce per message and a 128-bit tag. The additional
   authenticated data is
   `UTF-8(JSON.stringify(["pairbridge-e2ee-v1", "message", sessionId, 1, senderId, recipientId, counter]))`.
   The session id, both device ids and the counter are authenticated.

There is no X3DH, no Double Ratchet, and no forward secrecy in this slice. Re-pairing generates
a new client key and a new salt, so the old keys no longer decrypt new traffic. If the agent
loses `state/agent-e2ee.json`, its existing pairs can no longer derive the session and must be
paired again; `/status` keeps working.

## `/exec` wire format

The request is a sealed message:

```
POST /exec
Authorization: Bearer <pairing token>
Content-Type: application/json

{ "v": 1, "counter": 1, "nonce": "…16 base64url chars…", "ciphertext": "…base64url…" }
```

The sealed plaintext is a JSON object:

```json
{ "id": "…random request id…", "command": "dori", "argv": ["status"], "cwd": "/srv/app" }
```

`id` is a random 16-byte base64url string chosen by the client. `cwd` is optional and must be an
absolute path on the agent. The command and argv are never sent in plaintext: the HTTP body is
only the sealed message, and the only other credential is the bearer token.

The reply is another sealed message, sealed with the agent's directional key. Its plaintext is
either a result:

```json
{ "id": "…the same id…", "exitCode": 0, "stdout": "…", "stderr": "…" }
```

or a refusal that could be produced after the request was authenticated:

```json
{ "id": "…the same id…", "error": "command not allowed: rm" }
```

The client rejects a reply whose `id` does not match, whose counter is not greater than the last
accepted reply counter, or whose authentication tag fails.

### Counters and replay

Each sender has its own strictly increasing counter, starting at 1:

- The client stores `sendCounter` (last request counter it sent) and `replyCounter` (last reply
  counter it accepted) in `devices.json`.
- The agent stores `lastCounter` (last request counter it accepted) and `replyCounter` (last
  reply counter it sent) in `agent-tokens.json`.
- A request whose counter is not greater than `lastCounter` is refused with `409` **before**
  decryption, so a replay cannot spend CPU or burn a valid counter.
- The agent advances `lastCounter` only after the message authenticates, so a tampered message
  cannot consume a future counter.
- The counters survive an agent restart because they are in `agent-tokens.json`.
- Pair issuance and `/exec` handling share a per-home lock, so a re-pair cannot race an
exec's counter update.
- The client's counters live in `devices.json`; run one `dori exec` per device at a time. Two
concurrent client processes would race the send counter, and one request would be refused as
stale.

### Refusal matrix

Plain 4xx bodies exist only where there is no trusted key or the failure must happen before
decryption. Everything that can be said after authentication is sealed.

| Condition | HTTP | Body | Sealed? |
|---|---|---|---|
| Missing or unknown bearer token | `401` | `{"error":"unauthorized"}` | no |
| Token valid, but the device record has no `deviceKey`/`e2eeSalt` | `403` | `{"error":"device has no E2EE key: pair it again"}` | no |
| Agent has no `state/agent-e2ee.json` | `403` | `{"error":"agent has no E2EE key: pair a device first"}` | no |
| Body is not a well-formed `SealedMessage` | `400` | `{"error":"the sealed message must be …"}` | no |
| Counter is not greater than the last seen | `409` | `{"error":"replay: counter N is not greater than the last seen M"}` | no |
| Wrong key, wrong direction, wrong session, tampered bytes | `403` | `{"error":"sealed message failed authentication: …"}` | no |
| Sealed plaintext is not JSON | `400` | `{"error":"the sealed request is not JSON"}` | no |
| Request shape is invalid and carries no usable `id` | `400` | `{"error":"exec request.…"}` | no |
| Request shape is invalid but carries an `id` | `200` | `{"id":…,"error":…}` | yes |
| Command is not in the allowlist | `200` | `{"id":…,"error":"command not allowed: …"}` | yes |
| Allowlist file is malformed | `200` | `{"id":…,"error":"…link-exec.json: …"}` | yes |
| Command ran | `200` | `{"id":…,"exitCode":N,"stdout":…,"stderr":…}` | yes |
| Unexpected server error | `500` | `{"error":"internal"}` | no |

A replay or an authentication failure is refused **before** decryption: a sealed refusal would
require decrypting the very message that was refused. Those two are therefore plain 4xx protocol
answers. Every failure that can be named after a successful open (request shape, allowlist,
execution) is sealed.

## Command allowlist

The agent reads `$DORI_HOME/config/link-exec.json` on every `/exec`; a missing file uses the
default, which allows only the dori binary:

```json
{ "allow": [{ "command": "dori" }] }
```

A bare string is shorthand for `{ "command": "…" }`. `prefix` restricts the argv start, so an
allowlisted interpreter can be limited to one script:

```json
{
  "allow": [
    { "command": "dori" },
    { "command": "bun", "prefix": ["/srv/tools/check.ts"] },
    { "command": "/usr/local/bin/rg", "prefix": [] }
  ]
}
```

- The requested command and the entry command are resolved with `PATH` (or used as an absolute
  path) and compared, so `dori` and `/usr/local/bin/dori` name the same binary.
- `prefix` is compared element by element against the start of `argv`; a different prefix is
  not a match.
- The process is spawned without a shell, with the exact argv, `stdin` ignored, a 120-second
  timeout, and output capped at 1 MiB per stream. On Windows it is spawned hidden.
- A malformed allowlist is a sealed refusal; it never falls back to "allow everything".
- The agent's environment is inherited. Do not put secrets in the agent environment if the
  allowlist includes commands you would not trust with them.

## Files

| What | Where |
|---|---|
| Client's peer public key, salt, own private key, counters | `$DORI_HOME/config/devices.json` (0600) |
| Agent's own key pair | `$DORI_HOME/state/agent-e2ee.json` (0600) |
| Per-device public key, salt, counters | `$DORI_HOME/state/agent-tokens.json` (0600) |
| Allowlist | `$DORI_HOME/config/link-exec.json` |

`devices.json` and `agent-tokens.json` are secrets. Do not commit them.

## Boundary

This slice is transport only. **Delivery, queueing, retries and the ledger stay in the
gateway**, not here: `/exec` is one request and one reply over an already-paired link. There is
no offline queue, no delivery receipt, no retry and no ledger in dori's link channel. `dori
remote` (ssh) is still present for the existing remote-lane path; the pair link does not replace
it in this slice.

Out of scope: X3DH, Double Ratchet, forward secrecy, GOAT adoption, remote session start, and
mDNS discovery.
