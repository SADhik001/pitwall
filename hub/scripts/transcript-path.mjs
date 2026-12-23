import fs from 'node:fs'
import path from 'node:path'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

// Two terminals can share a checkout. Wait for this session's own file even if
// another session already has a transcript in the same project directory.
export function localTranscript(home, cwd, localId, claudeDir = path.join(home, '.claude')) {
  if (typeof localId !== 'string' || !uuid.test(localId)) return ''
  if (typeof cwd !== 'string' || !path.win32.isAbsolute(cwd)) return ''
  const project = cwd.replace(/[\\/]+$/, '').replace(/[^a-z0-9]/gi, '-')
  if (!project) return ''
  try {
    const dir = path.join(claudeDir, 'projects', project)
    const file = path.join(dir, localId + '.jsonl')
    return fs.lstatSync(dir).isDirectory() && fs.lstatSync(file).isFile() ? file : ''
  } catch { return '' }
}
