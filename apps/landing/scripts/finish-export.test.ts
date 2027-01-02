import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { finishExport } from './finish-export'

const page = (address: string) =>
  `<html><script>x={params:{"locale":"en"},nav:{"pathname":"${address}","searchParams":[]}}</script></html>`

let root: string

const write = async (file: string, content: string) => {
  const target = `${root}/${file}`
  await mkdir(target.slice(0, target.lastIndexOf('/')), { recursive: true })
  await writeFile(target, content)
}
const read = (file: string) => readFile(`${root}/dist/client/${file}`, 'utf-8')

/** What `vinext build` leaves for a home page and one more page, each in two locales. */
const writeExport = async (more: object[] = []) => {
  const pages = ['/en', '/zh', '/en/download', '/zh/download']
  for (const address of pages) {
    await write(`dist/client${address}.html`, page(address))
    await write(`dist/client${address}.txt`, `data of ${address}`)
  }
  await write('dist/client/_headers', '/_next/static/*\n  Cache-Control: a\n')
  await write('dist/client/.vite/manifest.json', '{}')
  await write(
    'dist/server/vinext-prerender.json',
    JSON.stringify({
      routes: [
        ...pages.map((path) => ({
          route: path.endsWith('download') ? '/:locale/download' : '/:locale',
          path,
          status: 'rendered',
          headers: { link: '</a.css>; rel=preload; as="style"' },
        })),
        { route: '/404', status: 'rendered' },
        ...more,
      ],
    }),
  )
}

beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/finish-export-`)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('finishExport', () => {
  it('serves the default locale without its prefix as well', async () => {
    await writeExport()
    await finishExport(root)

    expect(await read('index.html')).toBe(page('/'))
    expect(await read('index.txt')).toBe('data of /en')
    expect(await read('download.html')).toBe(page('/download'))
    expect(await read('download.txt')).toBe('data of /en/download')
    // Both addresses stay
    expect(await read('en.html')).toBe(page('/en'))
    expect(await read('en/download.html')).toBe(page('/en/download'))
  })

  it('adds the headers of each page to those of the site', async () => {
    await writeExport()
    await finishExport(root)

    const rules = (await read('_headers')).trimEnd().split(/\n(?=\S)/)
    const link = '  Link: </a.css>; rel=preload; as="style"'
    const params = '  X-Vinext-Params: %7B%22locale%22%3A%22en%22%7D'

    expect(rules[0]).toBe('/_next/static/*\n  Cache-Control: a')
    for (const address of ['/', '/en', '/zh', '/download', '/zh/download']) {
      expect(rules).toContain(`${address}\n${link}`)
    }
    for (const address of ['/index.txt', '/download.txt']) {
      expect(rules).toContain(`${address}\n${params}`)
    }
    expect(rules).toHaveLength(1 + 4 + 2 * 2)
  })

  it('leaves the list of the build out', async () => {
    await writeExport()
    await finishExport(root)

    await expect(read('.vite/manifest.json')).rejects.toThrow('ENOENT')
  })

  it('fails when a page was left out of the export', async () => {
    await writeExport([
      { route: '/:locale/pricing', status: 'skipped', reason: 'dynamic' },
    ])

    await expect(finishExport(root)).rejects.toThrow(
      '/:locale/pricing: dynamic',
    )
  })

  it('fails when a page does not say where it was rendered', async () => {
    await writeExport()
    await write('dist/client/en.html', '<html></html>')

    await expect(finishExport(root)).rejects.toThrow('/en.html')
  })
})
