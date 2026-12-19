# release-hold-desk-backend

Hold Desk backend. Asks the agent for a recommendation through a versioned contract, records it, and releases a hold in the ERP only after a named person approves.

Part of the Hold Desk demo: `frontend -> backend -> agent -> [skill, LiteLLM, MCP] -> mock ERP`. Owned by `platform-foundation` (profile `release`).

## Develop

```
npm test          # Node 22, no dependencies
npm start         # listens on :8080
```

## Deploy (Helm)

`charts/hold-desk-backend` builds on the shared `platform-service` library chart (vendored, see `charts/platform-service/VENDORED.md`).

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
