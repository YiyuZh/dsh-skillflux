// Read dsh --dump-config (or --dump-default-config) from stdin. Emit ONLY a
// Cordis overlay for stock consumers. YAML nodes preserve the loader's !!js
// expressions. Store the output privately if deriving it from a user profile.
import { readFileSync } from 'node:fs'
import { Document, isMap, isSeq, parseDocument } from 'yaml'

const runtime = parseDocument(readFileSync(0, 'utf8'), { logLevel: 'silent' })
if (runtime.errors.length || !isSeq(runtime.contents)) throw new Error('expected a DSH entry list on stdin')
const overlay = new Document()
const entries = overlay.createNode([])
const stock = '@deepseek-ai/dsh-tool-skill'
const preset = '@deepseek-ai/dsh-agent-preset'
let skipped = 0
function disableStock(rows) {
  if (!isSeq(rows)) return 0
  let count = 0
  for (const row of rows.items) {
    if (!isMap(row)) continue
    if (row.get('id') === 'tool-skill' && row.get('name') === stock) {
      if (row.get('disabled') === true) continue
      row.set('disabled', true)
      count++
    } else if (row.get('name') === 'cordis:group') {
      count += disableStock(row.get('config', true))
    }
  }
  return count
}
for (const row of runtime.contents.items) {
  if (!isMap(row) || row.get('name') !== preset || row.get('disabled') === true) continue
  const config = row.get('config', true)
  if (!isMap(config)) continue
  const updated = config.clone()
  const count = disableStock(updated.get('plugins', true))
  if (!count) continue
  const patch = overlay.createNode({ id: row.get('id'), name: preset })
  patch.set('config', updated)
  entries.items.push(patch)
  skipped += count
}
if (!skipped) throw new Error('no active stock skill consumer in a top-level DSH agent preset')
overlay.contents = entries
process.stdout.write(overlay.toString({ lineWidth: 0 }))
