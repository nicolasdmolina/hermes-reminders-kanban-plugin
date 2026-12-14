// Run by render-host.mjs inside a Hermes checkout's own Vitest: every case drawn by the Desktop
// renderer a plugin gets as MessageTextContent, read once its cards and pictures have settled.
import { act, cleanup, render } from '@testing-library/react'
import { readFileSync, writeFileSync } from 'node:fs'

import { MessageTextContent } from '@/components/assistant-ui/markdown-text'

const tick = () => act(() => new Promise(resolve => setTimeout(resolve, 25)))

// File cards and local pictures arrive after the first paint: wait until the HTML stops moving.
async function settled(container) {
  let last = null
  let still = 0
  for (let turn = 0; turn < 400 && still < 8; turn += 1) {
    await tick()
    const now = container.innerHTML
    still = now === last ? still + 1 : 0
    last = now
  }
  if (still < 8) throw new Error('the host renderer never settled')
  return last
}

it('draws every case', async () => {
  const cases = JSON.parse(readFileSync(process.env.RK_HOST_CASES, 'utf8'))
  const drawn = []
  for (const item of cases) {
    const { container } = render(<MessageTextContent media={item.media !== false} previewOnly={Boolean(item.previewOnly)} text={item.text} />)
    drawn.push({ ...item, html: await settled(container) })
    cleanup()
  }
  writeFileSync(process.env.RK_HOST_OUT, `${JSON.stringify(drawn, null, 2)}\n`)
})
