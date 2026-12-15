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
