# forms-api-v6 — L1 troubleshooting guide

## Initial triage

1. Record the UTC onset, affected operation, observed status and scope of impact. Identify the last successful request or event without collecting its payload.
2. Compare desired and running ECS task counts, deployment events and the latest task probe for `/v6/forms/health/ready`. Determine whether the first failure coincided with a new task revision.
3. Check submission persistence and unpublished delivery rows for event-enabled requests. Use submission ID, form key and version to correlate a failure. Keep answer values out of logs.

## Submission returned 503

A client error after persistence can precede duplicate delivery. Check the submission ID and event publication state before asking a consumer to replay.

If the affected state remains ambiguous, escalate to the service on-call with the revision, time window, correlation reference and dependency observations. Route suspected disclosure or incorrect authorization to Security through the restricted incident channel. Leave write retries, replay and rollback with the incident owner.

## Read-only ECS triage

With the production account and region selected, obtain the cluster and service from the linked target. This query returns rollout counts without fetching task environment values.

```bash
aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$ECS_SERVICE" \
  --query 'services[].{desired:desiredCount,running:runningCount,pending:pendingCount,deployments:deployments[].[status,rolloutState,runningCount,desiredCount]}'
```

A healthy primary deployment with continuing business failures directs the investigation to the request or consumer path. Repeated task starts or a failed rollout directs it to the service events, stopped reason and application log stream.

## References and evidence

- [Production task probe](https://github.com/topcoder-platform/forms-api-v6/blob/df271e752c34ba3dcb8aebfd7f5d5715b809326b/deploy/prod-healthcheck.json)
- [docs/data-model.md](../docs/data-model.md) · [docs/operations.md](../docs/operations.md) · [src/forms/forms.service.ts](../src/forms/forms.service.ts)
- [Logging and monitoring](runbook-08-logging-monitoring.md)
- [Deployment and rollback](runbook-10-deployment-rollback.md)
- [Production target selection](https://github.com/topcoder-platform/forms-api-v6/blob/df271e752c34ba3dcb8aebfd7f5d5715b809326b/deploy/prod.json)
