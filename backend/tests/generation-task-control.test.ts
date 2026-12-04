import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import { eq } from 'drizzle-orm'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'huobao-task-control-'))
process.env.SQLITE_PATH = path.join(root, 'tasks.sqlite3')
process.env.HUOBAO_DATA_DIR = root
process.env.STORAGE_PATH = path.join(root, 'static')
process.env.MYSQL_AUTO_IMPORT = 'false'
process.env.FFMPEG_BIN = '/usr/bin/false'
process.env.FFPROBE_BIN = '/usr/bin/false'
process.env.HUOBAO_VIDEO_CONCURRENCY = '1'
process.env.HUOBAO_IMAGE_CONCURRENCY = '1'
const { db, schema } = await import('../src/db/index.ts')
const { generateImage, generateVideo, cancelGenerationTask, retryGenerationTask, resumeInterruptedTasks } = await import('../src/services/generation.ts')
const { generationPolicy } = await import('../src/services/generation-policy.ts')
const route = (await import('../src/routes/tasks.ts')).default
const ts = new Date().toISOString()
const config = db.insert(schema.aiServiceConfigs).values({ serviceType: 'video', provider: 'minimax', name: 'test',
  baseUrl: 'https://generation.test', apiKey: 'test-only', model: '["MiniMax-H3"]', createdAt: ts, updatedAt: ts }).returning().get()
const row = (id: number) => db.select().from(schema.sysTask).where(eq(schema.sysTask.id, id)).get()!
const submissions: any[] = []
const imageConfig = db.insert(schema.aiServiceConfigs).values({ serviceType: 'image', provider: 'openai', name: 'test-image',
  baseUrl: 'https://generation.test', apiKey: 'test-only', model: '["gpt-image-2"]', createdAt: ts, updatedAt: ts }).returning().get()
const imageSubmissions: any[] = []
const imageReplies: Array<() => void> = []
const videoReplies: Array<() => void> = []
let mode: 'hold' | 'sync' | 'async' = 'hold', queries = 0, ready = false
const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = String(input)
  if (url.includes('/images/generations')) {
    imageSubmissions.push(JSON.parse(String(init!.body)))
    return await new Promise<Response>(resolve => imageReplies.push(() => resolve(Response.json({ data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }] }))))
  }
  if (init?.method === 'POST') {
    submissions.push(JSON.parse(String(init.body)))
    if (mode === 'hold') return await new Promise<Response>((resolve, reject) => {
      videoReplies.push(() => resolve(Response.json({ task: { id: 'original-upstream', status: 'succeeded', content: { url: 'https://generation.test/content' } } })))
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
    })
    if (mode === 'async') return Response.json({ task_id: 'original-upstream' })
    return Response.json({ task: { id: 'original-upstream', status: 'succeeded', duration: 12, content: { url: 'https://generation.test/content' } } })
  }
  if (url.includes('/query/')) {
    queries++
    return Response.json({ task: { status: ready ? 'succeeded' : 'queued', content: ready ? { url: 'https://generation.test/content' } : {} } })
  }
  return new Response(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(32)]))
}
async function settle() { for (let i = 0; i < 12; i++) await turn() }
async function until(check: () => boolean) {
  const end = Date.now() + 5000
  while (Date.now() < end) { if (check()) { await settle(); return }; await turn() }
  assert.fail('task state did not settle')
}
function seed(values: Record<string, any> = {}) {
  return db.insert(schema.sysTask).values({ type: 'video', provider: 'minimax', configId: config.id,
    configBaseUrl: config.baseUrl, prompt: 'retained prompt', model: 'MiniMax-H3', status: 'failed',
    params: '{"duration":8,"aspectRatio":"9:16"}', createdAt: ts, updatedAt: ts, ...values }).returning().get()
}

