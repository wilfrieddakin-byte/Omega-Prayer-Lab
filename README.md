# Omega Prayer Backend

Content host, change log and activity store for the Omega Prayer apps. Node 18+, Express, SQLite (single file, no separate database server).

## Run

    npm install
    cp .env.example .env     # then edit it, and export the variables (or use your process manager)
    npm start                # first start prints the admin login and the app key (shown once)
    npm test                 # end-to-end check

## How it works

- Every publish, unpublish or delete adds one line to the **change log** (`changes` table) with a rising revision number.
- Publishing saves a **snapshot** of the item. Apps only ever receive snapshots, so edits stay private until published.
- The app calls `GET /api/v1/sync?since=<last revision>`, downloads the listed files, checks each `sha256`, stores them, then saves the returned `revision`.
- The app **pushes** installations, events and transactions. The dashboard only reads what is stored.
- Payment checks happen inside the app. The backend records each reported transaction (price and product title are snapshots) and never changes past records when a price changes.

## App endpoints (header `X-App-Key`)

| Method and path | Purpose |
|---|---|
| `POST /api/v1/installations` | `{installationId, language, appVersion, platform}` |
| `GET /api/v1/sync?since=N` | `{revision, reset, changes[]}`. Each change has `type` (prayer, citation, campaign, legal), `action` (upsert, unpublish, delete) and the data |
| `GET /files/:id` | Download a file (no key needed; ids are random). Paid prayers are downloadable by design |
| `POST /api/v1/events` | `{events:[{eventId, installationId, type: registration/app_open/usage/campaign_view/campaign_click, occurredAt, payload}]}` |
| `POST /api/v1/transactions` | `{transactions:[{transactionId, installationId, kind: purchase/donation, productId, amountXof, status: paid/pending/failed/refunded, paidAt, providerRef}]}`. Re-sending an id updates its status |

## Admin endpoints (header `Authorization: Bearer <token>`)

| Path | Purpose |
|---|---|
| `POST /admin/login` | `{email, password}` returns `{token}` |
| `/admin/prayers`, `/citations`, `/campaigns`, `/legal` | `GET /`, `GET /:id`, `POST /`, `PUT /:id` (multipart or JSON), `POST /:id/publish`, `POST /:id/unpublish`, `DELETE /:id` |
| `GET /admin/stats?from=&to=` | Dashboard numbers: new users, purchases, revenue, donations, daily totals, best-selling with percentages, usage, campaign views and clicks |
| `/admin/administrators` | Create, edit, delete administrators and their section permissions |
| `/admin/settings`, `/admin/settings/interfaces` | Settings, and the connected interfaces (create one to get a new app key) |

Form field names: prayers `title, priceXof, file, conditions(JSON)`; citations `year, file`; campaigns `name, titleFr, titleEn, bodyFr, bodyEn, link, start, end, imageFr, imageEn`; legal `docType (terms/privacy), lang (fr/en), file`.

## Notes

- Add HTTPS in front (reverse proxy), and rate limiting on `/admin/login`.
- Files are stored on disk under `DATA_DIR/uploads`; back up that folder with `app.db`.
- Availability conditions are delivered to the app, which applies them (all enabled conditions must be met).
