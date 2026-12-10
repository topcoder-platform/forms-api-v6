# forms-api-v6 — Architecture diagram

Owns named form definitions, immutable versions, typed responses and per-version reporting views. Payload CMS supplies editorial definitions.

```mermaid
flowchart LR
    inputNode["Website and CMS"] -->|"HTTPS"| serviceNode["forms-api-v6 on ECS"]
    serviceNode -->|"store versions and typed answers"| dep0["PostgreSQL"]
    serviceNode -.->|"publish requested submission events"| dep1["Bus API"]
```

CircleCI promotes an image digest to ECS. The production manifest identifies the service, task family and container-to-image mapping.

## References and evidence

- [docs/data-model.md](../docs/data-model.md) · [docs/operations.md](../docs/operations.md) · [src/forms/forms.service.ts](../src/forms/forms.service.ts)
- [Production target selection](https://github.com/topcoder-platform/forms-api-v6/blob/df271e752c34ba3dcb8aebfd7f5d5715b809326b/deploy/prod.json)
- [Restricted infrastructure evidence](https://github.com/topcoder-platform/v6-services-iac/blob/dee28e8a34b08f5c049c863f49560f96f01b7ae7/services/forms-api-v6/deploy/prod-baseline.json)
