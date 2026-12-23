import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'

const VERSION = '1.0.5'
const FAST_LAYERS = [1, 3, 5, 7, 9, 11, 13, 16]
const HIGH_LAYERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]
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
  return `---
license: cc-by-3.0
tags:
  - audio
  - piano
  - soundfont
  - salamander-grand-piano
  - ogg
  - midi
  - web-audio
---

# Piano Bell — Salamander Grand Piano V3 Sample Pack

Preprocessed OGG sample pack for the browser-side MIDI synth in [Piano Bell](https://github.com/lyteenb/Piano-Bell) (manifest format: \`${manifest.format}\`, schemaVersion: \`${manifest.schemaVersion ?? 3}\`).

## Overview

- **Instrument**: Salamander Grand Piano V3 (Yamaha C5), recorded by Alexander Holm
- **Sample License**: [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)
- **Upstream Recordings**: https://archive.org/details/SalamanderGrandPianoV3
- **OGG Packaging**: \`@audio-samples/piano-velocity{${VELOCITY_LAYERS.join(',')}}\`, \`piano-release\`, \`piano-pedals\`, \`piano-harmonics\` ${VERSION} (MIT wrapper)
- **Modifications**: OGG files are copied unmodified; runtime decodes on demand and caches in browser Cache Storage.

## Quality Tiers & Contents

| Tier | Velocity Layers | Decode Sample Rate | Natural Tail |
| --- | --- | --- | --- |
| **Fast** | 8 layers (\`v${FAST_LAYERS.join(', v')}\`) | 32 kHz | 6–10 s |
| **High** | 16 layers (\`v${HIGH_LAYERS.join(', v')}\`) | 44.1 kHz | 12–18 s |

- **Velocity roots**: 30 minor-third roots across A0–C8 (MIDI 21–108), ${VELOCITY_LAYERS.length * ROOTS.length} OGG files
- **Release noises**: 88 chromatic keys (\`rel1..rel88\`, MIDI 21–108)
- **Pedal mechanics**: 4 samples (\`pedalD1\`, \`pedalD2\`, \`pedalU1\`, \`pedalU2\`)
- **Harmonics (\`harmS\`)**: 23 minor-third roots across A0–D#6 (MIDI 21–87)
- **Total pack size**: 598 files (77.47 MB)

## Usage in Piano Bell

Piano Bell loads samples on demand by velocity layer and root pitch (with automatic fallback to older v2 manifests if needed). Default mirror/origin settings:

- Mirror: \`https://hf-mirror.com/ioprlef/Piano-Bell-Salamander-Piano/resolve/main/\`
- Origin: \`https://huggingface.co/ioprlef/Piano-Bell-Salamander-Piano/resolve/main/\`

To regenerate locally:

\`\`\`bash
node scripts/models/prepare_salamander_piano.mjs
\`\`\`

## License & Attribution

Recorded by Alexander Holm ([CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)). See \`LICENSE.txt\` in this repository for the full attribution notice.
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
    format: 'piano-bell-salamander-v3',
    schemaVersion: 3,
    instrument: 'Salamander Grand Piano V3',
    description: 'Yamaha C5 sampled by Alexander Holm; 8-layer fast (32 kHz) and 16-layer studio high (44.1 kHz) quality sets, 30 minor-third roots, release/pedal/harmS samples.',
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
