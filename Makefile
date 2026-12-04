.DEFAULT_GOAL := help

DOCKER ?= docker
HELM ?= helm
IMAGE_REPOSITORY ?= harbor.netnic.cn/ai-hub/huobao-drama
VERSION ?= dev
IMAGE_TAG ?= $(VERSION)
IMAGE := $(IMAGE_REPOSITORY):$(IMAGE_TAG)
DOCKERFILE ?= Dockerfile
PLATFORM ?=
PLATFORMS ?= linux/amd64,linux/arm64
APT_MIRROR ?= http://mirrors.tuna.tsinghua.edu.cn
NPM_REGISTRY ?= https://registry.npmjs.org
NPM_FETCH_TIMEOUT ?= 60000
DOCKER_BUILD_ARGS ?=
IMAGE_BUILD_ARGS = --build-arg "HUOBAO_VERSION=$(VERSION)" --build-arg "APT_MIRROR=$(APT_MIRROR)" --build-arg "NPM_REGISTRY=$(NPM_REGISTRY)" --build-arg "NPM_FETCH_TIMEOUT=$(NPM_FETCH_TIMEOUT)"
CHART ?= charts/huobao-drama
RELEASE ?= huobao-drama
NAMESPACE ?= huobao-drama
VALUES ?=
CHART_OUTPUT ?= dist/charts
deployTimeout ?= 15m
imagePullSecret ?= harbor-secret

.PHONY: help docker docker-push docker-multiarch helm-lint helm-template helm-package deploy deployRelease

help: ## 显示命令及常用参数
	@awk 'BEGIN {FS = ":.*## "; print "用法: make <target> [VARIABLE=value]"} /^[a-zA-Z-]+:.*## / {printf "  %-20s %s\n", $$1, $$2}' $(MAKEFILE_LIST)
	@echo '镜像: IMAGE_REPOSITORY=harbor.netnic.cn/ai-hub/huobao-drama VERSION=dev IMAGE_TAG=$$(VERSION)'
	@echo '构建: PLATFORM=linux/amd64 APT_MIRROR=http://mirrors.tuna.tsinghua.edu.cn DOCKER_BUILD_ARGS=...'
	@echo 'npm: NPM_REGISTRY=https://registry.npmjs.org NPM_FETCH_TIMEOUT=60000（毫秒）'
	@echo 'Helm: VALUES=/path/to/values.yaml RELEASE=huobao-drama NAMESPACE=huobao-drama'
	@echo '部署: make deploy 默认使用拉取后的 Git 提交号，也可指定 VERSION=20261204-2'

# 拉取后重新读取 Makefile，确保默认版本取自更新后的 HEAD。
deploy: ## 拉取代码、构建推送并升级现有 Helm release（保留线上配置）
	git pull --ff-only
	$(MAKE) deployRelease

# 仅部署流程覆盖 dev 默认值；命令行 VERSION 仍优先。
deployRelease: VERSION = $(shell git rev-parse --short=12 HEAD)
deployRelease:
	$(MAKE) docker VERSION="$(VERSION)" IMAGE_TAG="$(IMAGE_TAG)"
	$(HELM) upgrade "$(RELEASE)" "$(CHART)" --namespace "$(NAMESPACE)" --reuse-values \
	  --set-string 'image.repository=$(IMAGE_REPOSITORY)' --set-string 'image.tag=$(IMAGE_TAG)' \
	  --set-string 'image.digest=' --set-string 'imagePullSecrets[0].name=$(imagePullSecret)' \
	  --wait --timeout "$(deployTimeout)"

docker: ## 构建并推送单架构镜像到自建仓库（需先 docker login）
	$(DOCKER) build --file "$(DOCKERFILE)" --tag "$(IMAGE)" $(if $(PLATFORM),--platform "$(PLATFORM)") $(IMAGE_BUILD_ARGS) $(DOCKER_BUILD_ARGS) .
	$(DOCKER) push "$(IMAGE)"

docker-push: ## 单独推送本地已有镜像（make docker 已包含推送）
	$(DOCKER) push "$(IMAGE)"

docker-multiarch: ## 使用 buildx 构建并推送 amd64/arm64 镜像（需先 docker login）
	$(DOCKER) buildx build --file "$(DOCKERFILE)" --platform "$(PLATFORMS)" --tag "$(IMAGE)" $(IMAGE_BUILD_ARGS) $(DOCKER_BUILD_ARGS) --push .

helm-lint: ## 严格检查 Helm Chart，可通过 VALUES 指定覆盖文件
	$(HELM) lint "$(CHART)" --strict $(if $(VALUES),--values "$(VALUES)")

helm-template: ## 渲染 Kubernetes YAML 到标准输出（不连接集群）
	@$(HELM) template "$(RELEASE)" "$(CHART)" --namespace "$(NAMESPACE)" $(if $(VALUES),--values "$(VALUES)")

helm-package: helm-lint ## 打包 Chart 到 dist/charts，可通过 CHART_OUTPUT 覆盖
	@mkdir -p "$(CHART_OUTPUT)"
	$(HELM) package "$(CHART)" --destination "$(CHART_OUTPUT)"
