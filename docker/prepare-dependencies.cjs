// 仅调整镜像内的 manifest/lock，不修改开发及桌面版使用的依赖。
const fs = require('node:fs')

const mode = process.argv[2]
if (!['frontend', 'backend'].includes(mode)) throw new Error('Expected frontend or backend')
const registry = new URL(process.env.npm_config_registry || 'https://registry.npmjs.org')
if (!['http:', 'https:'].includes(registry.protocol)) throw new Error('Expected an HTTP(S) npm registry')
const registryBase = registry.href.replace(/\/$/, '')
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'))
const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'))

for (const entry of Object.values(lock.packages || {})) {
  if (!entry.resolved) continue
  if (entry.resolved.startsWith('https://registry.npmjs.org/')) {
    // 保留精确 tarball 路径与 integrity，直接走所选 registry，避免重新查询全部元数据。
    entry.resolved = registryBase + entry.resolved.slice('https://registry.npmjs.org'.length)
  } else {
    // 历史私有 registry 地址可能需要本机凭据，让 npm 从所选源重新解析。
    delete entry.resolved
  }
}

if (mode === 'backend') {
  // 容器使用系统 FFmpeg，避免 GitHub postinstall 下载及 ffprobe 多平台二进制包。
  for (const name of ['ffmpeg-static', 'ffprobe-static']) delete manifest.dependencies[name]
  // tsx 是容器生产入口；沿用 lockfile 中版本，省去 prune 后再安装。
  manifest.dependencies.tsx = manifest.devDependencies.tsx
  delete manifest.devDependencies.tsx
  fs.writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\n')
  // 后续 npm install --package-lock-only 负责更新依赖图与 dev 标记。
}
fs.writeFileSync('package-lock.json', JSON.stringify(lock, null, 2) + '\n')
