# forms-api-v6 — Known risks and security exceptions

## Operational risk

A client error after persistence can precede duplicate delivery. Check the submission ID and event publication state before asking a consumer to replay.

## Exception status

Formal acceptance requires the restricted Security exception register. No approval identifier, expiry or residual-risk sign-off for this scenario was established by this source review.

## Accountability

The service owner tracks mitigation and closure evidence. Security maintains any formal acceptance, affected environment and artifact, compensating control, review date and expiry. Confirm current status in that register for the audit period.

## References and evidence

- [docs/data-model.md](../docs/data-model.md) · [docs/operations.md](../docs/operations.md)
- [README.md](../README.md)
- [Vulnerability and patch management](runbook-12-vulnerability-patch-management.md)
