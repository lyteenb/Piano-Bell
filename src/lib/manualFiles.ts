import { parseManifest, publishedDuet, type Pack } from './modelAssets'

export const pianoZip = 'Salamander-Piano-v3.zip'
export const manualFiles: Record<Pack, string[]> = {
  transkunBase: parseManifest('transkunBase').map(item => item.file),
  duetBase: ['manifest.json', ...publishedDuet.map(item => item.file)],
  pianoBase: [pianoZip],
}
