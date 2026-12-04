import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareGenerationTasks } from '../app/utils/generation-task-list.js'

test('running tasks stay above newer failures, queued tasks and completed merges', () => {
  const rows = [
    { key: 'failed', id: 6, status: 'failed', createdAt: '2026-12-04T10:00:00Z' },
    { key: 'merge', id: 3, status: 'processing', createdAt: '2026-12-03T09:00:00Z' },
    { key: 'image', id: 2, status: 'processing', createdAt: '2026-12-03T10:00:00Z' },
    { key: 'video', id: 1, status: 'queued', createdAt: '2026-12-03T08:00:00Z' },
    { key: 'pending-merge', id: 4, status: 'pending', createdAt: '2026-12-03T07:00:00Z' },
    { key: 'done', id: 5, status: 'completed', createdAt: '2026-12-04T09:00:00Z' },
  ]
  assert.deepEqual(rows.sort(compareGenerationTasks).map(r => r.key), ['image', 'merge', 'video', 'pending-merge', 'failed', 'done'])
})

test('tasks created in the same second have deterministic newest-ID ordering', () => {
  const rows = [1, 4, 2].map(id => ({ id, status: 'processing', createdAt: '2026-12-04T10:00:00Z' }))
  assert.deepEqual(rows.sort(compareGenerationTasks).map(r => r.id), [4, 2, 1])
})

test('a completed task moves back into history while an older running task remains on top', () => {
  const old = { id: 1, status: 'processing', createdAt: '2026-12-03T10:00:00Z' }
  const recent = { id: 2, status: 'processing', createdAt: '2026-12-04T10:00:00Z' }
  assert.deepEqual([old, recent].sort(compareGenerationTasks), [recent, old])
  recent.status = 'completed'
  assert.deepEqual([old, recent].sort(compareGenerationTasks), [old, recent])
})
