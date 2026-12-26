# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.18.0] - 2026-12-26

### Added

- **Quiet hours**: `quiet: { "from": 21, "to": 8 }` in a number's settings, or two fields in the panel. Between those hours only replies and `sendNow` messages go out. The rest wait for the end, still in order and spaced out. A first message that waited for tomorrow's limit used to leave at midnight. The hours follow the server's clock, and the setting starts off

## [1.17.0] - 2026-12-25

### Added

- `GET /guard/phone/:lid` and `client.guard.phoneOf(lid)`: the phone behind a LID, when the guard saw the two together. WuzAPI saves the messages a phone brings when it links under the LID alone, so an app that read them couldn't tell whose they were

## [1.16.1] - 2026-12-24

### Added

- A `down` notice says when somebody closed the session (`session_closed`). The guard doesn't open that one again, so a person has to. It used to read like a lost connection

### Fixed

- One `Id` on two different messages is refused with `id_taken`. In 1.16.0 the second message didn't leave and the answer said `Sent`, for replies and groups. For other messages it was so since the first version

## [1.16.0] - 2026-12-24

### Added

- **Backup number**: when a number is offline, restricted or was never linked, its messages leave from another number you pick. An app with no phone of its own can send
- **The guard brings numbers back**: it reconnects one whose connection dropped, and tells you when one stops, once a day while it is out, and when it is back (`onNumber`)
- **Webhooks from the guard**: `PUT /guard/webhook` posts signed events in one small shape, in order, and tries again for 24 hours. `verifyWebhook` checks them, and `readEvent` turns a raw WuzAPI event into the same shape
- **Login codes**: `POST /guard/codes` and `POST /guard/codes/check`. The guard makes, sends and checks the code
- **Supabase phone sign-in**: `PUT /guard/supabase` gives you the address and the secret for Supabase's Send SMS hook
- **MCP server** at `/guard/mcp`, so an AI agent can use one number, under the same rules
- `GET /guard/number`, `PATCH /guard/number`, `GET /guard/messages` and `DELETE /guard/messages/:id`, with the number's own token
- `GET /guard/media/:id`: the file of a message, for 30 days
- `client.guard`, with a method for each of those routes, and `guardRefusal(error)`, which reads why the guard said no
- `timeout` in the client's config: how many milliseconds to wait for an answer
- Every send answers `queued`, so you know whether it waits
- `--proxy`: each number you add gets a session of its own on your proxy
- `Pairing` knows a restricted number, and passes on how long the phone has used WhatsApp

### Changed

- The guard's refusals have a name in `data.Code`, and `data.RetryAfter` when waiting helps. A send that WuzAPI refused has one too, so an app knows if the message may have arrived

### Fixed

- A body that WuzAPI reads and the guard can't, such as JSON with something after it, is now a 400. It used to skip the queue and the daily limit
- A carousel that WuzAPI couldn't confirm counts as `unknown`, so it is never sent twice
- A user removed with `/preserve-devices` takes its queue along, like one removed with `/full`
- An error while the guard looks at its queues is a line in the log. It used to end the process
- The same `Id` twice is one message for replies and groups too. Only messages to other people had it
- A call without an answer keeps the reason in `cause`, so "nothing is listening" and "it hung up" are not the same error
- A reply to a Brazilian phone registered without the ninth digit now goes to the address WhatsApp knows, like any other message
- An app that asks for its list of chats through the guard gets only its own. WuzAPI answers with everybody's

### Added

- The guard is an MCP server at `/guard/mcp`, so an AI agent can use one number: send, read chats, find people by name, see and cancel what waits, send and check login codes, and set the webhook. What it sends follows the guard's rules
- `client.guard`: one method for each of the guard's own routes. `guardRefusal(error)` says why the guard said no, and how long to wait
- Every send answers `queued`: true when the guard is holding the message
- `Pairing` knows a `restricted` number. It links again only with `recovered: true`, after its owner checks the phone. It also tells the guard the phone's `age`. `WhatsAppNumber` no longer needs `askAge={false}` behind the guard

### Fixed

- `Pairing.unlink()` failed when the phone had already removed the link, so the number could never take another phone. It now finds out whether a phone is still linked, and logs it out if there is one

## [1.15.1] - 2026-12-24

### Fixed

