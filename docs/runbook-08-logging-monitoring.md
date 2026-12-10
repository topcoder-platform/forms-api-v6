# forms-api-v6 — Logging and monitoring

The production task checks `/v6/forms/health/ready` every 30 seconds with a 5-second timeout, 3 retries and a 120-second startup period.

Check submission persistence and unpublished delivery rows for event-enabled requests. Use submission ID, form key and version to correlate a failure. Keep answer values out of logs.

## Locating and preserving evidence

In ECS, select the running revision and its application container. Resolve the log driver and destination from that revision. For awslogs, use the configured CloudWatch log group and the affected task’s stream. Compare UTC events with task replacement and the start of the release.

Capture a narrow UTC interval, revision, status trend and redacted event reference. Confirm alarm routing, thresholds and log retention against the active production configuration when supplying audit evidence.

## Production observation

At 05:43 UTC on 10 December 2026, the active application task definition specified the awslogs driver. The application log group had no expiry configured in CloudWatch. The data owner should reconcile this setting with the retention policy for member and operational data. The setting describes this log group. Downstream exports and archived copies have independent retention.

## References and evidence

- [Production task probe](https://github.com/topcoder-platform/forms-api-v6/blob/df271e752c34ba3dcb8aebfd7f5d5715b809326b/deploy/prod-healthcheck.json)
- [docs/data-model.md](../docs/data-model.md) · [docs/operations.md](../docs/operations.md)
- [Production target selection](https://github.com/topcoder-platform/forms-api-v6/blob/df271e752c34ba3dcb8aebfd7f5d5715b809326b/deploy/prod.json)
- [Restricted CloudWatch log groups](https://us-east-1.console.aws.amazon.com/cloudwatch/home?region=us-east-1#logsV2:log-groups)
