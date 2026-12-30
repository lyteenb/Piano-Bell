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

const pageUrls = []
for (const page of ['index.html', 'studio.html']) {
  const html = read(page)
  assert.ok(html.includes('Piano Bell') && html.includes('<h1'), page + ' must contain the rendered workbench')
  const urls = new Set([...html.matchAll(/["'](\/assets\/[^"'<> ]+\.(?:js|css))["']/g)].map(match => match[1]))
  const cssUrls = [...urls].filter(url => url.endsWith('.css'))
  const jsUrls = [...urls].filter(url => url.endsWith('.js'))
  assert.equal(cssUrls.length, 1, page + ' should reference one entry stylesheet')
  const nonRuntimeJs = jsUrls.filter(url => !url.includes('rolldown-runtime-'))
  assert.equal(nonRuntimeJs.length, 1, page + ' should reference one entry script (+ optional rolldown runtime)')
  for (const url of urls) {
    assert.ok(read(url).length > 0)
  }
  pageUrls.push([...urls].sort().join(','))
}
assert.equal(pageUrls[0], pageUrls[1], 'Switching routes should reuse the exact same entry scripts and stylesheet')

// Verify heavy stage/PDF/OSMD chunks remain lazy and PWA shell assets exist
const builtJs = readdirSync(join(assets, 'assets')).filter(name => name.endsWith('.js'))
for (const prefix of ['opensheetmusicdisplay', 'scorePdf-', 'WaterfallStage-', 'ReviewStage-']) {
  const chunk = builtJs.find(name => name.startsWith(prefix))
  assert.ok(chunk, 'Keep ' + prefix + ' lazy-split into its own chunk')
  assert.ok(!read('index.html').includes(chunk), 'index.html should not eagerly load ' + chunk)
}
const manifest = JSON.parse(read('manifest.webmanifest'))
assert.equal(manifest.name, 'Piano Bell')
assert.ok(read('sw.js').includes('piano-bell-shell-v1'), 'Service worker shell should exist')
assert.ok(read('icon.svg').includes('<svg'), 'PWA SVG icon should exist')

const engraving = readdirSync(join(assets, 'assets')).find(name => name.startsWith('engraving.worker-') && name.endsWith('.js'))
assert.ok(engraving, 'Keep the engraving engine lazy')
const code = read('assets/' + engraving)
const files = readdirSync('public/python', { recursive: true }).filter(name => /\.(py|json)$/.test(name))
assert.ok(files.includes('duet_bridge.py'))
for (const file of files) {
  assert.ok(code.includes('/public/python/' + file.replaceAll('\\', '/')), 'Missing embedded source ' + file)
}
console.log('Static entries verified, shared JS and CSS, embedded engraving files:', files.length)
