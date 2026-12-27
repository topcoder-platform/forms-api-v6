# API contract

Base prefix: `/v6`. OpenAPI UI: `/v6/forms/api-docs`; specification: `/v6/forms/api-docs-json`. The local `/v6/docs` and `/v6/docs-json` aliases remain available. Readiness is `/v6/forms/health/ready` (also `/v6/health/ready` locally).

## Endpoints

| Method and path                                     | Access   | Behavior                                                                                                                               |
| --------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                       | Public   | Liveness.                                                                                                                              |
| `GET /health/ready`                                 | Public   | Database readiness; 503 when unavailable.                                                                                              |
| `POST /forms`                                       | Manage   | `{ "key": "event_interest" }`; idempotent registration, 201.                                                                           |
| `GET /forms?after=event_interest`                   | Manage   | Up to 100 named forms and version summaries; `nextCursor` is a form key.                                                               |
| `PUT /forms/:key/versions/:version`                 | Manage   | Full definition; next sequential revision, starting at 1. Identical retries succeed; changed content at the same revision returns 409. |
| `GET /forms/:key/versions/:version`                 | Manage   | Draft/published/retired definition with lifecycle metadata.                                                                            |
| `POST /forms/:key/versions/:version/publish`        | Manage   | Publish and create a SQL view; automatically retire the prior publication. Idempotent while this version remains published.            |
| `POST /forms/:key/versions/:version/retire`         | Manage   | Stop new submissions; retain reports. Idempotent for retired versions.                                                                 |
| `GET /forms/:key`                                   | Public   | Current published schema, `Cache-Control: no-store`; 404 when no version is published.                                                 |
| `POST /forms/:key/submissions`                      | Per-form | Pinned version and answers, required `Idempotency-Key` UUID v4; returns 201 receipt.                                                   |
| `GET /forms/:key/versions/:version/submissions`     | Report   | Named-column JSON page; `limit` 1–1000 (default 100), optional receipt ID cursor `after`.                                              |
| `GET /forms/:key/versions/:version/submissions.csv` | Report   | CSV page with the same pagination; `X-Next-Cursor` when more rows remain.                                                              |

Keys are lowercase snake_case, begin with a letter, and contain at most 40 characters. Revision numbers range from 1 through 1,000,000. The definition accepts 1–50 fields and up to 100 options per choice field. The request body limit is 512 KiB.

## Authentication

Authorization is deny-by-default. Public routes may omit a token; supplying an invalid token still returns 401. Forms uses `tc-core-library-js`'s `middleware.jwtAuthenticator`, the same entry point used by Reports, Engagements, Support, and Bus API. It verifies HS256 tokens using `AUTH_SECRET` and RS256 tokens using the trusted issuer's `/.well-known/jwks.json`, with cached signing keys. The issuer must be an exact member of `VALID_ISSUERS`. Forms rejects other algorithms before invoking the shared verifier, requires `exp` and `iat`, and preserves the generic 401 response for authentication failures.

Audience handling follows the shared Topcoder library: there is no Forms-specific audience check. This permits both legacy member JWTs without `aud` and Auth0 browser tokens whose `aud` is the Topcoder application client ID. `AUTH_MODE`, `AUTH_AUDIENCE`, and `JWKS_URL` no longer select or restrict inbound authentication. Trust is established by signature, issuer and token lifetime; Forms still enforces the human-role/M2M-scope rules below.

The shared middleware normalizes Topcoder namespaced roles and user IDs, including `https://topcoder-dev.com/roles` and `https://topcoder-dev.com/userId`, before Forms builds its actor. Roles are matched case-insensitively. The actor adapter also supports direct claims and an `AUTH_CLAIM_NAMESPACE` fallback, default `https://topcoder.com/`. Subject is retained for editor audit; legacy human tokens without `sub` use their verified numeric `userId`. Member forms require an actual `userId`; an Auth0 subject is never silently substituted for member identity. Standard M2M tokens include `azp`, `sub`, `gty=client-credentials`, and space-separated `scope` claims.

| Caller    | Manage access                                 | Report access                            | Submit access                                           |
| --------- | --------------------------------------------- | ---------------------------------------- | ------------------------------------------------------- |
| Human     | `Administrator` or `Forms Administrator` role | `Administrator` or `Forms Reporter` role | Anonymous forms; member forms require a verified userId |
| Machine   | `manage:forms` scope                          | `read:forms-submissions` scope           | Rejected                                                |
| Anonymous | Rejected                                      | Rejected                                 | Only `ANONYMOUS` forms                                  |

