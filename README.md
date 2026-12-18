# seanhunter.dev

Static personal site served by a Cloudflare Worker (`worker.js`) with SQLite Durable Objects for privacy-friendly analytics (`SiteAnalytics`) and curated links (`SiteLinks`). Zero build step, zero runtime dependencies.

## Local development

1. Create a `.dev.vars` file in the repository root (gitignored):

   ```env
   LINKS_TOKEN=your-local-dev-token
   ```

   If you are also testing `/_stats`, add `STATS_TOKEN=...`.

2. Start Wrangler's local dev server (Worker, SQLite Durable Objects, and static assets):

   ```sh
   npx wrangler dev
   ```

3. Open in a browser:
   - `http://localhost:8787/` — home page (injects up to 5 featured links via `HTMLRewriter`)
   - `http://localhost:8787/links/` — full filterable links page (auto-seeds the initial 11 links on first request)
   - `http://localhost:8787/_admin/links` — mobile-friendly links manager (unlock with `LINKS_TOKEN`)

## Production deployment & secrets

Configure the production bearer token secret in Cloudflare before deploying:

```sh
npx wrangler secret put LINKS_TOKEN
```

Generate a strong random token first (for example `openssl rand -hex 32`). Existing analytics/digest secrets (`STATS_TOKEN`, `DIGEST_TO`) are listed in `wrangler.jsonc`.

Deploy the Worker, Durable Object migrations, and static assets:

```sh
npx wrangler deploy
```

## Links CMS endpoints

All `/_links` routes require `Authorization: Bearer <LINKS_TOKEN>`. Valid categories are `systems`, `design`, `essays`, and `tools`.

- `GET /_admin/links` — mobile admin UI (add with URL metadata autofill, edit, toggle featured, reorder, delete)
- `GET /_links` — list links (supports `?category=`, `?featured=`, `?limit=`)
- `POST /_links` — create a link; omitting `title` triggers server-side lookup for `title`, `author`, and `domain`
- `POST /_links/preview` — fetch `{ url, title, author, domain }` metadata without saving
- `GET` / `PUT` / `PATCH` / `DELETE /_links/:id` — inspect, update, or remove a link
- `POST /_links/reorder` — persist a new link order (`{ "ids": [1, 2, ...] }`)

## iOS Share Sheet Shortcut

Add an Apple Shortcut to share articles directly from Safari, Substack, or any iOS app:

1. Open **Shortcuts** on iPhone or iPad and tap **+** to create a new shortcut (for example, **Save to Links**).
2. Tap the **ⓘ** info button and turn on **Show in Share Sheet**.
3. Set the Share Sheet input at the top of the editor to accept **URLs** (and optionally **Safari web pages**).
4. Add a **List** action containing `systems`, `design`, `essays`, and `tools`, followed by **Choose from List** (store the result or reference *Chosen Item* as the category).
5. Add **Ask for Input** with Input Type **Text** and prompt `Note` for your one-sentence summary.
6. *(Optional)* Add **Choose from Menu** (`Not Featured` / `Featured`) or a boolean variable if you want to set `featured` from the Share Sheet; otherwise default it to `false` and toggle it anytime in `/_admin/links`.
7. Add **Get Contents of URL**:
   - **URL**: `https://seanhunter.dev/_links`
   - **Method**: `POST`
   - **Headers**:
     - `Authorization`: `Bearer <your-LINKS_TOKEN>`
     - `Content-Type`: `application/json`
   - **Request Body**: **JSON**
     - `url` (*Text*): **Shortcut Input**
     - `category` (*Text*): **Chosen Item** (`systems`, `design`, `essays`, or `tools`)
     - `note` (*Text*): **Provided Input** (from step 5)
     - `featured` (*Boolean*): `false` (or your featured flag)
8. *(Optional)* Add **Show Notification** using the response's `link.title` (or raw response text) so you immediately see confirmation—or a `409` notice if the URL is already saved.

Because `title` is omitted in the JSON payload, the Worker fetches the target page's `og:title` (falling back to `<title>`), `<meta name="author">`, and clean `domain` automatically, strips tracking query parameters (`utm_*`, `fbclid`, `gclid`, `mc_cid`, `mc_eid`), and places the new link at the top of `/links/` (and `/` when `featured` is `true`).
