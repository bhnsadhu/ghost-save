const $ = selector => document.querySelector(selector)
const node = (tag, text, className) => {
  const el = document.createElement(tag)
  if (text != null) el.textContent = text
  if (className) el.className = className
  return el
}
const token = location.hash.slice(1)
const local = location.hostname === '127.0.0.1' && (location.pathname === '/' || /^[a-f0-9]{64}$/.test(token))
const labels = { all: 'All', git: 'Git', editor: 'VS Code', sessions: 'Sessions' }
const states = { missing: 'Missing on disk', unknown: 'Original path unknown', changed: 'Changed on disk', unavailable: 'Comparison unavailable' }
const nameOf = item => item.path || 'Unnamed · ' + item.sha256.slice(0, 8)
const originOf = item => item.origins.map(o => labels[o.source]).join(' + ')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const date = item => item.timestamp ? new Date(item.timestamp).toLocaleString('en-US',
  { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'Undated'
const downloadName = item => item.path?.split('/').at(-1) || 'recovered-' + item.sha256.slice(0, 12) + '.txt'
const sourceText = item => item.rows.filter(row => row.kind !== 'remove').map(row => row.text).join('\n')
let data, selected, source = 'all', queryVersion = 0, requestVersion = 0, debounce
let view = 'diff', saving = false
const mobile = matchMedia('(max-width: 700px)')

async function api(payload) {
  const response = await fetch('/api', { method: 'POST', headers: {
    'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
  }, body: JSON.stringify(payload) })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error)
  return result
}

function message(title, lines, success = false) {
  $('#heading').textContent = title
  $('#happy').hidden = !success
  $('#notes').replaceChildren(...lines.map(line => node('p', line)))
  if (!$('dialog').open) $('dialog').showModal()
}
const explain = error => error instanceof TypeError ? 'The viewer lost its connection. Restart GhostSave from your terminal.' : error.message
const reportError = error => message('Something went wrong', [explain(error)])
$('#close').onclick = $('#ok').onclick = () => $('dialog').close()
$('dialog').onclick = event => { if (event.target === $('dialog')) $('dialog').close() }
$('#report').onclick = () => message('Scan details', [
  ...data.sources.map(({ source, status, message, skipped }) =>
    labels[source] + ' · ' + status + ' — ' + message + (skipped ? ' Skipped ' + skipped + '.' : '')),
  data.unchanged + ' unchanged · ' + data.filtered + ' filtered',
  local ? 'Only retained copies can be recovered. Review your export before using it.' :
    'Sample project only. Try searching for shipping. The never-saved launchDiscount function has no surviving copy.',
])
$('#hash').onclick = () => message(nameOf(selected), [
  ...selected.origins.map(o => o.detail + (o.objectId ? ' · ' + o.objectId : '')),
  selected.timestamp ? new Date(selected.timestamp).toLocaleString() : 'No recorded date',
  states[selected.state] + ' · ' + selected.size.toLocaleString() + ' bytes',
  'SHA-256 · ' + selected.sha256,
])
$('#back').onclick = () => { document.body.classList.remove('detail'); $('[aria-current="true"]')?.focus() }

function renderCode() {
  const hasDiff = selected.state === 'changed'
  const diff = hasDiff && view === 'diff'
  $('#diff').hidden = !hasDiff
  $('#diff').setAttribute('aria-pressed', diff)
  $('#source').setAttribute('aria-pressed', !diff)
  const fragment = document.createDocumentFragment()
  let added = 0, removed = 0
  for (const { kind, text, oldLine, newLine } of selected.rows) {
    if (!diff && kind === 'remove') continue
    const row = node('div', null, diff ? kind : 'equal')
    if (diff) row.append(node('i', oldLine))
    row.append(node('i', newLine))
    if (diff) {
      row.append(node('b', { add: '+', remove: '−', equal: '' }[kind]))
      if (kind === 'add') added++
      if (kind === 'remove') removed++
    }
    row.append(node('code', text))
    fragment.append(row)
  }
  $('#delta').replaceChildren(...(diff ? [node('span', '+' + added, 'plus'), node('span', '−' + removed, 'minus')] : []))
  $('#code').replaceChildren(fragment)
  $('#code').scrollTo(0, 0)
  $('#extra').textContent = selected.truncated ? 'Partial preview · export includes the full file' :
    diff ? 'Current vs. recovered' : states[selected.state]
}
$('#source').onclick = () => { view = 'file'; renderCode() }
$('#diff').onclick = () => { view = 'diff'; renderCode() }

async function choose(item, open = false) {
  const version = ++requestVersion
  $('#save').disabled = true
  try {
    const result = local ? await api({ action: 'preview', id: item.id }) : data.previews[item.id]
    if (version !== requestVersion) return
    selected = result
    for (const el of $('#files').children) el.setAttribute('aria-current', el.dataset.id === item.id)
    $('#blank').hidden = true
    $('#review').hidden = false
    $('#filename').textContent = nameOf(item)
    $('#meta').textContent = originOf(item) + ' · ' + date(item) + ' · ' + item.size.toLocaleString() + ' B'
    view = 'diff'
    renderCode()
    if (open) {
      document.body.classList.add('detail')
      if (mobile.matches) $('#back').focus()
    }
  } catch (error) {
    if (version === requestVersion) reportError(error)
  } finally {
    if (version === requestVersion) $('#save').disabled = saving
  }
}

function fileButton(item) {
  const button = node('button')
  button.dataset.id = item.id
  button.setAttribute('aria-current', selected?.id === item.id)
  const line = node('div', null, 'entry')
  line.append(node('strong', nameOf(item)), node('small', { missing: 'Missing', unknown: 'Git object',
    unavailable: 'Saved', changed: 'Changed' }[item.state], item.state))
  button.append(line, node('span', originOf(item) + ' · ' + date(item)))
  button.onclick = () => choose(item, true)
  return button
}

async function filter() {
  // A preview requested under an earlier filter can no longer select a file.
  requestVersion++
  $('#save').disabled = true
  const seq = ++queryVersion
  const query = $('#search').value.trim().toLowerCase()
  for (const el of $('#filters').children) el.setAttribute('aria-pressed', el.dataset.source === source)
  let items = data.entries.filter(e => source === 'all' || e.origins.some(o => o.source === source))
  if (query) {
    if (local) {
      const { ids } = await api({ action: 'search', query })
      if (queryVersion !== seq) return
      const hits = new Set(ids)
      items = items.filter(item => hits.has(item.id))
    } else {
      items = items.filter(e => [e.path, sourceText(data.previews[e.id]), e.sha256,
        ...e.origins.map(o => o.detail + ' ' + (o.objectId || ''))].some(s => s?.toLowerCase().includes(query)))
    }
  }
  $('#count').textContent = items.length
  $('#files').replaceChildren(...items.map(fileButton))
  if (!items.length) {
    selected = null
    requestVersion++
    $('#review').hidden = true
    $('#blank').hidden = false
    const why = data.entries.length ? 'Try another word or source.' : 'No saved versions found. Check scan details to see which sources were available.'
    const empty = node('div', null, 'empty')
    const img = node('img')
    img.src = '/app/puzzled.webp'
    img.alt = ''
    empty.append(img, node('strong', data.entries.length ? 'No matches' : 'No versions found'), node('p', why))
    if (data.entries.length) {
      const reset = node('button', 'Clear filters')
      reset.onclick = () => { source = 'all'; $('#search').value = ''; filter().catch(reportError) }
      empty.append(reset)
    }
    $('#files').append(empty)
    $('#blank h2').textContent = data.entries.length ? 'Try searching the code' : 'No surviving copies found'
    $('#blank p').textContent = data.entries.length
      ? 'A function name or comment can find a saved copy even when Git lost the filename.'
      : 'Check Scan details for missing histories, skipped files and scan limits.'
  } else if (!items.some(item => item.id === selected?.id)) {
    await choose(items[0])
  } else {
    $('#save').disabled = saving
  }
}
$('#search').oninput = () => {
  queryVersion++
  clearTimeout(debounce)
  debounce = setTimeout(() => filter().catch(reportError), 120)
}

$('#save').onclick = async () => {
  const entry = selected
  saving = true
  const version = requestVersion
  $('#save').disabled = true
  try {
    if (local) {
      const result = await api({ action: 'export', id: entry.id })
      message('Copy saved', ['Ghost verified the saved file against the original snapshot.', result.files[0].path,
        'Your project is unchanged.'], true)
    } else {
      // WebKit checks iframe blob downloads against frame-src. Use the hosting
      // page for the download. In the standalone demo, parent is this window.
      const link = window.parent.document.createElement('a')
      link.href = URL.createObjectURL(new Blob([sourceText(entry)], { type: 'text/plain' }))
      link.download = downloadName(entry)
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 15_000)
      message('Sample download started', [link.download, 'To search your own project, run this in its folder.',
        'npx github:bhnsadhu/ghost-save'], true)
    }
  } catch (error) { reportError(error) }
  finally {
    saving = false
    if (version === requestVersion || $('#files [aria-current=true]')) $('#save').disabled = false
  }
}

async function start() {
  $('#home').hidden = local || self !== top
  $('#mode').textContent = local ? 'Local scan' : 'Sample project'
  if (local) {
    do {
      data = await api({ action: 'list' })
      if (data.pending) await wait(350)
    } while (data.pending)
  } else {
    $('#sub').textContent = 'Opening the sample project'
    $('#save span').textContent = 'Download sample'
    data = await fetch('/app/sample.json').then(r => r.json())
  }
  $('#project').textContent = data.name
  if (data.sources.some(s => s.status !== 'done' || s.skipped)) $('#report').textContent = 'Scan details •'
  for (const key of ['all', ...data.sources.map(s => s.source)]) {
    const button = node('button', labels[key])
    button.dataset.source = key
    button.onclick = () => { source = key; filter().catch(reportError) }
    $('#filters').append(button)
  }
  $('#intro').hidden = true
  $('main').hidden = false
  await filter()
}
start().catch(error => {
  $('#intro h2').textContent = local ? 'Couldn’t open this scan' : 'Couldn’t open the sample'
  $('#sub').textContent = local ? explain(error) : 'Check your connection and reload this page.'
  $('#intro img').src = '/app/puzzled.webp'
})
