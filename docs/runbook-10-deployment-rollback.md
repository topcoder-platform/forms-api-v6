# forms-api-v6 — Deployment and rollback

## Production promotion

1. Review the code and configuration promoted to master. Record the currently healthy task revision and image digest before promotion. Release approval in CircleCI occurs at approve-prod before deploy-prod.
2. The production workflow builds the candidate and the deployment identity uses repository-bound OIDC. The deployer evaluates the candidate image and promotes the approved digest to ECS. Check that the migration task exits successfully with the approved migration image before runtime promotion.
3. Follow service events to steady state. Compare the running image digest with the approved candidate, verify the task probe and exercise a representative read or worker outcome.

## Rollback decision and verification

If the rollout fails, inspect ECS deployment events and circuit-breaker status. Confirm which revision is actually serving. If operator action is required, the release owner can restore the last healthy compatible task revision through the approved ECS release process. Recheck task health, digest and the affected business operation.

A task rollback changes executable code. Evaluate schema compatibility, secret versions and external side effects before rolling back a release that has already processed writes or events.

## References and evidence

- [Production workflow](https://github.com/topcoder-platform/forms-api-v6/blob/df271e752c34ba3dcb8aebfd7f5d5715b809326b/.circleci/config.yml) · [Production target selection](https://github.com/topcoder-platform/forms-api-v6/blob/df271e752c34ba3dcb8aebfd7f5d5715b809326b/deploy/prod.json) · [Production deployment job](https://app.circleci.com/workflow/99853dce-37a5-447e-bf3c-f0e658be2b0c/job/c5f49b5f-a991-4d69-a570-7d8911c5ca42) · [Merged production PR](https://github.com/topcoder-platform/forms-api-v6/pull/44)
- [deploy/README.md](../deploy/README.md) · [deploy/release.py](../deploy/release.py) · [deploy/MIGRATION.md](../deploy/MIGRATION.md)
- [Production task probe](https://github.com/topcoder-platform/forms-api-v6/blob/df271e752c34ba3dcb8aebfd7f5d5715b809326b/deploy/prod-healthcheck.json)
