import * as ort from 'onnxruntime-web/webgpu'

// Runtime libraries stay small enough to load from jsDelivr; user models themselves are fetched from hf-mirror/HF.
ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/'
ort.env.wasm.numThreads = typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated ? 4 : 1
ort.env.wasm.simd = true

function isWebGpuRuntimeError(error: unknown): boolean {
  const msg = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  return /webgpu|wgpu|mapasync|device.?lost|buffer_manager/i.test(msg)
}

async function createSession(source: string | Uint8Array, eps: string[]): Promise<ort.InferenceSession> {
  return ort.InferenceSession.create(source as any, {
    executionProviders: eps,
    graphOptimizationLevel: 'all',
  })
}

export class TranskunModel {
  private session: ort.InferenceSession | null = null
  private isWasmOnly = false

  constructor(private readonly source: string | Uint8Array) {}

  async load(executionProviders: string[] = ['wasm']): Promise<void> {
    this.isWasmOnly = executionProviders.length === 1 && executionProviders[0] === 'wasm'
    try {
      this.session = await createSession(this.source, executionProviders)
    } catch (error) {
      if (executionProviders[0] === 'webgpu') {
        console.warn('Transkun WebGPU session failed, falling back to WASM:', error)
        this.isWasmOnly = true
        this.session = await createSession(this.source, ['wasm'])
      } else {
        throw error
      }
    }
  }

  async run(
    features: Float32Array,
    nFrame: number,
    nMels: number,
    nWindows: number,
  ): Promise<{ s: Float32Array; ctx: Float32Array; t: number }> {
    if (!this.session) throw new Error('TranskunModel has not been loaded yet.')
    const input = new ort.Tensor('float32', features, [1, nFrame, nMels, nWindows])
    let sTensor: ort.Tensor | undefined
    let ctxTensor: ort.Tensor | undefined
    try {
      const results = await this.session.run({ featuresBatch: input })
      sTensor = results['S']
      ctxTensor = results['ctx']
      return {
        s: new Float32Array(sTensor.data as Float32Array),
        ctx: new Float32Array(ctxTensor.data as Float32Array),
        t: sTensor.dims[0],
      }
    } catch (error) {
      if (!this.isWasmOnly && isWebGpuRuntimeError(error)) {
        console.warn('Transkun WebGPU runtime error, falling back to WASM:', error)
        const oldSession = this.session
        this.session = null
        await oldSession?.release?.().catch(() => {})
        this.isWasmOnly = true
        await this.load(['wasm'])
        return this.run(features, nFrame, nMels, nWindows)
      }
      throw error
    } finally {
      sTensor?.dispose?.()
      ctxTensor?.dispose?.()
      input.dispose?.()
    }
  }
}

export class TranskunHeadsModel {
  private session: ort.InferenceSession | null = null
  private isWasmOnly = false

  constructor(private readonly source: string | Uint8Array) {}

  async load(executionProviders: string[] = ['wasm']): Promise<void> {
    this.isWasmOnly = executionProviders.length === 1 && executionProviders[0] === 'wasm'
    try {
      this.session = await createSession(this.source, executionProviders)
    } catch (error) {
      if (executionProviders[0] === 'webgpu') {
        console.warn('Transkun heads WebGPU session failed, falling back to WASM:', error)
        this.isWasmOnly = true
        this.session = await createSession(this.source, ['wasm'])
      } else {
        throw error
      }
    }
  }

  async run(attr: Float32Array, n: number): Promise<{ velLogits: Float32Array; ofRaw: Float32Array }> {
    if (!this.session) throw new Error('TranskunHeadsModel has not been loaded yet.')
    if (n === 0) return { velLogits: new Float32Array(0), ofRaw: new Float32Array(0) }
    const attrTensor = new ort.Tensor('float32', attr, [n, 768])
    let velTensor: ort.Tensor | undefined
    let ofTensor: ort.Tensor | undefined
    try {
      const results = await this.session.run({ attr: attrTensor })
      velTensor = results['velLogits']
      ofTensor = results['ofRaw']
      return {
        velLogits: new Float32Array(velTensor.data as Float32Array),
        ofRaw: new Float32Array(ofTensor.data as Float32Array),
      }
    } catch (error) {
      if (!this.isWasmOnly && isWebGpuRuntimeError(error)) {
        console.warn('Transkun heads WebGPU runtime error, falling back to WASM:', error)
        const oldSession = this.session
        this.session = null
        await oldSession?.release?.().catch(() => {})
        this.isWasmOnly = true
        await this.load(['wasm'])
        return this.run(attr, n)
      }
      throw error
    } finally {
      velTensor?.dispose?.()
      ofTensor?.dispose?.()
      attrTensor.dispose?.()
    }
  }
}