test('FIFO queue cancels only unsubmitted jobs and rejects cancellation after submission', async () => {
  const a = await generateVideo({ prompt: 'first', configId: config.id })
  const b = await generateVideo({ prompt: 'second', configId: config.id })
  const c = await generateVideo({ prompt: 'third', configId: config.id })
  await until(() => submissions.length === 1)
  assert.equal(row(b).stage, 'queued'); assert.equal(row(c).stage, 'queued')
  const cancelled = await route.request(`/${b}/cancel`, { method: 'POST' })
  assert.equal(cancelled.status, 200)
  const rejected = await route.request(`/${a}/cancel`, { method: 'POST' })
  assert.equal(rejected.status, 400)
  assert.equal(row(a).status, 'processing')
  videoReplies.shift()!()
  await until(() => submissions.length === 2)
  assert.equal(submissions[1].content[0].text, 'third')
  assert.equal(row(a).status, 'completed'); assert.equal(row(b).status, 'cancelled')
  videoReplies.shift()!(); await until(() => row(c).status === 'completed')
  mode = 'sync'
  const retry = await route.request(`/${b}/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(retry.status, 200)
  const retried = (await retry.json() as any).data
  await until(() => row(retried.id).status === 'completed')
  assert.equal(row(b).status, 'cancelled')
  assert.equal(row(retried.id).prompt, 'second')
  assert.equal(row(retried.id).configId, config.id)
})

test('ambiguous submission requires explicit new-generation acknowledgement; concurrent retry submits once', async () => {
  const failed = seed({ stage: 'submitting', errorCode: 'submission_unknown' })
  await assert.rejects(retryGenerationTask(failed.id), /再次计费/)
  const before = submissions.length
  const results = await Promise.allSettled([retryGenerationTask(failed.id, true), retryGenerationTask(failed.id, true)])
  assert.equal(results.filter(r => r.status === 'rejected').length, 1)
  const id = (results.find(r => r.status === 'fulfilled') as PromiseFulfilledResult<number>).value
  await until(() => row(id).status === 'completed')
  assert.equal(submissions.length, before + 1)
  assert.equal(submissions.at(-1).duration, 8)
  assert.equal(submissions.at(-1).ratio, '9:16')
  assert.equal(row(failed.id).status, 'failed')
  await assert.rejects(cancelGenerationTask(id), /只有尚未提交/)
})

test('persisted queue resumes oldest first and never resubmits ambiguous in-flight work', async () => {
  mode = 'hold'
  const a = seed({ status: 'processing', stage: 'queued', prompt: 'restart-first' })
  const b = seed({ status: 'processing', stage: 'queued', prompt: 'restart-second' })
  const unknown = seed({ status: 'processing', stage: 'submitting' })
  const before = submissions.length
  await resumeInterruptedTasks()
  await until(() => submissions.length === before + 1)
  assert.equal(submissions.at(-1).content[0].text, 'restart-first')
  assert.equal(row(b.id).stage, 'queued')
  assert.equal(row(unknown.id).errorCode, 'submission_unknown')
  videoReplies.shift()!()
  await until(() => submissions.length === before + 2)
  assert.equal(submissions.at(-1).content[0].text, 'restart-second')
  videoReplies.shift()!(); await until(() => row(b.id).status === 'completed')
})

test('submitted video cannot be cancelled, keeps polling past 300 responses, and recovery reuses the upstream task', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  mode = 'async'; ready = false; queries = 0
  assert.equal(generationPolicy.videoPollTimeoutMs, 0)
  const id = await generateVideo({ prompt: 'long queue', configId: config.id })
  await settle()
  for (let i = 0; i < 302; i++) { t.mock.timers.tick(10_000); await settle() }
  assert.equal(queries, 302)
  assert.equal(row(id).status, 'processing')
  await assert.rejects(cancelGenerationTask(id), /只有尚未提交/)
  const before = submissions.length
  ready = true
  t.mock.timers.tick(10_000)
  await until(() => row(id).status === 'completed')
  const interrupted = seed({ stage: 'polling', taskId: 'original-upstream' })
  assert.equal(await retryGenerationTask(interrupted.id), interrupted.id)
  await settle(); t.mock.timers.tick(10_000)
  await until(() => row(interrupted.id).status === 'completed')
  assert.equal(submissions.length, before)
  assert.equal(row(id).taskId, 'original-upstream')
  t.mock.timers.reset()
})

test('queued image cancellation never submits; retry preserves target and request parameters', async () => {
  const blocker = await generateImage({ prompt: 'blocker', configId: imageConfig.id })
  await until(() => imageReplies.length === 1)
  const target = db.insert(schema.characters).values({ dramaId: 1, name: 'test', imageUrl: 'static/original.png', createdAt: ts, updatedAt: ts }).returning().get()
  const before = imageSubmissions.length
  const id = await generateImage({ characterId: target.id, dramaId: 1, prompt: 'original image prompt', configId: imageConfig.id, size: '1024x1024' })
  assert.equal(row(id).stage, 'queued')
  await cancelGenerationTask(id)
  assert.equal(imageSubmissions.length, before)
  assert.equal(row(id).status, 'cancelled')
  assert.equal(db.select().from(schema.characters).where(eq(schema.characters.id, target.id)).get()!.imageUrl, 'static/original.png')
  const retry = await retryGenerationTask(id)
  assert.equal(row(retry).stage, 'queued')
  imageReplies.shift()!()
  await until(() => row(blocker).status === 'completed' && imageReplies.length === 1)
  assert.equal(row(retry).characterId, target.id)
  assert.equal(row(retry).model, 'gpt-image-2')
  assert.equal(row(retry).params, row(id).params)
  assert.equal(imageSubmissions.at(-1).prompt, 'original image prompt')
  await assert.rejects(cancelGenerationTask(retry), /只有尚未提交/)
  imageReplies.shift()!(); await until(() => row(retry).status === 'completed')
})

test('queued recovery with an upstream ID or saved result cannot be cancelled', async () => {
  for (const known of [{ taskId: 'known' }, { resultUrl: 'https://generation.test/content' }]) {
    const task = seed({ status: 'processing', stage: 'queued', ...known })
    await assert.rejects(cancelGenerationTask(task.id), /只有尚未提交/)
    assert.equal(row(task.id).status, 'processing')
    db.update(schema.sysTask).set({ status: 'failed' }).where(eq(schema.sysTask.id, task.id)).run()
  }
})

test.after(async () => {
  for (const task of db.select().from(schema.sysTask).all()) if (task.status === 'processing' && task.stage === 'queued' && !task.taskId && !task.resultUrl) await cancelGenerationTask(task.id)
  for (const reply of [...videoReplies.splice(0), ...imageReplies.splice(0)]) reply()
  await settle()
  globalThis.fetch = originalFetch
  await fs.rm(root, { recursive: true, force: true })
})
