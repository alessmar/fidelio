import { useEffect, useRef, useState } from 'react'
import bwipjs from 'bwip-js/browser'
import { BarcodeDetector, prepareZXingModule } from 'barcode-detector/ponyfill'
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url'
import { Text } from '@astryxdesign/core/Text'

// Serve the decoder ourselves (default is a CDN): works offline and leaks nothing.
prepareZXingModule({ overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? wasmUrl : prefix + path) } })

// Scanner format -> bwip-js symbology id (the server's CHECK accepts the same ids).
const FROM_SCANNER: Record<string, string> = {
  qr_code: 'qrcode',
  code_128: 'code128',
  code_39: 'code39',
  code_93: 'code93',
  ean_13: 'ean13',
  ean_8: 'ean8',
  upc_a: 'upca',
  upc_e: 'upce',
  itf: 'interleaved2of5',
  codabar: 'rationalizedCodabar',
  pdf417: 'pdf417',
  data_matrix: 'datamatrix',
  aztec: 'azteccode',
}

function draw(canvas: HTMLCanvasElement, format: string, code: string) {
  bwipjs.toCanvas(canvas, { bcid: format, text: code, scale: 3, includetext: false, paddingwidth: 4, paddingheight: 4, backgroundcolor: 'FFFFFF' })
}

export const canDraw = (format: string, code: string) => {
  try {
    draw(document.createElement('canvas'), format, code)
    return true
  } catch {
    return false
  }
}

/** Format for a number typed by hand: retail codes by length, else Code 128 (encodes any text). */
export function guessFormat(code: string): string {
  const retail = { 13: 'ean13', 12: 'upca', 8: 'ean8' }[code.length]
  return /^\d+$/.test(code) && retail && canDraw(retail, code) ? retail : 'code128'
}

/** Keeps the scanned format unless bwip-js cannot redraw that value in it. */
export const fromScan = (scannerFormat: string, code: string) => {
  const format = FROM_SCANNER[scannerFormat]
  return format && canDraw(format, code) ? format : guessFormat(code)
}

export function Barcode({ format, code }: { format: string; code: string }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    try {
      draw(ref.current!, format, code)
      setError(null)
    } catch (e) {
      setError(String(e))
    }
  }, [format, code])

  // The canvas stays mounted so the effect can redraw it after an error.
  return (
    <>
      {error && <Text color="secondary">This code cannot be shown as a barcode.</Text>}
      <canvas ref={ref} role="img" aria-label={`Barcode ${code}`} hidden={!!error} style={{ maxWidth: '100%', imageRendering: 'pixelated' }} />
    </>
  )
}

const GIVE_UP_MS = 4000

/** Live camera view; calls onResult once with the first code it reads. */
export function Scanner({ onResult }: { onResult: (code: string, format: string) => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let stopped = false
    let stream: MediaStream | undefined
    const detector = new BarcodeDetector({ formats: Object.keys(FROM_SCANNER) as never })

    ;(async () => {
      try {
        if (!navigator.mediaDevices) throw new Error('insecure')
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
        if (stopped) return
        const v = video.current!
        v.srcObject = stream
        await v.play()
        // A single frame can fail (no picture yet while the camera warms up, decoder still
        // downloading): keep trying, and only give up after errors for GIVE_UP_MS straight.
        let failingSince: number | undefined
        while (!stopped) {
          if (v.readyState >= v.HAVE_CURRENT_DATA) {
            try {
              const [hit] = await detector.detect(v)
              if (hit && !stopped) return onResult(hit.rawValue, fromScan(hit.format, hit.rawValue))
              failingSince = undefined
            } catch (e) {
              failingSince ??= performance.now()
              if (performance.now() - failingSince > GIVE_UP_MS) throw e
            }
          }
          await new Promise((r) => setTimeout(r, 150))
        }
      } catch (e) {
        stream?.getTracks().forEach((t) => t.stop())
        const { name, message } = e as Error
        const detail = `(${name}: ${message})`
        setError(
          message === 'insecure'
            ? 'The camera only works over HTTPS. Open the app through its https:// address.'
            : name === 'NotAllowedError'
              ? `Camera access was denied. Allow it in your browser settings, or type the number instead. ${detail}`
              : name === 'NotFoundError' || name === 'OverconstrainedError'
                ? `No camera is available. Type the number instead. ${detail}`
                : `The scanner could not start. Try again, or type the number instead. ${detail}`,
        )
      }
    })()

    return () => {
      stopped = true
      stream?.getTracks().forEach((t) => t.stop())
    }
    // onResult is read once per scan session; restarting the camera on every render would flicker.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return error ? (
    <Text color="secondary">{error}</Text>
  ) : (
    <video ref={video} muted playsInline aria-label="Camera view" style={{ width: '100%', borderRadius: 12, background: '#000', aspectRatio: '4 / 3', objectFit: 'cover' }} />
  )
}
