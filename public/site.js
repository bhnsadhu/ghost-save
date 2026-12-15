const copy = document.querySelector('.command')
const hint = document.querySelector('.hint')
const instructions = hint.textContent
let reset
copy.addEventListener('click', async () => {
  const code = copy.querySelector('code')
  clearTimeout(reset)
  try {
    await navigator.clipboard.writeText(code.textContent)
    hint.textContent = 'Copied! Paste it into a terminal in your project folder.'
    copy.classList.add('done')
  } catch {
    const selection = window.getSelection()
    selection.selectAllChildren(code)
    hint.textContent = 'Command selected. Use your keyboard to copy it.'
  }
  reset = setTimeout(() => {
    hint.textContent = instructions
    copy.classList.remove('done')
  }, 4000)
})

const movie = document.querySelector('#movie')
const video = movie.querySelector('video')
const cover = movie.querySelector('.cover')
const practice = document.querySelector('#practice')
const watch = document.querySelector('#watch')
const interactive = document.querySelector('#try')
const chapters = Array.from(movie.querySelectorAll('[data-time]'))

function showDemo(live) {
  if (live) video.pause()
  movie.hidden = live
  practice.hidden = !live
  watch.setAttribute('aria-pressed', String(!live))
  interactive.setAttribute('aria-pressed', String(live))
  document.querySelector('.showcase h2').textContent = live ? 'Find the missing code.' : 'Watch the recovery.'
}

async function playDemo(position) {
  showDemo(false)
  if (typeof position === 'number') video.currentTime = position
  video.controls = true
  cover.hidden = true
  try {
    await video.play()
  } catch {
    if (video.paused) cover.hidden = false
  }
}

watch.onclick = () => showDemo(false)
interactive.onclick = () => showDemo(true)
document.querySelector('.play').onclick = () => playDemo()
cover.onclick = () => playDemo()
cover.hidden = false
video.controls = false
video.onended = () => { cover.hidden = false; video.controls = false }
video.ontimeupdate = () => {
  const current = chapters.findLast(button => Number(button.dataset.time) <= video.currentTime + .02)
  for (const button of chapters) button.setAttribute('aria-current', String(button === current))
}
for (const button of chapters) {
  button.onclick = () => {
    playDemo(Number(button.dataset.time))
    const player = movie.querySelector('.player')
    const rect = player.getBoundingClientRect()
    if (rect.top < 0 || rect.bottom > innerHeight) player.scrollIntoView({block: 'center'})
  }
}
