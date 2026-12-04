# 火宝短剧 Kubernetes / Helm 部署

本 Chart 复用仓库根目录的 Dockerfile，将 Nuxt 静态前端、Hono API、SQLite、FFmpeg 部署在同一个 Pod。默认单副本、ClusterIP Service、20Gi PVC，Ingress 默认关闭。镜像默认 `harbor.netnic.cn/ai-hub/huobao-drama:dev`，与 `make docker` 默认产物一致；该标签需要自行构建并推送，正式环境请覆盖为已经推送的版本。

## 1. 前置条件与部署约束

- Kubernetes 1.25+、Helm 3.8+、kubectl；这是 Chart 声明的 API 版本下限，生产集群请使用仍在维护的版本。构建镜像需要 Docker；多架构构建另需 buildx builder 和相应架构支持。
- 集群有默认 StorageClass，或提供 `persistence.storageClass` / `persistence.existingClaim`。SQLite WAL 需要支持文件锁的本地或块存储文件系统，不要将数据库放在 NFS 等网络文件系统上，参见 [SQLite WAL 限制](https://www.sqlite.org/wal.html)。
- 当前使用 SQLite 和进程内任务调度，只允许 `replicaCount: 1`，不配置 HPA，不允许多个 release 共用一份数据。Chart 使用 `Recreate`，升级会先停止旧 Pod，再启动新 Pod，期间服务短暂不可用。人工删除 Pod、节点失联等异常操作仍需运维确认旧进程已停止，避免两个进程写同一数据目录。
- 节点可以访问 npm/基础镜像仓库（构建时）、应用镜像仓库、AI 服务及视频下载地址（运行时）。
- 使用域名时，提前安装 Ingress Controller，配置 DNS，并准备同 namespace 的 TLS Secret。应用本身没有登录鉴权，开放入口前需要在网关配置访问控制；Seedance 使用的 `/static` 资源地址还需允许模型服务读取。

## 2. 构建与推送镜像

以下命令均在仓库根目录执行。`make` 或 `make help` 显示所有入口。

```bash
docker login harbor.netnic.cn

# 构建完成后自动推送到 harbor.netnic.cn/ai-hub/huobao-drama:1.0.0。
# VERSION 同时注入应用版本号；示例为 x86 Kubernetes 节点构建。
make docker VERSION=1.0.0 PLATFORM=linux/amd64

# 仅需重新推送本地已有镜像时使用，无需重复构建。
make docker-push VERSION=1.0.0
```

`make docker` 先构建并保留本地镜像，成功后自动推送；构建失败不会执行推送。`IMAGE_REPOSITORY` 可覆盖默认仓库；改用其他仓库时先登录相应地址。`IMAGE_TAG` 默认等于 `VERSION`，可单独覆盖；仅修改 `IMAGE_TAG` 不会修改应用内版本号。`PLATFORM` 留空时使用本机构建架构，Apple Silicon 默认产生 arm64 镜像，部署到 x86 节点请明确指定 `linux/amd64`。

如需同时支持 amd64 和 arm64，先准备支持多架构的 buildx builder，再执行：

```bash
# 此目标会直接推送镜像到仓库，不加载到本地 Docker。
make docker-multiarch VERSION=1.0.0

# 主源默认使用清华镜像，安全更新保留官方源；也可覆盖主源及 npm 下载源。
make docker APT_MIRROR=http://mirrors.aliyun.com \
  NPM_REGISTRY=https://registry.npmmirror.com
```

`make docker` 复用现有多阶段构建（前端 `npm run generate` + 后端依赖 + 系统 FFmpeg），不需要在宿主机安装 Node.js。使用不可变版本标签；Chart 也支持 `image.digest=sha256:...`，设置后优先于 tag。

### 构建下载缓慢

如果 apt 安装 FFmpeg 耗时十几分钟，可中断当前构建，仅调整 `APT_MIRROR` 重试，保留已命中的 npm 缓存层。默认主源为 `http://mirrors.tuna.tsinghua.edu.cn`；`APT_MIRROR` 填镜像站根地址，不带 `/debian`，安全更新地址保留官方源。若 `npm ci` 下载缓慢，再单独调整 `NPM_REGISTRY`。镜像源需从构建机器网络可访问；若 HTTPS apt 源遇到缺少 CA 证书，可先使用 HTTP 源，apt 仍校验仓库签名。

```bash
make docker VERSION=1.0.0 PLATFORM=linux/amd64 \
  APT_MIRROR=http://mirrors.tuna.tsinghua.edu.cn \
  DOCKER_BUILD_ARGS=--progress=plain
```

版本号在依赖安装和文件复制之后注入；单独修改 `VERSION` 不会使 FFmpeg 安装层失效。

构建需要启用 BuildKit（现代 Docker 默认支持；旧环境可设置 `DOCKER_BUILDKIT=1`）。Dockerfile 使用 [BuildKit 缓存挂载](https://docs.docker.com/build/cache/optimize/)复用 npm tarball、apt 索引和软件包；即使失败后重试也可利用已下载文件，同一个 builder 中生效。通常不要添加 `--no-cache`，它会强制镜像层重建，虽然下载缓存仍可使用；`docker builder prune` 可能清除下载缓存。首次更改构建参数/依赖安装逻辑会使相关镜像层重新构建。

后端容器专用依赖不安装 `ffmpeg-static` / `ffprobe-static`，使用镜像内的 `/usr/bin/ffmpeg` 和 `/usr/bin/ffprobe`，避免额外 GitHub 下载；只安装生产依赖，并将已锁定的 tsx 作为运行入口。宿主机的 package.json/lockfile 不变，本地与桌面版仍使用原有媒体依赖。有效 tarball 地址和 integrity 被保留，历史私有 registry 地址则在镜像内重新解析。

npm 单次请求超时默认 60 秒，重试 2 次，可通过 `NPM_FETCH_TIMEOUT=120000` 调整超时（毫秒）。这不会限制整个安装总时长，也不限制所有依赖自身的安装脚本。apt 请求超时为 30 秒、重试 2 次。`npm warn deprecated` 和 peer dependency 警告本身不表示安装失败，需关注最后的 `npm error`、下载超时或退出码。

排查时使用 `DOCKER_BUILD_ARGS=--progress=plain` 显示阶段日志。Compose 源码构建也支持同名环境变量，例如 `APT_MIRROR=http://mirrors.aliyun.com NPM_REGISTRY=https://registry.npmmirror.com docker compose build app`。

## 3. 最小安装与访问

```bash
# 确认存储类与集群连接。
kubectl get storageclass
# 确认拉取凭据已创建在部署 namespace。
kubectl -n huobao-drama get secret harbor-secret

helm upgrade --install huobao-drama ./charts/huobao-drama \
  --namespace huobao-drama --create-namespace \
  --set image.repository=harbor.netnic.cn/ai-hub/huobao-drama \
  --set-string image.tag=1.0.0 \
  --wait --timeout 10m

kubectl -n huobao-drama get pods,svc,pvc
kubectl -n huobao-drama port-forward svc/huobao-drama 5679:5679
```

访问 `http://localhost:5679`，在「设置」中配置文本、图片、视频服务的 API Key 和模型。健康检查：另开终端执行 `curl --fail http://localhost:5679/api/v1/health`。前端、`/api/v1` 与 `/static` 同源，部署在域名根路径。

Chart 默认引用镜像拉取 Secret `harbor-secret`。部署前需通过组织已有的凭据管理流程在 `huobao-drama` namespace 创建它；Chart 不创建或保存仓库凭据。可通过 `imagePullSecrets` 改为其他名称，公开仓库可设为 `[]`。拉取 Secret、TLS Secret、已有 PVC 均需与 release 在同一 namespace。升级时如果使用 `--reuse-values`，需显式指定 `--set 'imagePullSecrets[0].name=harbor-secret'`，以覆盖旧 release 的空列表或旧名称。

本地 kind/minikube 不会自动使用宿主机 Docker 镜像：可通过 `kind load docker-image harbor.netnic.cn/ai-hub/huobao-drama:dev --name <集群名>` 或 `minikube image load harbor.netnic.cn/ai-hub/huobao-drama:dev` 导入，并确保镜像架构匹配节点。

## 4. 域名与正式配置

复制 `charts/huobao-drama/values-production.example.yaml` 到自己的部署配置目录（例如 `$HOME/huobao-deploy/values.yaml`），替换镜像、域名、存储类、Ingress class 和 TLS Secret。这个文件不应存放 API Key。

```bash
make helm-lint VALUES="$HOME/huobao-deploy/values.yaml"
make helm-template VALUES="$HOME/huobao-deploy/values.yaml"

helm upgrade --install huobao-drama ./charts/huobao-drama \
  --namespace huobao-drama --create-namespace \
  --values "$HOME/huobao-deploy/values.yaml" \
  --wait --timeout 10m
```

`config.publicBaseUrl` 应填写模型服务可访问的源站地址，如 `https://drama.example.com`，不加 `/api` 或 `/static`。这是 Seedance 引用本地素材的前提，单纯启用 Ingress 不会自动写入该值。网关的上传大小、上游读超时、流式响应缓冲设置需要按实际 Controller 调整，以支持媒体上传、长时间 AI 请求和 SSE；Chart 不自动添加特定 Controller 的注解。

常用参数如下，完整参数见 `values.yaml`：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `image.repository` / `image.tag` | `harbor.netnic.cn/ai-hub/huobao-drama` / Chart appVersion (`dev`) | 镜像仓库与版本 |
| `image.digest` | 空 | 镜像摘要，优先于 tag |
| `imagePullSecrets` | `[{name: harbor-secret}]` | 同 namespace 中预先创建的拉取凭据 |
| `service.type` / `service.port` | `ClusterIP` / `5679` | 支持 NodePort、LoadBalancer；Pod 端口固定 5679 |
| `ingress.enabled` / `ingress.className` | `false` / 空 | 域名入口及 Controller |
| `ingress.hosts` / `ingress.tls` | 示例域名 / `[]` | 路由与证书配置 |
| `persistence.enabled` | `true` | 关闭后使用 emptyDir，Pod 重建丢失数据，仅适合临时体验 |
| `persistence.size` / `persistence.storageClass` | `20Gi` / 默认 StorageClass | 媒体文件会持续占用磁盘，按业务量调整 |
| `persistence.existingClaim` | 空 | 指定已有 PVC，Chart 不创建或管理该 PVC |
| `persistence.retain` | `true` | 卸载保留 Chart 创建的 PVC |
| `config.publicBaseUrl` | 空 | 公网素材源站地址 |
| `extraEnv` / `envFrom` | `{}` / `[]` | 非敏感变量 / 引用既有 Secret 或 ConfigMap |
| `resources` | 请求 250m/512Mi，限制 2 CPU/4Gi | 按视频处理规模调整 |
| `podSecurityContext` | UID/GID/fsGroup 1000 | 数据卷需支持该用户写入及 fsGroup 权限处理 |
| `startupProbe` / `readinessProbe` / `livenessProbe` | `/api/v1/health` | 启动探测默认最多等待约 5 分钟 |
| `nodeSelector` / `tolerations` / `affinity` | 空 | 节点调度配置 |

`/app/data` 内包含 `huobao.sqlite3`（及 WAL/SHM）、`static/` 和 `workspace/`。入口脚本首次启动会复制 workspace 模板，并写入 `.template-version`；后续镜像升级保留在线修改过的技能/提示词，不会自动覆盖为新模板。Chart 固定数据目录、前端目录及媒体工具路径，`extraEnv` 禁止覆盖这些关键变量。`envFrom` 在 Chart ConfigMap 之前加载，重复键以 Chart 为准。外部 Secret 的变化不会自动触发重启，更新后需执行 `kubectl rollout restart`。

## 5. 更新、回滚与备份

先等待生成任务结束并备份完整 `/app/data`，再更新配置文件中的 `image.tag`（或 digest），执行第 4 节的 `helm upgrade --install` 命令。Kubernetes 不部署 Watchtower，也不挂载 Docker socket；镜像更新统一由 Helm 管理。

已有 release 可在项目根目录一键升级：

```bash
make deploy
# 或指定应用版本、镜像标签与架构；APT 主源默认使用清华源。
make deploy VERSION=20261204-2 PLATFORM=linux/amd64
```

依次执行 `git pull --ff-only`、`make docker` 构建推送、`helm upgrade --reuse-values --wait`。部署默认版本取自拉取后的 Git 提交号，同时用于应用版本和镜像标签；命令行 `VERSION`、`IMAGE_TAG` 可覆盖。原有 `make docker` 默认 `VERSION=dev` 的行为保持不变。任一步失败即停止，不会强制重置或暂存本地修改。提前登录 Harbor，准备同 namespace 中的 `harbor-secret`，并配置 Git 上游和 kubectl 上下文。

默认 `RELEASE=huobao-drama`、`NAMESPACE=huobao-drama`、`deployTimeout=15m`。升级保留线上 values，覆盖镜像仓库、标签及 `imagePullSecrets[0].name`，并清空旧 `image.digest`，确保新标签生效。`VALUES` 不参与此升级流程；需要修改其他配置或初次部署时，仍使用前面的 `helm upgrade --install -f ...` 命令。执行前等待生成任务结束并备份数据。

```bash
helm -n huobao-drama history huobao-drama
# 将 1 替换为实际要回退到的 revision。
helm -n huobao-drama rollback huobao-drama 1 --wait --timeout 10m
```

Helm 回滚仅回滚 Kubernetes 资源和镜像，不回滚 SQLite、素材或工作区。数据库发生不兼容变更时，需要同步恢复升级前备份。当前应用未实现等待全部任务完成的停机流程，`terminationGracePeriodSeconds` 不能保证长任务执行完毕；请在维护窗口更新。

备份推荐流程：停止访问并等待任务结束 → 将 Deployment 缩容为 0 → 确认旧 Pod 已删除 → 使用存储平台快照备份完整 PVC，或用维护 Pod 只读挂载并打包整个数据目录 → 删除维护 Pod → 恢复为 1 副本。

```bash
kubectl -n huobao-drama scale deployment/huobao-drama --replicas=0
kubectl -n huobao-drama wait --for=delete pod \
  -l app.kubernetes.io/instance=huobao-drama --timeout=180s
# 在此通过存储平台对 PVC huobao-drama 做快照/离线备份。
# 备份完成且维护 Pod 已删除后恢复服务：
kubectl -n huobao-drama scale deployment/huobao-drama --replicas=1
```

不要在应用运行时单独复制 `huobao.sqlite3`；WAL 模式下这样可能遗漏已提交数据。备份需妥善保管，数据库包含用户的 AI 服务凭据。

恢复时停止应用，将整个备份还原到目标 PVC，确保 UID/GID 1000 可写，然后使用 `persistence.existingClaim` 指向该 PVC 启动。同一 PVC 不可同时交给两个 release。

## 6. 打包、卸载与重新安装

```bash
make helm-package
# 输出 dist/charts/huobao-drama-0.1.0.tgz；可直接安装该压缩包。
helm upgrade --install huobao-drama dist/charts/huobao-drama-0.1.0.tgz \
  --namespace huobao-drama --create-namespace \
  --values "$HOME/huobao-deploy/values.yaml" --wait --timeout 10m

helm -n huobao-drama uninstall huobao-drama
```

默认保留 Chart 创建的 PVC，避免卸载误删数据。重新安装时在配置中加入 `persistence.existingClaim: huobao-drama`（若自定义了 release/fullname，则填写实际 PVC 名称）。保留 PVC 会成为需要人工管理的资源。不要直接删除 namespace，namespace 删除会连同 PVC 一并删除；最终是否能找回磁盘取决于 PV 回收策略。只有确认数据无需保留时才手工删除 PVC，或事先在 Helm 升级中设置 `persistence.retain=false` 后再卸载。

已有 PVC 的容量、存储类、生命周期由管理员维护。新建 PVC 后不要直接修改 storageClass/accessModes 等不可变字段；扩容需存储类支持 `allowVolumeExpansion`，且只能增大容量。

## 7. 排查

```bash
kubectl -n huobao-drama get pods,svc,pvc,ingress
kubectl -n huobao-drama logs deployment/huobao-drama --tail=200
kubectl -n huobao-drama describe pod -l app.kubernetes.io/instance=huobao-drama
kubectl -n huobao-drama get events --sort-by=.lastTimestamp
```

| 现象 | 优先检查 |
| --- | --- |
| PVC Pending | 默认 StorageClass、容量/配额、预创建 PV；WaitForFirstConsumer 需结合 Pod 调度检查 |
| ImagePullBackOff | 镜像仓库和 tag、私有仓库 Secret、节点网络 |
| exec format error | 镜像架构是否与节点一致，改用多架构镜像或正确的 PLATFORM |
| SQLite/workspace 写入权限错误 | 存储驱动是否支持 fsGroup，已有数据是否允许 UID/GID 1000 写入 |
| Ingress 404/502、上传 413、AI 请求超时 | ingressClass、host、Service、TLS，以及 Controller 上传限制/超时/SSE 缓冲配置 |
| Seedance 无法读取参考素材 | `config.publicBaseUrl`、公网 DNS、TLS、`/static` 访问控制 |
| Pod OOMKilled 或视频处理较慢 | 调整 resources，检查媒体大小与节点磁盘空间 |

模板校验可离线执行：`make helm-lint`、`make helm-template`。这些检查不等同于实际集群的 admission、CSI 或 Ingress 验证。策略与命令参考：[Kubernetes Deployment](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)、[Helm lint](https://helm.sh/docs/helm/helm_lint/)。