- The guard now covers every `POST /chat/send/*` route except `/chat/send/edit`, closing the bypass on `/chat/send/raw`, `/chat/send/carousel`, and multipart `/chat/send/voice` (and any future send route WuzAPI adds). Multipart voice uploads still pass through for groups, 24-hour replies, and an open turn within the daily limit, and return 400 when they would have to wait in the queue (pointing callers to `/chat/send/audio`)

## [1.15.0] - 2026-12-22

### Added

- `Pairing.handle(body)`: the whole server side of a "link WhatsApp" screen in one route. It says which number is linked, gives the QR code or a code to type, and logs the phone out. A refusal comes back as a reason, not as an error. `WhatsAppNumber` from `@whatsapi.sh/react` is the screen that talks to it
- `Pairing.unlink()`: logs the phone out, so another one can be linked

## [1.14.1] - 2026-12-22

### Fixed

- `isValidWebhookPayload` said no to every event of a current WuzAPI server, because it asked for a `token` that WuzAPI doesn't send. An app that checks its webhook with it dropped every message in silence. `token` is now optional in the payload types, next to the `userID` and `instanceName` that do come

## [1.14.0] - 2026-12-22

### Added

- `Pairing`: links a phone from your own screen. `read()` opens the session, or joins the one already open, and answers with the QR code WhatsApp is showing now and the seconds left. `code()` gets a code to type on the phone, and stops before WhatsApp does. It waits through the drop right after a scan, and ends an old session that still holds the number

## [1.13.0] - 2026-12-22

### Added

- **The guard**: `npx wuzapi http://localhost:8080` starts a server in front of WuzAPI that speaks the same API. Replies leave at once. Messages to anyone else leave one person at a time, 15 to 25 minutes apart, and a number writes to 5, 10 or 20 new people a day, by its age. It has a panel at `/guard/` to link phones, see and cancel what waits, and change the rules of each number. It needs Node 22.13 or newer
- `wuzapi/guard`: `createGuard()`, to run the guard inside your own server
- `sendNow` in the request options sends `X-Guard: now`, which skips the guard's queue for one message. WuzAPI without a guard ignores it

## [1.12.0] - 2026-09-23

> **Upgrading:** `ConnectFailureReason` now holds the codes the server really
> sends (400 to 503). Its old members (4001 to 4015) never matched a real
> value, so code that compared against them never fired; switch to
> `LOGGED_OUT`, `MAIN_DEVICE_GONE` and `UNKNOWN_LOGOUT`. `LoggedOut.Reason` is
> a number, not a string.

### Added

- README: how to tell an offline session from a logged-out one with `getQRCode()`, why the server can drop the `LoggedOut` webhook and how to notice anyway, what `Reason` 401/403/406 mean, and the 409 that `connect()` now returns on a connected session

### Fixed

- **BREAKING: `ConnectFailureReason` holds whatsmeow's real codes** (400 to 503: `LOGGED_OUT = 401`, `MAIN_DEVICE_GONE = 403`, `UNKNOWN_LOGOUT = 406`, …). The old values (4001 to 4015) matched nothing the server sends. Members whatsmeow doesn't have (`SOCKET_OPEN_TIMEOUT`, `BAD_MAC`, `RATE_LIMIT_HIT`, …) are gone
- `LoggedOut.Reason` is a `ConnectFailureReason` (a number on the wire), not a `string`

## [1.11.1] - 2026-08-24

### Fixed

- `SendAudioRequest.Waveform` is now `string` (base64), not `number[]`. The server decodes the field as Go `[]byte`, which JSON binds only from a base64 string, so a number array failed unmarshal on the real server. The vendored spec documented this wrongly too (`array` of integers); corrected to OpenAPI `string`/`format: byte`

## [1.11.0] - 2026-08-24

> **Upgrading:** `setWebhook` now sends the URL as `webhookurl`. Current WuzAPI
> servers silently ignore requests carrying the old `webhook` key on
> `POST /webhook`. `session.disconnect()` takes an optional `clear` flag as its
> first argument; move per-request tokens (`disconnect({ token })`) to the
> second argument. `SendButtonsRequest.Buttons` uses the server's new button
> shape.

Synced against WuzAPI upstream `919c72c` (release v1.0.8).

### Added

