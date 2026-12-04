import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { eq } from 'drizzle-orm'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'huobao-task-deletion-'))
process.env.SQLITE_PATH = path.join(root, 'test.sqlite3')
process.env.HUOBAO_DATA_DIR = root
process.env.STORAGE_PATH = path.join(root, 'static')
process.env.MYSQL_AUTO_IMPORT = 'false'
process.env.FFMPEG_BIN = '/usr/bin/false'
process.env.FFPROBE_BIN = '/usr/bin/false'
const { db, schema } = await import('../src/db/index.ts')
const tasks = (await import('../src/routes/tasks.ts')).default
const merges = (await import('../src/routes/merge.ts')).default
const ts = new Date().toISOString()

test('deleting a failed video removes its record while preserving media and storyboard results', async () => {
  const file = path.join(root, 'static/videos/existing.mp4')
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, 'existing media')
  const sb = db.insert(schema.storyboards).values({ episodeId: 1, storyboardNumber: 1,
    videoUrl: 'static/videos/existing.mp4', createdAt: ts, updatedAt: ts }).returning().get()
  const row = db.insert(schema.sysTask).values({ type: 'video', storyboardId: sb.id, status: 'failed',
    taskId: 'upstream-known', resultUrl: 'https://example.test/video', localPath: 'static/videos/existing.mp4',
    createdAt: ts, updatedAt: ts }).returning().get()
  const response = await tasks.request(`/${row.id}?failed_only=true`, { method: 'DELETE' })
  assert.equal(response.status, 200)
  assert.equal(db.select().from(schema.sysTask).where(eq(schema.sysTask.id, row.id)).get(), undefined)
  assert.equal((await (await tasks.request(`/${row.id}`)).json() as any).data, null)
  assert.equal(await fs.readFile(file, 'utf8'), 'existing media')
  assert.equal(db.select().from(schema.storyboards).where(eq(schema.storyboards.id, sb.id)).get()!.videoUrl, 'static/videos/existing.mp4')
  assert.equal((await tasks.request(`/${row.id}?failed_only=true`, { method: 'DELETE' })).status, 200)
})

test('failed image entries can be removed; stale delete actions cannot remove queued, running, recovered or completed tasks', async () => {
  const failed = db.insert(schema.sysTask).values({ type: 'image', status: 'failed', createdAt: ts, updatedAt: ts }).returning().get()
  assert.equal((await tasks.request(`/${failed.id}?failed_only=true`, { method: 'DELETE' })).status, 200)
  for (const values of [
    { status: 'processing', stage: 'queued' },
    { status: 'processing', stage: 'submitting' },
    { status: 'processing', stage: 'polling' },
    { status: 'completed', stage: 'completed' },
    { status: 'cancelled', stage: 'queued' },
  ]) {
    const row = db.insert(schema.sysTask).values({ type: 'image', ...values, createdAt: ts, updatedAt: ts }).returning().get()
    const response = await tasks.request(`/${row.id}?failed_only=true`, { method: 'DELETE' })
    assert.equal(response.status, 400)
    assert.equal(db.select().from(schema.sysTask).where(eq(schema.sysTask.id, row.id)).get()!.status, values.status)
  }
  const recovered = db.insert(schema.sysTask).values({ type: 'video', status: 'failed', createdAt: ts, updatedAt: ts }).returning().get()
  db.update(schema.sysTask).set({ status: 'processing', stage: 'polling' }).where(eq(schema.sysTask.id, recovered.id)).run()
  assert.equal((await tasks.request(`/${recovered.id}?failed_only=true`, { method: 'DELETE' })).status, 400)
})

test('deleting a failed merge removes it from history and latest status without touching completed records', async () => {
  const completed = db.insert(schema.videoMerges).values({ episodeId: 1, provider: 'ffmpeg', model: 'ffmpeg-concat-h264-aac', status: 'completed', mergedUrl: 'static/videos/keep.mp4', createdAt: ts }).returning().get()
  const failed = db.insert(schema.videoMerges).values({ episodeId: 1, provider: 'ffmpeg', model: 'ffmpeg-concat-h264-aac', status: 'failed', createdAt: ts }).returning().get()
  assert.equal((await merges.request(`/merges/${failed.id}`, { method: 'DELETE' })).status, 200)
  assert.ok(db.select().from(schema.videoMerges).where(eq(schema.videoMerges.id, failed.id)).get()!.deletedAt)
  const list = (await (await merges.request('/episodes/1/merges')).json() as any).data
  assert.deepEqual(list.map((r: any) => r.id), [completed.id])
  const latest = (await (await merges.request('/episodes/1/merge')).json() as any).data
  assert.equal(latest.id, completed.id)
  assert.equal(latest.merged_url, 'static/videos/keep.mp4')
  assert.equal((await merges.request(`/merges/${failed.id}`, { method: 'DELETE' })).status, 200)
  for (const status of ['completed', 'processing', 'pending']) {
    const row = db.insert(schema.videoMerges).values({ episodeId: 1, provider: 'ffmpeg', model: 'ffmpeg-concat-h264-aac', status, createdAt: ts }).returning().get()
    assert.equal((await merges.request(`/merges/${row.id}`, { method: 'DELETE' })).status, 400)
    assert.equal(db.select().from(schema.videoMerges).where(eq(schema.videoMerges.id, row.id)).get()!.deletedAt, null)
  }
})

test.after(async () => { await fs.rm(root, { recursive: true, force: true }) })
