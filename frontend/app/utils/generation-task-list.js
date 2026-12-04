// 生成中 → 排队中 → 历史记录；同组按创建时间倒序，同秒任务以编号兜底。
function taskPriority(status) {
  if (status === 'processing') return 0
  if (status === 'queued' || status === 'pending') return 1
  return 2
}

export function compareGenerationTasks(a, b) {
  return taskPriority(a.status) - taskPriority(b.status)
    || String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    || b.id - a.id
    || String(a.key || '').localeCompare(String(b.key || ''))
}