- **Passkey pairing** (upstream PR #343): `client.session.getPasskeyStatus()`, `sendPasskeyResponse(request)` and `confirmPasskey()`, plus `PasskeyChallenge` / WebAuthn types. `/session/qr` and `/session/status` responses now expose `passkeyPending` and `publicKey`
- `client.chat.pinMessage(request)`: pin/unpin messages for all participants (`POST /chat/pin`; routed upstream but missing from their spec, transcribed from handlers)
- `client.user.subscribePresence(phone)`: subscribe to a contact's presence updates (`POST /user/presence/subscribe`)
- New webhook events `PasskeyRequest`, `PasskeyConfirmation` and `PairPasskeyError` with typed payloads; Presence webhook payloads expose optional `last_seen` (unix seconds)
- `POST /chat/pin` and `POST /user/presence/subscribe` documented in the vendored `openapi-spec.yml`, which upstream still omits

### Changed

- **BREAKING: `SetWebhookRequest.webhook` renamed to `webhookurl`.** Upstream changed the request key of `POST /webhook` from `webhook` to `webhookurl`; the old key no longer reaches the server. `updateWebhook` (PUT) keeps `webhook`
- **BREAKING: `UpdateWebhookRequest.Active` renamed to `active`** to match the wire field verbatim
- **BREAKING: `session.disconnect(clear?, options?)`.** Pass `true` to also clear stored event subscriptions (upstream keeps them by default since #305); per-request options moved to the second argument
- **BREAKING: `ChatButton` replaced by `SendButton`**, a union discriminated on `type`: `"reply"` | `"cta_url"` | `"cta_call"` | `"copy"`, matching the shapes the server actually parses
- Send requests accept every field the server decodes but we didn't type before: `LinkPreview`, `QuotedText`/`QuotedMessage` on text; `Id`/`Caption`/`ptt`/`mimetype`/`Seconds`/`Waveform` on audio; `Id` on image/video/location/contact/sticker; `MimeType` where supported; sticker pack metadata (`PackId`, `PackName`, `PackPublisher`, `Emojis`); `Participant` on reactions; `ContextInfo` on edits; phone-number fields on markRead (`ChatPhone`/`SenderPhone`, preferred by current servers over JIDs)
- Admin create/update user accepts `expiration` and `hmacKey`, and `proxyConfig.webhookUseProxy` routes that user's webhook deliveries through their proxy (upstream #339). Status-style `proxy_config` objects expose `webhook_use_proxy` in responses
- `session.setProxy(url, enable, webhookUseProxy?, options?)` forwards the new per-user `webhook_use_proxy` flag
- Re-vendored `openapi-spec.yml` from upstream `static/api/spec.yml`

### Fixed

- Examples passed per-request options to `session.disconnect(options)`; under the new signature that object would have been read as `clear=true` and wiped event subscriptions

## [1.10.1] - 2026-08-18

> **Upgrading:** this release changes which auth header each endpoint sends. If
> you passed an admin token as `config.token`, move it to `config.adminToken`,
> otherwise `client.admin.*` will throw `WuzapiError(401)`. Everything else
> keeps working, and a client built with only a user token now authenticates
> user endpoints correctly for the first time.

### Changed

- **BREAKING: auth headers are now chosen by the endpoint, not by the token value.** WuzAPI reads the user token from the `token` header and the admin token from `Authorization`, and never falls back between them. `BaseClient` previously sent `config.token` as `Authorization` on *every* endpoint and only added `Token` when a per-request token differed from it, so a client constructed with a user token authenticated no user endpoint. Each module now declares its own scheme (`AdminModule` is `"admin"`, all others `"user"`) and exactly one header is sent
- **BREAKING: `WuzapiConfig` gained `adminToken`.** `token` is now unambiguously the *user* token (header `token`); `adminToken` is the admin credential (header `Authorization`). Callers who put an admin token in `config.token` must move it to `adminToken`. `client.admin.*` no longer falls back to `config.token` and throws `WuzapiError(401)` naming the missing field
- `RequestOptions.token` still overrides the credential for a single call, but no longer influences which header carries it
- **BREAKING: `SystemModule.getHealth()` no longer takes `RequestOptions`.** `/health` is mounted outside both auth middlewares; it was sending `Token` *and* `Authorization` for nothing

### Fixed

- Server error messages are no longer discarded. `WuzapiError.message` now reports the envelope's `error` field (or a bare string `data` payload) instead of axios's generic "Request failed with status code N"
- Restored the non-2xx body-status check in `BaseClient`. Its condition (`code <= 200 && code >= 300`) could never be true, so a failure returned over HTTP 200 with a non-2xx envelope `code` was unwrapped as if it had succeeded
- `modules/status`, `modules/call` and `modules/system` are now emitted as deep-import entry points. The hand-maintained Vite entry list had omitted them, so they shipped only bundled inside `index.js`

### Added

- `bun run test` now runs `check_response_handling.ts`, a dependency-free check covering response unwrapping and both error paths; it also runs on `prepublishOnly`

### Removed

- `spec.yml`, a stale duplicate of `openapi-spec.yml` (which is a strict superset of it)

## [1.10.0] - 2026-06-07

### Added

- **System Module** (`client.system`)
  - `getHealth()` - Retrieve API health and service statistics
- **User Module** (`client.user`)
  - `blockUser(request)` - Block a WhatsApp user
  - `unblockUser(request)` - Unblock a WhatsApp user
  - `getBlocklist()` - Get the current blocklist
  - `getPrivacy()` and `setPrivacy()` methods to User module for managing WhatsApp privacy settings
- **Group Module** (`client.group`)
  - `getRequestParticipants(groupJID)` - List pending join requests
  - `updateRequestParticipants(groupJID, action, phones)` - Approve or reject pending join requests
  - `setJoinApprovalMode(groupJID, mode)` - Enable or disable group join approval mode

## [1.9.3] - 2026-06-05

### Fixed

- `deleteMessage` now sends the required `Phone` field to the server. The previous implementation only sent `Id` which caused a 400 "missing Phone in Payload" error

### Changed

- **Breaking:** `deleteMessage(messageId)` signature changed to `deleteMessage(messageId, phone)` to match server requirements (the old single-arg form was non-functional, so nothing real depends on it)

## [1.9.2] - 2026-05-31

### Fixed

- Restricted chat presence `Media` to `"audio"` and corrected the README examples for typing and recording indicators

### Changed

- Standardized development and release workflows on Bun

## [1.9.1] - 2026-05-27

### Added

- **QR Timeout Event** (`WebhookEventType.QR_TIMEOUT` / `"QRTimeout"`)
  - New webhook event type fired when the QR code scan window expires without being scanned
  - Includes `QRTimeoutWebhookEvent` interface and `QRTimeoutWebhookPayload` type
  - Added to `WebhookEventMap` and `SpecificWebhookPayload` union for type-safe handling

## [1.9.0] - 2026-02-01

### Added

#### New Modules
- **Status Module** (`client.status`)
  - `setStatusText(body)` - Set WhatsApp status text message

- **Call Module** (`client.call`)
  - `rejectCall(callFrom, callId)` - Reject an incoming call

#### Admin Module
- `getUser(id)` - Get a specific user by ID
- `updateUser(id, data)` - Update/edit user settings

#### Session Module
- `configureHmac(hmacKey)` - Configure HMAC key for webhook signing
- `getHmacConfig()` - Get HMAC configuration status
- `deleteHmacConfig()` - Delete HMAC configuration

#### Chat Module
- `requestUnavailableMessage(chat, sender, messageId)` - Request a copy of a message that couldn't be decrypted
- `archiveChat(jid, archive)` - Archive or unarchive a chat
- `downloadSticker(request)` - Download sticker media from a message

#### User Module
- `getLid(phone)` - Get LID (Linked ID) from phone number or JID

### Changed
- Updated README with documentation for all new methods
- Added new type definitions for all new endpoints

## [1.8.5] - Previous Release

### Features
- Chat History endpoint
- Phone Pairing (alternative to QR code login)
- Interactive Messages (buttons, lists, polls)
- Message Management (edit and delete)
- Advanced Group Management
- Newsletter Support
- Enhanced Webhooks (update and delete)
- Proxy Support
- History Sync

## [1.7.0] - Earlier Release

### Features
- Full TypeScript support
- Modular architecture
- Promise-based async/await
- Comprehensive error handling
- Tree shakable imports
- S3 storage configuration
- Webhook event types and utilities

---

For more details, see the [README](README.md).
