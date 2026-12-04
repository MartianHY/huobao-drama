/** 服务启动时读取；0 表示视频轮询不限总时长，单次 HTTP 请求仍有超时。 */
function setting(name: string, fallback: number, minimum = 1): number {
  const raw = process.env[name]?.trim()
  const value = raw ? Number(raw) : NaN
  return Number.isSafeInteger(value) && value >= minimum ? value : fallback
}

export const generationPolicy = {
  concurrency: {
    image: setting('HUOBAO_IMAGE_CONCURRENCY', 4),
    video: setting('HUOBAO_VIDEO_CONCURRENCY', 2),
  },
  requestTimeoutMs: setting('HUOBAO_GENERATION_REQUEST_TIMEOUT_MS', 600_000),
  videoPollTimeoutMs: setting('HUOBAO_VIDEO_POLL_TIMEOUT_MS', 0, 0),
}
