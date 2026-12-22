import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'

const VERSION = '1.0.5'
const FAST_LAYERS = [1, 5, 10, 15]
const HIGH_LAYERS = [1, 3, 5, 7, 9, 11, 13, 16]
const VELOCITY_LAYERS = [...new Set([...FAST_LAYERS, ...HIGH_LAYERS])].sort((a, b) => a - b)
const PACKAGES = [
  ...VELOCITY_LAYERS.map((layer) => ({ name: `piano-velocity${layer}`, layer })),
  { name: 'piano-release' },
  { name: 'piano-pedals' },
  { name: 'piano-harmonics' },
]

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
const ROOTS = Array.from({ length: 30 }, (_, index) => 21 + index * 3) // A0..C8 every minor third
const HARMONIC_ROOTS = Array.from({ length: 23 }, (_, index) => 21 + index * 3) // A0..D#6, harmS subset
const RELEASE_NOTES = Array.from({ length: 88 }, (_, index) => 21 + index) // A0..C8

function parseArgs(argv) {
  const args = { outDir: 'local-models/piano', cacheDir: path.join('local-models', '.cache', 'salamander-piano') }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--out-dir') args.outDir = argv[++index]
    else if (argv[index] === '--cache-dir') args.cacheDir = argv[++index]
  }
  return {
    outDir: path.resolve(process.cwd(), args.outDir),
    cacheDir: path.resolve(process.cwd(), args.cacheDir),
  }
}

function midiToNote(midi) {
  return `${NOTE_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`
}

function safeNote(midi) {
  return midiToNote(midi).replace('#', 's')
}

function readString(buffer, offset, length) {
  let end = offset
  while (end < offset + length && buffer[end] !== 0) end += 1
  return buffer.subarray(offset, end).toString('utf8')
}

function extractTarGz(buffer) {
  const tar = gunzipSync(buffer)
  const files = new Map()
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const name = readString(header, 0, 100)
    const prefix = readString(header, 345, 155)
    const fullName = prefix ? `${prefix}/${name}` : name
    const size = Number.parseInt(readString(header, 124, 12).trim() || '0', 8)
    const type = header[156]
    const dataStart = offset + 512
    if (type === 0 || type === 48) files.set(fullName, tar.subarray(dataStart, dataStart + size))
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  return files
}

async function downloadPackage(pkg, cacheDir) {
  const tarball = `https://registry.npmjs.org/@audio-samples/${pkg.name}/-/${pkg.name}-${VERSION}.tgz`
  const cacheFile = path.join(cacheDir, `${pkg.name}-${VERSION}.tgz`)
  fs.mkdirSync(cacheDir, { recursive: true })
  if (!fs.existsSync(cacheFile) || fs.statSync(cacheFile).size < 1000) {
    console.log(`Downloading ${pkg.name}@${VERSION}...`)
    const response = await fetch(tarball)
    if (!response.ok) throw new Error(`Failed to download ${tarball}: HTTP ${response.status}`)
    fs.writeFileSync(cacheFile, Buffer.from(await response.arrayBuffer()))
  }
  const entries = extractTarGz(fs.readFileSync(cacheFile))
  const audio = new Map()
  for (const [name, data] of entries) {
    const match = /^package\/audio\/(.+\.ogg)$/.exec(name)
    if (match) audio.set(match[1], data)
  }
  return audio
}

function writeSample(outDir, relativePath, data) {
  const fullPath = path.join(outDir, relativePath)
  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, data)
  return data.byteLength
}

function makeReadme(manifest) {
  return `# Piano Bell Salamander Grand Piano V3 sample pack

This directory is a preprocessed OGG sample pack for Piano Bell's browser-side MIDI synth.

- Instrument: Salamander Grand Piano V3 (Yamaha C5), recorded by Alexander Holm
- Sample license: CC BY 3.0 — https://creativecommons.org/licenses/by/3.0/
- Sample source: https://archive.org/details/SalamanderGrandPianoV3
- NPM OGG packaging: @audio-samples/piano-velocity{${VELOCITY_LAYERS.join(',')}}, piano-release, piano-pedals, piano-harmonics ${VERSION} (MIT wrapper)
- Fast quality: 4 velocity layers (v${FAST_LAYERS.join(', v')}), matching @tonejs/piano velocitiesMap[4]
- High quality: 8 velocity layers (v${HIGH_LAYERS.join(', v')}), matching @tonejs/piano velocitiesMap[8]
- Root notes: A0..C8 at minor thirds (MIDI 21..108, 30 roots)
- Release: rel1..rel88 (MIDI 21..108)
- Pedal: pedalD1/2, pedalU1/2
- Harmonics: harmS subset (MIDI 21..87, 23 roots)
- Modifications for Piano Bell: the OGG files are copied unmodified; the browser runtime decodes at 32 kHz, truncates long piano tones with a smooth fade (about 6–10 s depending on register), and plays only the layers/roots used by the current MIDI. Manifest format: ${manifest.format}.

Upload this directory to Hugging Face as \`ioprlef/Piano-Bell-Salamander-Piano\` (or change the piano sample source in Piano Bell settings).
`
}

