# forms-api-v6 — Authentication and authorization

## Trust decision

Anonymous submission is available only for anonymous forms. Member forms require a verified member ID. Administration and reporting have separate human roles and machine scopes.

## Verification

For an authorized test identity, compare the requested operation, caller class and target resource with the policy in the linked implementation. Verify an allowed case and the corresponding denial in a controlled environment. Retain the policy revision and outcome. Omit credentials, raw claims and personal identifiers from audit evidence.

## References and evidence

- [src/auth.ts](../src/auth.ts) · [docs/api.md](../docs/api.md)
- [Data flow and classification](runbook-04-data-classification.md)