Machine tokens are recognized by `gty=client-credentials`, `isMachine=true`, a `sub` ending in `@clients`, or scopes with no roles, matching the neighboring APIs' role/scope distinction. Machines cannot gain human permissions through role claims; human tokens do not gain management/report access solely through scopes.

## Definition and submission

See [the complete definition example](../examples/event-interest.json). Each field provides `key`, `label`, `type`, optional `required`, optional `helpText`, type-specific bounds, and options for choices. Definitions reject unrelated validation rules, unknown properties, duplicate keys, duplicate choices, and reserved reporting names.

```http
POST /v6/forms/event_interest/submissions
Content-Type: application/json
Idempotency-Key: 6b3d585c-f134-4e06-a6d5-6ea42fc1c7ce

{
  "version": 1,
  "answers": {
    "email": "member@example.com",
    "full_name": "Example Member",
    "interests": ["design", "development"],
    "receive_updates": false
  },
  "sourcePage": "/events",
  "website": ""
}
```

`sourcePage` is an optional relative path, not a full URL; query strings/fragments are rejected. It is caller-supplied context, not trusted attribution. `website` is an optional honeypot that must remain empty. The included renderer uses an internal `_website` control name so a legitimate form field named `website` does not collide with it.

`recaptchaToken` is a Google reCAPTCHA token from `grecaptcha.execute(siteKey, { action: 'topcoder_form' })`. When `RECAPTCHA_SECRET` is configured, every submission without a verified member token must include a valid one, or the API returns **400** (**503** if Google cannot be reached). Signed-in members are not checked. The token is single-use, so get a fresh one for each request, including retries; it is not part of the idempotent request comparison. Settings: `RECAPTCHA_SECRET` (unset disables verification), `RECAPTCHA_MIN_SCORE` (v3 keys only, default 0.5) and comma-separated `RECAPTCHA_ALLOWED_HOSTNAMES` (set it in deployed environments: the shared topcoder.com key is a v2 invisible key, so siteverify returns no score or action and the hostname is the only extra check). The included renderer accepts a `getRecaptchaToken` provider for this.

```json
{
  "id": "c1ab5d27-722a-431f-a811-46737109de1f",
  "version": 1,
  "submittedAt": "2026-09-09T01:00:00.000Z"
}
```

Receipts contain no answers or member details. All answers must belong to the pinned stored revision; client-supplied field definitions and extra answer keys are rejected. Server validation does not coerce number or boolean strings. Decimal values are exact strings; multi-select answers are arrays of option keys. Every answer and its selections commit atomically with the envelope.

## Optional Kafka publication

Include `"kafka": true` in the submission body alongside `version`, `answers`, and `sourcePage` to publish the accepted submission to **`form.submitted`** through the authenticated Topcoder Bus API. The exact string `"true"` is also accepted; omitted, `false`, or `"false"` does not publish. Other non-null values are rejected. This is envelope metadata, not an answer field or query parameter. Answer values retain their strict type validation.

```json
{
  "version": 1,
  "answers": { "email": "member@example.com" },
  "sourcePage": "/events",
  "kafka": true
}
```

The Bus API envelope uses `topic: "form.submitted"`, `originator: "forms-api-v6"`, `mime-type: "application/json"`, the submission timestamp, and the submission UUID as `key`. Its `payload` is:

```json
{
  "submissionId": "c1ab5d27-722a-431f-a811-46737109de1f",
  "formKey": "event_interest",
  "version": 1,
  "submittedAt": "2026-09-28T01:00:00.000Z",
  "memberId": null,
  "sourcePage": "/events",
  "answers": { "email": "member@example.com" }
}
```

Answers use their validated, canonical values (including exact decimal strings, booleans, numbers, date strings, and option keys); omitted optional answers stay omitted. Member identity comes from verified claims. The honeypot and Kafka flag are excluded from the event. The HTTP receipt remains unchanged.

Publication happens only after the submission and all answers commit. A successful delivery is recorded separately and identical retries, including concurrent retries, do not publish again. Changing the Kafka opt-in for an existing retry key returns 409; omission and false are equivalent and preserve compatibility with older submissions.

If Bus API is unavailable or unconfigured, the submission remains saved and the request returns **503**. Retry the identical body and `Idempotency-Key` to resume delivery, even after retirement. There is no background retry worker. A crash or lost acknowledgement after Bus API accepts an event but before the delivery receipt commits can cause redelivery; consumers must deduplicate by `submissionId`. Invalid or rejected submissions never publish.

## Retry and error handling

