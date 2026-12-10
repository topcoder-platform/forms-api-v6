# forms-api-v6 — Data flow and classification

## Personally identifiable information (PII)

**Submitted answers.** PII depends on the published form version. A contact form can collect names, email addresses and a free-text message. A member form also associates answers with a member ID. An anonymous submission can still identify the person through the answers they enter. [schema.prisma](../prisma/schema.prisma) · [lets-talk.md](../docs/lets-talk.md)

**Reporting and events.** Typed answer rows feed version-specific reporting views and authorized JSON or CSV reports. Event-enabled submissions also send answer data to the processor. Apply the most sensitive answer’s classification to each report, exported row and event payload. [data-model.md](../docs/data-model.md) · [operations.md](../docs/operations.md)

## Data in motion

Validate a submission against its published version and persist the typed answers. Event-enabled submissions also create a delivery record. If publication fails after persistence, the caller can receive 503. Retry the same body with its original idempotency key and check the delivery marker.

| Boundary | Data or operation | Handling |
| --- | --- | --- |
| Business data | Submitted answers, contact fields, editor identities and version-specific reports | Restricted according to the most sensitive field in a submission. |
| Forms schema and reporting views | Typed answers tied to an immutable form version | Restrict report access and field projections by data sensitivity. Grant SQL views individually. |
| Bus API and submission processor | Optional form.submitted payload and submission identifier | Apply the form's highest field classification to the event and its consumers. |
| Diagnostic record | Time, operation, status and redacted correlation reference | Internal operational data. Restrict access to any identifier that can be joined back to a person. |
| Authentication boundary | Credentials, tokens and signed capabilities used by this workload | Restricted. Keep values out of URLs shared for support, exports and scan evidence. |

## Persistence and disclosure

Anonymous submission is available only for anonymous forms. Member forms require a verified member ID. Administration and reporting have separate human roles and machine scopes.

Use the classifications above as engineering handling guidance. The data owner supplies the applicable retention period and deletion schedule for each production store and export.

## References and evidence

- [prisma/schema.prisma](../prisma/schema.prisma) · [docs/data-model.md](../docs/data-model.md) · [docs/operations.md](../docs/operations.md) · [src/forms/forms.service.ts](../src/forms/forms.service.ts)
- [Architecture diagram](runbook-02-architecture.md)
- [Backup, recovery and disaster recovery](runbook-11-backup-recovery-dr.md)
