# A2A agents configuration

Point & Shoot lets users configure multiple local (loopback HTTP) and remote (HTTPS) A2A v1 agents
from the **Agents** tab in the extension options page.

## Adding an agent

1. Enter an HTTPS origin, base URL, or loopback HTTP URL (`http://localhost:<port>`,
   `http://127.0.0.1:<port>`, or `http://[::1]:<port>`), or a full public Agent Card URL.
2. Point & Shoot previews the normalized origin and browser permission pattern in mono type before
   requesting access.
3. Clicking **Add agent** requests the narrowest browser-supported host permission for the card
   origin inside that click gesture, then fetches `/.well-known/agent-card.json` (or the explicit
   URL) without following redirects.
4. If the card's selected A2A interface (`JSONRPC` or `HTTP+JSON`, protocol version `1.0`) lives on
   a different origin, discovery stops and asks for a second explicit **Grant interface origin**
   click before saving.
5. The first configured active agent automatically becomes the default target.

## Authentication and credential lifetime

- HTTP Bearer and header API-key schemes are supported in this release.
- When an Agent Card declares multiple satisfiable `securityRequirements`, the user chooses one
  explicitly; Point & Shoot never silently picks or switches alternatives.
- Credentials live only in `browser.storage.session`, bound to
  `(agentId, securityRevision,
  schemeName, origin)`. They clear when the browser session ends,
  when the user clicks **Disconnect**, or when **Refresh** detects a changed security revision.
- Stored credential values are never echoed back to the UI, logs, IndexedDB, or `storage.local`.

## Local history and removal

- Prompts and agent responses remain in local IndexedDB session history until the user deletes the
  session or uses **Clear all sessions**.
- Removing an agent soft-deletes its profile (preserving historical run snapshots), clears its
  session credentials, and revokes its host permission pattern only when no other active agent
  shares that pattern.