function makeLicense() {
  return `Salamander Grand Piano V3
Recorded by Alexander Holm
License: Creative Commons Attribution 3.0 Unported (CC BY 3.0)
License text: https://creativecommons.org/licenses/by/3.0/
Source: https://archive.org/details/SalamanderGrandPianoV3

The OGG Vorbis files in this pack come from the @audio-samples NPM packages:
${VELOCITY_LAYERS.map((layer) => `- @audio-samples/piano-velocity${layer}@${VERSION}`).join('\n')}
- @audio-samples/piano-release@${VERSION}
- @audio-samples/piano-pedals@${VERSION}
- @audio-samples/piano-harmonics@${VERSION}

Modifications by Piano Bell:
- Fast mode uses 4 velocity layers (v${FAST_LAYERS.join(', v')}); high quality mode uses 8 velocity layers (v${HIGH_LAYERS.join(', v')}).
- Selected 30 minor-third roots, 88 release samples, 4 pedal samples and 23 harmS resonance samples.
- Renamed sharp-note files to URL-safe names (# -> s) and added manifest.json.
- The runtime resamples decoded audio to 32 kHz and truncates long tones with a smooth fade for memory efficiency.
- The OGG files themselves are not re-encoded or otherwise modified.
`
}

async function main() {
  const { outDir, cacheDir } = parseArgs(process.argv.slice(2))
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })

  const packages = new Map()
  for (const pkg of PACKAGES) packages.set(pkg.name, await downloadPackage(pkg, cacheDir))

  const velocity = {}
  for (const layer of VELOCITY_LAYERS) {
    const audio = packages.get(`piano-velocity${layer}`)
    velocity[layer] = {}
    for (const root of ROOTS) {
      const sourceName = `${midiToNote(root)}v${layer}.ogg`
      const data = audio.get(sourceName)
      if (!data) throw new Error(`Missing ${sourceName} in piano-velocity${layer}`)
      const file = `velocity/v${layer}/${safeNote(root)}.ogg`
      velocity[layer][root] = { file, bytes: writeSample(outDir, file, data) }
    }
  }

  const releaseAudio = packages.get('piano-release')
  const release = {}
  for (const midi of RELEASE_NOTES) {
    const sourceName = `rel${midi - 20}.ogg`
    const data = releaseAudio.get(sourceName)
    if (!data) throw new Error(`Missing ${sourceName} in piano-release`)
    const file = `release/rel${midi - 20}.ogg`
    release[midi] = { file, bytes: writeSample(outDir, file, data) }
  }

  const pedalAudio = packages.get('piano-pedals')
  const pedals = {}
  for (const [key, sourceName] of [['down1', 'pedalD1.ogg'], ['down2', 'pedalD2.ogg'], ['up1', 'pedalU1.ogg'], ['up2', 'pedalU2.ogg']]) {
    const data = pedalAudio.get(sourceName)
    if (!data) throw new Error(`Missing ${sourceName} in piano-pedals`)
    const file = `pedals/${sourceName}`
    pedals[key] = { file, bytes: writeSample(outDir, file, data) }
  }

  const harmonicAudio = packages.get('piano-harmonics')
  const harmonics = {}
  for (const root of HARMONIC_ROOTS) {
    const sourceName = `harmS${midiToNote(root)}.ogg`
    const data = harmonicAudio.get(sourceName)
    if (!data) throw new Error(`Missing ${sourceName} in piano-harmonics`)
    const file = `harmonics/harmS${safeNote(root)}.ogg`
    harmonics[root] = { file, bytes: writeSample(outDir, file, data) }
  }

  const manifest = {
    format: 'piano-bell-salamander-v2',
    schemaVersion: 2,
    instrument: 'Salamander Grand Piano V3',
    description: 'Yamaha C5 sampled by Alexander Holm; 4-layer fast and 8-layer high quality sets, 30 minor-third roots, release/pedal/harmS samples.',
    author: 'Alexander Holm',
    license: 'CC BY 3.0',
    licenseUrl: 'https://creativecommons.org/licenses/by/3.0/',
    source: 'https://archive.org/details/SalamanderGrandPianoV3',
    packageSource: 'https://www.npmjs.com/package/@audio-samples/piano-velocity1',
    packageVersion: VERSION,
    modifications: 'OGG files are copied unmodified. Runtime decodes at 32 kHz and truncates long tones with a smooth fade. Sharp note filenames use s instead of #.',
    qualities: { fast: FAST_LAYERS, high: HIGH_LAYERS },
    layers: VELOCITY_LAYERS,
    roots: ROOTS,
    harmonicsRoots: HARMONIC_ROOTS,
    velocity,
    release,
    pedals,
    harmonics,
  }

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  fs.writeFileSync(path.join(outDir, 'README.md'), makeReadme(manifest))
  fs.writeFileSync(path.join(outDir, 'LICENSE.txt'), makeLicense())

  const files = fs.readdirSync(outDir, { recursive: true }).filter((name) => fs.statSync(path.join(outDir, name)).isFile())
  const totalBytes = files.reduce((sum, name) => sum + fs.statSync(path.join(outDir, name)).size, 0)
  console.log(`Prepared ${files.length} files (${(totalBytes / 1024 / 1024).toFixed(2)} MB) in ${outDir}`)
  console.log(`Velocity samples: ${VELOCITY_LAYERS.length * ROOTS.length} (${VELOCITY_LAYERS.length} layers; fast=${FAST_LAYERS.join('/')}, high=${HIGH_LAYERS.join('/')}), release: ${RELEASE_NOTES.length}, pedals: 4, harmS: ${HARMONIC_ROOTS.length}`)
  console.log(`Glyph sizes: A0v1=${velocity[1][21].bytes}, C4v10=${velocity[10][60].bytes}, C8v16=${velocity[16][108].bytes}`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
