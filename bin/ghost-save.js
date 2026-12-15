#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, parse, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import manifest from '../package.json' with { type: 'json' }
import { createDemo } from '../src/demo.js'
import { checkParent } from '../src/export.js'
import { scanProject } from '../src/scan.js'
import { startServer } from '../src/server.js'

const help = `GhostSave finds lost drafts in local Git and VS Code history.

  ghost-save [path]          Scan a project, defaulting to the current folder
  ghost-save scan [path]     Same as above
  ghost-save demo            Explore a disposable sample project

  --git-only                 Skip editor and session history
  --sessions                 Include confirmed writes from local session history
  --output <folder>          Export copies into an existing folder outside the project
                             Defaults to Downloads, then your home folder
  --no-open                  Print the local URL without opening a browser
  --json                     Print metadata only and exit without a server
  -h, --help                 Show this help
  -v, --version              Show the installed version

The viewer only writes copies when you export them. Press Ctrl+C to stop it.`

class UsageError extends Error {}

function argumentsForScan() {
  let parsed
  try {
    parsed = parseArgs({ allowPositionals: true, options: {
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
      'no-open': { type: 'boolean' }, json: { type: 'boolean' },
      'git-only': { type: 'boolean' }, sessions: { type: 'boolean' }, output: { type: 'string' },
    } })
  } catch {
    throw new UsageError('Invalid option. Run ghost-save --help for usage.')
  }
  const { values, positionals } = parsed
  if (values.help || values.version) return values
  const demo = positionals[0] === 'demo'
  if (demo || positionals[0] === 'scan') positionals.shift()
  if (positionals.length > (demo ? 0 : 1) || positionals[0] === '' || values.output === '') {
    throw new UsageError('Expected one project folder. Run ghost-save --help for usage.')
  }
  if (demo && (values.sessions || values['git-only'])) {
    throw new UsageError('The demo always uses its own sample histories.')
  }
  if (values.sessions && values['git-only']) throw new UsageError('Choose either --sessions or --git-only.')
  return { ...values, demo, path: positionals[0] ?? process.cwd() }
}

async function projectFolder(path) {
  const project = await realpath(resolve(path)).catch(() => null)
  if (!project || !(await stat(project)).isDirectory()) {
    throw new UsageError('Choose an existing project folder.')
  }
  const home = await realpath(homedir()).catch(() => resolve(homedir()))
  if (project === parse(project).root || !relative(home, project)) {
    throw new UsageError('Choose a specific project folder below the filesystem root or home folder.')
  }
  return project
}

async function outputFolder(output, project) {
  const options = output ? [output] : [join(homedir(), 'Downloads'), homedir()]
  for (const path of options) {
    const folder = await checkParent(path, project, []).catch(() => null)
    if (folder) return folder
  }
  throw new UsageError('Use --output with an existing folder outside the project and history folders.')
}

function openViewer(url, signal) {
  const [command, ...args] = process.platform === 'darwin' ? ['open', url]
    : process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
    : ['xdg-open', url]
  execFile(command, args, { signal, windowsHide: true }, error => {
    if (error && !signal.aborted) console.error('Open the local link above in your browser.')
  })
}

async function run() {
  const options = argumentsForScan()
  if (options.help) return console.log(help)
  if (options.version) return console.log(manifest.version)
  const controller = new AbortController()
  const { signal } = controller
  const { promise: closed, resolve: onClose } = Promise.withResolvers()
  function stop() {
    controller.abort()
    onClose()
  }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const name of signals) process.on(name, stop)
  let demo, scan, server
  try {
    if (options.demo) demo = await createDemo()
    const project = demo?.project ?? await projectFolder(options.path)
    const destination = !options.json || options.output ? await outputFolder(options.output, project) : null
    signal.throwIfAborted()
    scan = scanProject({
      project, signal, gitOnly: options['git-only'], sessions: options.demo || options.sessions,
      editorRoot: demo?.editorRoot, sessionsRoot: demo?.sessionsRoot,
    })
    if (options.json) {
      const result = await scan
      signal.throwIfAborted()
      console.log(JSON.stringify(result.list(), null, 2))
      return
    }
    server = await startServer({ scan, destination, onClose })
    signal.throwIfAborted()
    console.log(`GhostSave is running locally. Keep this link private.\n${server.url}\nPress Ctrl+C to stop.`)
    if (!options['no-open']) openViewer(server.url, signal)
    await closed
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    controller.abort()
    await Promise.allSettled([server?.close(), scan])
    await demo?.cleanup()
    for (const name of signals) process.off(name, stop)
  }
}

try {
  await run()
} catch (error) {
  const message = error instanceof UsageError ? error.message
    : 'Could not start the scan. Check that the folder is readable and Git is available.'
  console.error(`GhostSave — ${message}`)
  process.exitCode = 1
}
