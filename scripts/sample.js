import { writeFile } from 'node:fs/promises'
import { createDemo } from '../src/demo.js'
import { scanProject } from '../src/scan.js'

const demo = await createDemo()
try {
  const scan = await scanProject({ ...demo, sessions: true })
  const data = scan.list()
  data.previews = Object.fromEntries(data.entries.map(({ id }) => [id, scan.preview(id)]))
  await writeFile(new URL('../public/app/sample.json', import.meta.url), JSON.stringify(data) + '\n')
} finally {
  await demo.cleanup()
}
