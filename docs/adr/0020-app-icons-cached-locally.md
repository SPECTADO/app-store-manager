# ADR-0020: App icons are downloaded by the sync cycle and served from our own origin

- **Status:** Accepted
- **Date:** 2026-10-13
- **Deciders:** Ladislav Soukup (owner); proposed by Claude
- **Tags:** ui, security, sync, api

## Context

The owner asked for each product's app icon in the dashboard's Product column, from iOS when there is one, else
from Android. Neither store API returns icon bytes directly. App Store Connect exposes `Build.iconAssetToken`
(`templateUrl` on `is1-ssl.mzstatic.com`, `{w}x{h}bb.{f}`). Play exposes the listing icon through
`edits.images.list(language, imageType=icon)` (a `googleusercontent.com` URL plus sha256), and it needs an edit.
Both URLs serve the image without auth: the Apple one was checked live on 2026-10-13. The CSP allows images only
from `'self'` (security.md §9), and no third-party origin is loaded today.

## Decision

The sync cycle downloads icons and stores them in SQLite (`app_icons`). The authenticated route
`/icons/[storeAppId]` serves them, and the dashboard shows the Apple icon, else the Google one.
- Apple: the newest VALID iOS build (expired builds count) → its `iconAssetToken` → a 128 px PNG.
- Google: `E{ details.get → listings/{defaultLanguage}/icon }` → the first image, downloaded outside the edit lock.
- The store key (Apple: template URL; Play: sha256) is stored, and bytes are downloaded only when it changes.
- After each sync cycle the job refreshes icons that are due: 24 h after an ok or none result, 1 h after an error.
  An error keeps the earlier bytes. An icon failure never touches snapshots or the account's health.
- Only PNG, JPEG and WebP are accepted, sniffed from the bytes (never SVG). Each download is capped at 2 MiB.

## Consequences

- The CSP stays `img-src 'self' data:`, and the browser never contacts Apple or Google.
- One extra store read per app per day (Apple: 1 GET; Play: an edit with 2 GETs), plus a download only when the
  icon changes.
- A newly linked app gets its icon after the next sync cycle. Until then, the dashboard shows a blank tile.
- Migration 0002 adds the `app_icons` table (deleted with its store app).

## Alternatives considered

- **Hotlink the store CDNs** (store the URL, add `*.mzstatic.com` and `*.googleusercontent.com` to `img-src`).
  Less code, but it loosens the CSP and leaks every dashboard view to Apple and Google. The owner chose the cache.
- **iTunes Lookup API** (`artworkUrl512`): only for apps that are live on the App Store.
- **Icon in the snapshot JSON**: it would re-store the bytes every sync and couple icon failures to sync status.
