// Run after pnpm cf:build. Verify the generated files, without deploying or contacting Cloudflare.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const output = '.cloudflare/output/v1/workers/default'
const assets = join(output, 'assets')
const read = file => readFileSync(join(assets, file), 'utf8')
const worker = JSON.parse(readFileSync(join(output, 'worker.config.json'), 'utf8'))
assert.equal(worker.assets?.notFoundHandling, '404-page')
assert.ok(!worker.assets.runWorkerFirst, 'Static files must bypass the Worker')
assert.ok(read('404.html').includes('href="/"'))
const headers = read('_headers')
assert.match(headers, /Cross-Origin-Embedder-Policy: require-corp/)
assert.match(headers, /Cross-Origin-Opener-Policy: same-origin/)
assert.match(headers, /\/assets\/\*[\s\S]*max-age=31536000, immutable/)

const resources = new Set()
for (const page of ['index.html', 'studio.html']) {
  const html = read(page)
  assert.ok(html.includes('Piano Bell') && html.includes('<h1'), page + ' must contain the rendered workbench')
  const urls = new Set([...html.matchAll(/["'](\/assets\/[^"'<> ]+\.(?:js|css))["']/g)].map(match => match[1]))
  for (const ext of ['.js', '.css']) {
    assert.equal([...urls].filter(url => url.endsWith(ext)).length, 1, page + ' should reference one entry per asset type')
  }
  for (const url of urls) {
    assert.ok(read(url).length > 0)
    resources.add(url)
  }
}
assert.equal(resources.size, 2, 'Switching routes should reuse the entry script and stylesheet')

const engraving = readdirSync(join(assets, 'assets')).find(name => name.startsWith('engraving.worker-') && name.endsWith('.js'))
assert.ok(engraving, 'Keep the engraving engine lazy')
const code = read('assets/' + engraving)
const files = readdirSync('public/python', { recursive: true }).filter(name => /\.(py|json)$/.test(name))
assert.ok(files.includes('duet_bridge.py'))
for (const file of files) {
  assert.ok(code.includes('/public/python/' + file.replaceAll('\\', '/')), 'Missing embedded source ' + file)
}
console.log('Static entries verified, shared JS and CSS, embedded engraving files:', files.length)
