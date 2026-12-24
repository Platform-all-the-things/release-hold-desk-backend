# release-hold-desk-backend

Hold Desk backend. Asks the agent for a recommendation through a versioned contract, records it, and releases a hold in the ERP only after a named person approves.

Part of the Hold Desk demo: `frontend -> backend -> agent -> [skill, LiteLLM, MCP] -> mock ERP`. Owned by `platform-foundation` (profile `release`).

## Develop

```
npm test          # Node 22, no dependencies
npm start         # listens on :8080
```

## Deploy (Helm)

`charts/hold-desk-backend` builds on the shared `platform-service` library chart (pulled from `oci://ghcr.io/platform-all-the-things/charts`, a private package: CI logs in with the workflow token, so this repo needs Read on the package; locally run `helm registry login ghcr.io` first).

```
helm dependency build charts/hold-desk-backend
helm install hold-desk-backend charts/hold-desk-backend -n release-hold-desk \
  -f <foundation-cluster>/adapters/local/values.yaml -f charts/hold-desk-backend/values-local.yaml \
  --set image.digest=sha256:<digest>
```

Tiers: `values-local.yaml`, `values-staging.yaml`, `values-production.yaml`. Local runs on kind; staging and production target GKE and AKS through the cloud adapters.

## Releasing

Images are built for `linux/amd64` and `linux/arm64`. The chart ships with a placeholder digest; a release stamps the real image digest before the chart is published. **Nothing is published to GHCR from CI yet** (chart publishing runs only from a `v*.*.*` tag on a commit reachable from `main`, and image publishing is not wired up until it is approved).

## Checks

CI runs unit tests, a native amd64 and arm64 image build with a smoke run, the governance Helm render matrix (lint, kubeconform, policy) for every cloud adapter and environment, guard checks, and the org forbidden-terms, secret and licence scans.

## Agent modes

`AGENT_MODE` picks how recommendations are made. All modes return the same `hold-desk-recommendation/v1` shape and a person still approves.

| Mode | What it does |
|---|---|
| `stub` (default) | Rule-based credit and pricing rules, reading ERP data through the MCP tool server |
| `llm` | Sends the stage skill prompt (`SKILL_PROMPTS_DIR/<stage>.md`, from `release-platform-registry`) and the ERP facts to LiteLLM (`LITELLM_URL`, `MODEL_ROUTE`, `LITELLM_API_KEY`). Fails closed: any error becomes an escalate, and a model "release" is downgraded when the stage rules say keep hold |
| `http` | Calls an external agent at `AGENT_URL` (for example kagent) using `POST /v1/recommend` |

The chart does not install LiteLLM or mount skill prompts yet, so `llm` mode is not deployable from this chart alone.

## Telemetry

Follows `docs/telemetry-contract.md` in foundation-observability.

- **Resource attributes:** `service.name`, `service.version`, `deployment.environment.name`, `org.profile`, `org.owner` and `org.repo` come from `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES`, which the `platform-service` chart sets. Traces are exported as OTLP/HTTP JSON to `OTEL_EXPORTER_OTLP_ENDPOINT` (`telemetry.otlpEndpoint` in the chart). With no endpoint nothing is exported. The exporter is a small zero-dependency module (`src/telemetry.mjs`, the same file in every Hold Desk service).
- **Agent run traces:** `invoke_agent hold-desk-<stage>` (`gen_ai.operation.name=invoke_agent`, `gen_ai.agent.name`), with child spans `chat <route>` (`gen_ai.request.model` is the route name) and `execute_tool <tool>` (`gen_ai.tool.name`). The run span is an error when the model path failed and the agent fell back to escalate. The trace context also goes to the MCP server and the ERP.
- **Metrics at `/metrics`** (pods are annotated for scraping): `holddesk_recommendations_total{stage}`, `holddesk_pending_approvals`, `holddesk_approval_decisions_total{decision}` (`approved`, `rejected`, `expired`), `holddesk_approval_wait_seconds` and `holddesk_unapproved_release_attempts_total`. The last one counts an approval attempted without a valid approval (no identity, no recommendation, already decided, expired, or missing the required comment) and must stay 0 in normal use. `APPROVAL_TTL_SECONDS` (default 0, off) makes pending recommendations expire.

## Kill switch

Three tiers, held in memory and effective on the next request (`KILL_SWITCH_TIER` sets the starting tier; an invalid value fails closed to tier 3):

| Tier | Name | Refused |
|---|---|---|
| 1 | writes | approve (no ERP release); recommend and reject still work |
| 2 | agent | tier 1 plus new recommendations |
| 3 | halt | every `/api` call except audit reads and the switch |

`GET /api/admin/killswitch` shows the state. `PUT /api/admin/killswitch {"tier":1,"reason":"..."}` changes it and needs `x-forwarded-user` and the group named by `KILL_SWITCH_GROUP` (default `platform-security`) in `x-forwarded-groups`. Changes and blocked calls are audited; metrics `holddesk_kill_switch_tier` and `holddesk_kill_switch_blocked_total`.
