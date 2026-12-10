# forms-api-v6 — Service flow

## Processing sequence

1. Validate a submission against its published version and persist the typed answers. Event-enabled submissions also create a delivery record.
2. If publication fails after persistence, the caller can receive 503. Retry the same body with its original idempotency key and check the delivery marker.

## Failure at the boundary

A client error after persistence can precede duplicate delivery. Check the submission ID and event publication state before asking a consumer to replay.

Check submission persistence and unpublished delivery rows for event-enabled requests. Use submission ID, form key and version to correlate a failure. Keep answer values out of logs.

## References and evidence

- [docs/data-model.md](../docs/data-model.md) · [docs/operations.md](../docs/operations.md) · [src/forms/forms.service.ts](../src/forms/forms.service.ts)
- [L1 troubleshooting guide](runbook-09-l1-troubleshooting.md)