Generate one cryptographically random UUID for a logical submission attempt. Reuse it with the same revision, answers, member identity, source page, and Kafka opt-in after a timeout or lost response. The service canonicalizes decimals and multi-select order before hashing. An identical retry returns the original receipt; changed content with that key returns 409. This key remains reserved while the submission is retained.

A previously accepted attempt can be retried after a version is retired. A new attempt targeting a draft/retired version returns 409. A member-form retry still requires the member token. The API does not replay a submission under a different member identity.

Field-validation errors have a field-keyed map:

```json
{
  "message": "Form validation failed.",
  "errors": { "email": "Expected a valid email address." }
}
```

Envelope/DTO errors use Nest's standard `message` array. Clients should handle both shapes, preserve entered values after failures, and display success only after receiving a successful receipt. The included React renderer does this and keeps the retry key in memory for unchanged attempts.

| Status  | Meaning                                                             |
| ------- | ------------------------------------------------------------------- |
| 400     | Invalid definition, answers, envelope, UUID, or pagination cursor.  |
| 401     | Missing/invalid token, or member identity required.                 |
| 403     | Insufficient role/scope, or a machine tried to submit.              |
| 404     | Unknown form/version or no publicly available publication.          |
| 409     | Version conflict, closed/stale form, or changed idempotent attempt. |
| 413     | Body exceeds 512 KiB.                                               |
| 429     | Request rate exceeded.                                              |
| 500/503 | Service/database failure; preserve input and retry appropriately.   |

Reports are ordered by creation timestamp and UUID. Pagination does not create a database snapshot; use SQL/reporting jobs when an exact export snapshot is required. CSV is quoted and formula-prefixed text is neutralized for spreadsheets; arrays are JSON-encoded only in the exported CSV cell. SQL data remains fully relational.

## Forms portal reporting

All routes below require **Report** access and return `Cache-Control: no-store`.
They do not grant form management privileges.

| Route (under `/v6`) | Result |
| --- | --- |
| `GET /forms/reports/directory?after=key` | `{ data: [{ key, title }], nextCursor }`; 100 forms per page, most recent published/retired title, no drafts. |
| `GET /forms/:key/submissions?limit=25&after=uuid&startDate=2026-09-01&endDate=2026-09-30` | `{ form, columns, labels, data, total, nextCursor }` across all published/retired revisions. |
| `GET /forms/:key/submissions/export?startDate=2026-09-01&endDate=2026-09-30` | Complete streaming CSV with one header, independently of the table page. Omit both dates for all data. |

**AI classification.** For a form with an `ai-classify` processor flow (Let's talk),
both routes append `classification`, `classification_status`,
`classification_confidence`, `classification_needs_review` and
`classification_run_id`, after the answer columns. A submission never classified
reports `classification: "UNKNOWN"` with null details. Both accept an optional
`classification` label filter (`UPPER_SNAKE`, e.g. `?classification=SALES_LEAD`);
`UNKNOWN` also matches unclassified submissions. The filter is ignored for forms
without classification. See forms-processor-v6 ADR 0001.

**SendGrid message IDs.** For a form with a `sendgrid-email` processor flow (Let's
talk, SpaceTech), both routes also append `sendgrid_message_ids` (label "SendGrid
logs"), last: the SendGrid message IDs email-service-v6 reported for the submission's
deliveries, oldest send first, or `[]` before any email was sent. The CSV writes the
list as a JSON array. The reports portal links each ID to
`https://app.sendgrid.com/email_logs/<id>/details`.

Dates are optional **inclusive UTC calendar dates** in `YYYY-MM-DD`; an end date
includes timestamps through 23:59:59.999. Invalid calendar dates and reversed
ranges return 400. Existing version-specific JSON/CSV endpoints accept these same
filters. A cursor must belong to the selected form/revision and date range.

The all-revision report unions field keys in first-seen order. `labels` contains
the latest published label for each key; absent answers are null. Existing metadata
columns (`submission_id`, `submitted_at`, `member_id`, `source_page`, `form_version`)
remain present. All-revision rows and CSV exports sort newest first by timestamp,
then descending UUID for stable ties across cursor pages; `total` counts matching rows
before pagination. Decimal values remain strings and multi-select values remain
arrays. A field reused with a different type retains each revision's original value.

The complete export accepts only date and classification filters, not `limit` or `after`. It fetches
1,000 rows per batch, applies backpressure, stops when the client disconnects, and
uses the established CSV escaping/formula protection. Columns and an upper
submission timestamp are captured at export start. This is not a repeatable-read
database snapshot: transactions already in flight can commit during export.
