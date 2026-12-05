# Central dataset server

A static file server for benchmark dataset archives, so anyone can install one by name:

```sh
recoder bench dataset add frontier-pr-v1
```

The CLI downloads `/datasets/<name>.tar.gz` and checks it against the SHA-256 it ships for that release. For a release newer than the CLI, it checks against `/datasets/<name>.sha256` instead. `--sha256 <digest>` overrides both. `RECODER_CENTRAL_URL` points the CLI at another server, such as a mirror or an SSH tunnel.

The server is nginx with no application code. It answers:

| Path                          | Response                                                                                       |
| ----------------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /healthz`                | `200`, `ok`                                                                                    |
| `GET /robots.txt`             | `200`, disallows all crawlers                                                                  |
| `GET /datasets/<name>.tar.gz` | `200` or `206` (range requests), cached as `immutable` for one year                            |
| `GET /datasets/<name>`        | The same archive, for a lowercase `<name>` with no extension                                   |
| `GET /datasets/<name>.sha256` | `200`, the archive digest as `sha256sum` prints it                                             |
| Anything else                 | `404`. `/datasets/` never lists files. Requests other than `GET` and `HEAD` get `403`.         |

Every response carries `X-Robots-Tag: noindex, nofollow` and `X-Content-Type-Options: nosniff`.

Files:

- `nginx.conf`: the config for a plain Ubuntu host. It listens on `127.0.0.1:8080` only.
- `k3s/`: a Kustomize package for k3s. `k3s/nginx.conf` is the same config, except that it listens on `8080` on all pod addresses so the Service and probes can reach it.

Publishing a URL makes the archive public. A blind benchmark stays blind only while its labels and manifest stay private, so publish only archives you are ready to share.

## Prepare an archive

`recoder bench dataset add` accepts only dataset files: `manifest.json`, `integrity.json`, `labels/*.json`, `sets/*.json`, `forges/*.git/…`, and optionally `README-dataset.txt` and `relocate-labels.py`. Any other file, such as a run report, makes the import fail. Pack only the dataset folder, with the two optional helper files beside it at the archive root, using stable ordering and owners:

```sh
tar --sort=name --owner=0 --group=0 --numeric-owner --mode='u+rwX,go+rX,go-w' \
  -cf - README-dataset.txt relocate-labels.py <dataset-folder> | gzip -n -9 > <file>.tar.gz
sha256sum <file>.tar.gz
```

Leave out `README-dataset.txt` and `relocate-labels.py` if you have none. Before you publish the archive, import it into a throwaway data directory:

```sh
export RECODER_DATA_DIR="$(mktemp -d)"
recoder bench dataset add ./<file>.tar.gz
recoder bench dataset verify <name from manifest.json>
rm -rf "$RECODER_DATA_DIR" && unset RECODER_DATA_DIR
```

Give each version a new file name, for example `<dataset>-v2.tar.gz`, using only lowercase letters, digits and hyphens before `.tar.gz`, so the name works with `recoder bench dataset add <dataset>-v2`. Never replace a published file: caches keep it for a year, and users pin its SHA-256. To pin a release in the CLI, add its name and digest to the table in `apps/server/src/cli/bench/dataset-source.ts`.

## Run on an Ubuntu host

```sh
sudo apt-get install -y nginx-light
sudo rm -f /etc/nginx/sites-enabled/default
sudo install -m 0644 deploy/central/nginx.conf /etc/nginx/conf.d/recoder-central.conf
sudo install -d -m 0755 /srv/recoder-central/datasets
sudo nginx -t && sudo systemctl enable --now nginx && sudo systemctl reload nginx
```

Removing the default site matters. Without it nginx also listens on port 80 on every interface.

Add a dataset:

```sh
sudo install -m 0644 <file>.tar.gz /srv/recoder-central/datasets/<file>.tar.gz.part
sudo mv /srv/recoder-central/datasets/<file>.tar.gz.part /srv/recoder-central/datasets/<file>.tar.gz
(cd /srv/recoder-central/datasets && sha256sum <file>.tar.gz | sudo tee <file>.sha256.part >/dev/null \
  && sudo mv <file>.sha256.part <file>.sha256 && sha256sum -c <file>.sha256)
curl -fsS http://127.0.0.1:8080/datasets/<file> | sha256sum
```

To publish one archive under a second name, such as `frontier-pr-v1` for `real-pr-curated-v1`, hard-link it with `sudo ln <old>.tar.gz <new>.tar.gz` and write `<new>.sha256` the same way.

### Publish through Cloudflare Tunnel

The host runs `cloudflared` with a remotely managed tunnel, so the route is set in the dashboard, not in a file. In Cloudflare Zero Trust, open **Networks → Tunnels**, select the host's tunnel, and add a public hostname:

| Field     | Value            |
| --------- | ---------------- |
| Subdomain | `central`        |
| Domain    | `recoder.dev`    |
| Type      | `HTTP`           |
| URL       | `127.0.0.1:8080` |

A public hostname works only for a domain whose DNS is on Cloudflare. If `recoder.dev` uses another DNS provider, move the zone to Cloudflare first, or Cloudflare cannot create the `central` record.

Then check it from anywhere:

```sh
curl -fsSI https://central.recoder.dev/healthz
```

## Run on k3s

The package creates the `recoder-central` namespace, a 20 GiB `local-path` volume for archives, nginx as a non-root user with a read-only root filesystem, a policy that blocks all outbound traffic, a Service, and a Traefik Ingress for `central.recoder.dev`. The volume is `ReadWriteOnce`, so the Deployment runs one replica and uses the `Recreate` strategy.

```sh
kubectl kustomize deploy/central/k3s   # read the output first
kubectl apply -k deploy/central/k3s
```

The nginx container mounts the volume read-only. To add an archive, start a short-lived pod that mounts it read-write:

```sh
kubectl -n recoder-central run loader --image=busybox:1.37 --restart=Never \
  --overrides='{"spec":{"securityContext":{"runAsUser":101,"runAsGroup":101},"containers":[{"name":"loader","image":"busybox:1.37","command":["sleep","3600"],"volumeMounts":[{"name":"d","mountPath":"/datasets"}]}],"volumes":[{"name":"d","persistentVolumeClaim":{"claimName":"recoder-central-datasets"}}]}}'
kubectl -n recoder-central wait --for=condition=Ready --timeout=180s pod/loader
kubectl -n recoder-central cp ./<file>.tar.gz loader:/datasets/<file>.tar.gz.part
kubectl -n recoder-central exec loader -- mv /datasets/<file>.tar.gz.part /datasets/<file>.tar.gz
kubectl -n recoder-central delete pod loader
```

This works on a single-node cluster, where both pods share the node that holds the volume.

k3s exposes Traefik on the host's port 80 by default. When the cluster runs on the same host as `cloudflared`, change the tunnel's public hostname URL to `127.0.0.1:80`, so the Ingress receives the request. The Ingress matches on the `central.recoder.dev` host header, so if it answers 404, set the hostname's **HTTP Host Header** option to `central.recoder.dev`. Check `curl -fsSI https://central.recoder.dev/healthz`, then stop the host install with `sudo systemctl disable --now nginx`. This step has not been tried on a live cluster yet.
