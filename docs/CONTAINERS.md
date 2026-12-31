# Containers

VynMesh ships a `Dockerfile`, a `docker-compose.yml` and a Helm chart in `deploy/helm/vynmesh`.

> **Single instance only.** The sync worker runs in-process and SQLite allows one writer.
> Run exactly one container/pod per data volume. The Helm chart pins `replicas: 1`,
> `strategy: Recreate` and a `ReadWriteOnce` PVC; do not scale it or share the volume.

## Build

The image must be built with the 40-char git commit; it is baked in at build time and
`/api/health` returns 503 without it. The build fails fast if the value is missing or malformed.

```sh
export VYNMESH_BUILD_COMMIT=$(git rev-parse HEAD)
docker build --build-arg VYNMESH_BUILD_COMMIT=$VYNMESH_BUILD_COMMIT -t vynmesh:$VYNMESH_BUILD_COMMIT .
```

PowerShell: `$env:VYNMESH_BUILD_COMMIT = git rev-parse HEAD`.

The image is based on `node:22-bookworm-slim`, runs `next start` on port **3090** as the
non-root `node` user (uid 1000), and stores all state in the `/app/data` volume
(`vynmesh.db`, `lake/`, `sources/`, `.session-secret`). A `HEALTHCHECK` polls `/api/health`.

## Configuration

| Variable | Required | Notes |
| --- | --- | --- |
| `CONNECTOR_CONFIG_KEY` | yes | Encrypts saved connector credentials. Never change it after data exists. |
| `VYNMESH_SESSION_SECRET` | yes | 32+ characters. |
| `MODEL_ENDPOINT`, `MODEL_NAME`, `MODEL_API_KEY` | no | LLM provider. |
| `EMBEDDING_MODEL`, `EMBEDDING_ENDPOINT` | no | Embeddings. |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI` | no | SSO. |
| `OIDC_ALLOWED_DOMAINS` | with SSO | Allowed email domains; SSO is refused when unset (or set `OIDC_ALLOW_ANY_DOMAIN=true`). |
| `VYNMESH_LAKE_DRIVER=s3`, `VYNMESH_LAKE_S3_*` | no | Store the lake in S3/MinIO instead of the data volume. On MinIO without KMS set `VYNMESH_LAKE_S3_SSE=none` (the default requests AES256 server-side encryption). |
| `VYNMESH_DATABASE_URL` | no | PostgreSQL (pgvector recommended) instead of SQLite on the data volume; needed before running more than one replica. See [OPERATIONS.md](OPERATIONS.md#moving-an-existing-sqlite-install-to-postgresql). |
| `VYNMESH_OCR` | no | `1` enables image OCR; set `VYNMESH_OCR_LANG_PATH` for air-gapped clusters. |
| `VYNMESH_SQL_TIMEOUT_MS`, `VYNMESH_LAKE_DRIVER`, `VYNMESH_LAKE_ROOT` | no | Tuning / lake storage. |

Generate secrets with e.g. `openssl rand -base64 48`. Store them in a secret manager; never commit them.

## Run with Docker Compose

Requires Docker Compose v2.24+ (optional `env_file`).

```sh
cat > .env.production <<'EOF'
CONNECTOR_CONFIG_KEY=<generated>
VYNMESH_SESSION_SECRET=<generated, 32+ chars>
EOF
VYNMESH_BUILD_COMMIT=$(git rev-parse HEAD) docker compose up -d --build
docker compose ps        # health status
curl http://127.0.0.1:3090/api/health
```

Data persists in the named volume `vynmesh_vynmesh-data`.

## Install with Helm

Push the image to a registry your cluster can pull from, then provide secrets either via an
existing Secret (recommended) or let the chart create one.

```sh
kubectl create namespace vynmesh
kubectl -n vynmesh create secret generic vynmesh-secrets \
  --from-literal=CONNECTOR_CONFIG_KEY=<generated> \
  --from-literal=VYNMESH_SESSION_SECRET=<generated>
# optional keys: MODEL_API_KEY, OIDC_CLIENT_SECRET

helm install vynmesh deploy/helm/vynmesh -n vynmesh \
  --set image.repository=registry.example.com/vynmesh \
  --set image.tag=$VYNMESH_BUILD_COMMIT \
  --set secrets.existingSecret=vynmesh-secrets
```

Alternatively `--set secrets.create=true` with `secrets.CONNECTOR_CONFIG_KEY` and
`secrets.VYNMESH_SESSION_SECRET` (prefer a values file outside git). Non-secret settings go
under `env:`; enable `ingress.enabled` for external access. Liveness/readiness/startup probes
use `/api/health` on port 3090. The PVC is annotated `helm.sh/resource-policy: keep`, so it
survives `helm uninstall`.

## Backups

The whole state is the `/app/data` volume. Back it up regularly, and always before upgrading.
For a consistent copy, stop the app first (SQLite may hold uncommitted WAL data while running).

Compose:

```sh
docker compose stop vynmesh
docker run --rm -v vynmesh_vynmesh-data:/data -v "$PWD":/backup busybox \
  tar czf /backup/vynmesh-data-$(date +%F).tgz -C /data .
docker compose start vynmesh
```

Kubernetes: use volume snapshots (`VolumeSnapshot`) or scale to 0, copy out with a helper pod
mounting the PVC, then scale back to 1. Keep `CONNECTOR_CONFIG_KEY` with the backup; without it
saved credentials cannot be decrypted.

## Upgrading

1. Back up the data volume.
2. Build and push a new image tagged with the new commit.
3. Compose: `VYNMESH_BUILD_COMMIT=$(git rev-parse HEAD) docker compose up -d --build`.
   Helm: `helm upgrade vynmesh deploy/helm/vynmesh -n vynmesh --reuse-values --set image.tag=<new commit>`.
4. Schema migrations run automatically on startup. `Recreate` stops the old pod before the new
   one starts, so the volume is never written by two instances.
5. Verify `/api/health` reports the new `commit`. To roll back, restore the backup taken in step 1
   and deploy the previous image tag.
