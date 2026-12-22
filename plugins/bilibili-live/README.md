# bilibili-live

Official Zeta plugin for Bilibili live events. It normalizes danmaku, super chat, gift, member/guard, and room-status events into a bounded, deduplicated stream, exposes read-only status/event/digest tools and a slash command, and gates every outbound reply/send request behind an explicit Host `external.send` grant.

The plugin core is offline: it contains no network client, no filesystem access, and no credential handling. Stream keys, cookies, and account tokens stay in Host configuration and are never read, logged, or returned by this plugin. A Host supplies connector callbacks (`subscribe`, `sendReply`, `sendDanmaku`, optional `hasGrant`) and grants; tests use mocked callbacks only.

## Files

```
bilibili-live/
├── package.json          # @linxiraos/zeta-plugin-bilibili-live + zeta manifest
├── plugin.json           # catalogue entry + declarative/HTML panels
├── index.ts              # extension factory: tools + /bilibili-live command
├── core.ts               # pure normalization, queue, cursor/dedup, rate limit, moderation, grants, digest
├── pages/live.html       # self-contained normalized event stream view (no CDN or network calls)
├── locales/en.json
├── locales/zh.json
├── test/
│   ├── fixtures/events.json
│   ├── core.test.ts
│   └── plugin.test.ts
└── README.md
```

## Tools and command

All tools except `bilibili_live_send` use `approval: "read"`. The send tool declares `approval: "exec"` because it requests a real external action, and is still denied unless the Host grants `external.send`.

| Surface | Purpose |
| --- | --- |
| tool `bilibili_live_status` | Room, connector mode (`none` or `host-adapter`), queue size/dropped count, cursor, latest room status, and whether `external.send` is granted. |
| tool `bilibili_live_events` | Normalized events after an optional `since` cursor (`seq`), bounded by `limit`; returns `cursor`, `reset`, `truncated`, `events`, and `rows` for list panels. |
| tool `bilibili_live_digest` | Bounded window digest: counts by kind, high-value SC/gift/member highlights, questions, top users, top topics, latest room state, and cursor `reset`/`truncated`. Read-only and offline. |
| tool `bilibili_live_normalize` | Parse and normalize one raw event JSON string with the same limits/moderation hooks as the feed, without enqueueing it. |
| tool `bilibili_live_send` | Request an explicit Host-granted outbound `reply` or `danmaku` through the Host adapter. Denied without a Host `external.send` grant. |
| command `/bilibili-live` | `status` (default), `events [since]`, `digest [since]`, `normalize <json>`, `send <reply\|danmaku> <text>`. |

Panels declared in `plugin.json`: a status list, a live-events list, and the `pages/live.html` stream view. The page renders bundled sample events until the host bridge (`window.__zetaPage.callTool`) is detected, uses `textContent` only, and makes no network requests.

## Window digest

`bilibili_live_digest` (`since?`, `limit?`, `maxTopics?`, `maxQuestions?`, `maxHighlights?`, `maxUsers?`) builds a deterministic window summary from the retained queue:

- `window`: `fromSeq`..`toSeq`, count, `reset`, `truncated`
- `counts`: danmaku / super_chat / gift / member / room_status
- `highlights`: SC/gift/member ranked by kind weight, price and seq (max 8)
- `questions`: content containing `?`/`？` (max 5, newest first)
- `topUsers`: most active users with their event kinds (max 5)
- `topics`: ASCII words + CJK bigrams, stopword-filtered (max 10)
- `room`: latest room status if one was received

It never calls the network, reads credentials, or mutates the queue; it is safe to feed into `stream_persona_audience` / a Host batch decision loop. The `/bilibili-live digest [since]` command prints the same summary counts and topics.

## Raw event shapes

Normalization only reads whitelisted fields; any extra fields in a raw payload (for example `stream_key`, `cookie`, `sessdata`, `token`) are dropped. Supported kinds:

```jsonc
// danmaku
{ "kind": "danmaku", "id": "dm-1", "roomId": "12345", "timestamp": 1700000000000,
  "user": { "id": "1001", "name": "alice" }, "content": "hello" }

// super_chat (price in RMB; price >= 100 is highlighted)
{ "kind": "super_chat", "roomId": "12345", "user": { "name": "bob" },
  "content": "great stream", "price": 120 }

// gift (explicit price in RMB, or coinType "gold" + totalCoin where 1000 gold = 1 RMB)
{ "kind": "gift", "roomId": "12345", "user": { "name": "carol" },
  "giftName": "Starlight Parcel", "count": 3, "action": "sent",
  "coinType": "gold", "totalCoin": 15000 }

// member: guard purchase (guardLevel 1 Governor / 2 Admiral / 3 Captain, highlighted)
{ "kind": "member", "roomId": "12345", "user": { "name": "dave" },
  "guardLevel": 3, "count": 1, "price": 198 }

// member: plain entrance
{ "kind": "member", "roomId": "12345", "user": { "name": "erin" } }

// room_status (liveStatus/status: 0/"offline" | 1/"live" | 2/"round")
{ "kind": "room_status", "roomId": "12345", "liveStatus": 1,
  "title": "Fixture stream", "viewerCount": 42 }
```

Accepted aliases: `danmu`/`chat`, `superchat`/`sc`, `guard_buy`/`guard`, `room`/`live_status`; user fields accept `user.name` or `uname`, `user.id` or `uid`; content accepts `content`/`message`/`text`. Timestamps below `1e12` are treated as seconds and converted to milliseconds; missing timestamps use the injected clock.

Normalized events carry `seq` (monotonic cursor), `id` (raw event id or deterministic `fp:` fingerprint), `kind`, `roomId`, `timestamp`, `user`, `content`, optional `price`, `highlighted`, `redacted`, and `meta`.

## Limits, moderation, and dedup

Defaults (configurable through `BilibiliLiveOptions`):

- `maxQueueSize` 200 — ring buffer; overflow drops the oldest event and increments `dropped`.
- `maxRawBytes` 16 KiB — oversized raw payloads are rejected (`payload-too-large`) before field parsing.
- `maxContentLength` 500 — oversized content is rejected (`content-too-large`); `maxUserNameLength` 64.
- `rateLimit` `{ max: 8, windowMs: 5000 }` per user (`user.id || user.name`), sliding window, skip for `room_status`; set `rateLimit: false` to disable.
- `dedupeWindow` 2048 event keys — duplicate ids/fingerprints return `duplicate` without advancing the cursor.
- `moderationHooks` — array of `(input) => { action: "allow" | "block" | "redact", reason?, replacement? }`. `createKeywordModerationHook()` builds a literal-keyword hook for sensitive content; hook failures fail closed as blocked. The same hooks apply to inbound events and outbound requests.

## Host adapter and grants

```ts
import { createBilibiliLivePlugin } from "./index.ts";

createBilibiliLivePlugin(pi, {
	roomId: "12345",
	adapter: {
		// Host push callback: feed raw events into the pipeline.
		subscribe(onEvent) {
			// Host connector calls onEvent(raw) for each message; return an unsubscribe callback.
			return () => {};
		},
		// Host grant callback (optional): scope === "external.send".
		hasGrant(scope) {
			return scope === "external.send";
		},
		async sendReply(request, context) {
			// Host performs the real action with its own credentials; never call from plugin core.
			return { id: "msg-id", timestamp: Date.now() };
		},
		async sendDanmaku(request, context) {
			return { id: "msg-id" };
		},
	},
	// Direct Host grant alternative to adapter.hasGrant:
	hostGrants: ["external.send"],
});
```

Grant rules:

- Only Host-supplied sources (`options.hostGrants` list/callback or `adapter.hasGrant("external.send")`) can authorise sending. Tool arguments, command text, event content, and prompt text can never grant permission.
- Missing grant, non-matching scope, or a throwing grant source denies the request with `{ ok: false, denied: true, code: "grant-required", requiredGrant: "external.send" }`; the adapter is not called.
- Grant check happens before validation and before any adapter call. Adapter receipts are sanitized to `{ id?, timestamp? }`; adapter errors return a generic `send-failed` message.
- The default export registers offline defaults with no adapter and no grants, so every send is denied until a Host wires an adapter/grant through `createBilibiliLivePlugin`.

## Tests

```bash
cd plugins/bilibili-live
bun test
```

Tests are offline and deterministic (fake clock, mocked adapter, JSON fixtures) and cover fixture normalization, malformed/oversized inputs, secret-field stripping, moderation hooks, queue bounds, cursor/reset/truncation, dedup windows, sliding-window rate limits, permission denial, adapter grants, receipt sanitisation, locale parity, the self-contained page, and absence of network/credential code in the plugin source.
