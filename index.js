import { createLibraryHandler } from './library.js'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-pdf-study'
export const inject = ['webServer', 'connection']

const prefix = '/dsh-pdf-study/'
const require = createRequire(import.meta.url)
const pdfjs = dirname(require.resolve('pdfjs-dist/package.json'))
const files = new Map([
  ['reader.css', [fileURLToPath(new URL('./reader.css', import.meta.url)), 'text/css; charset=utf-8']],
  ['pdf.mjs', [join(pdfjs, 'build', 'pdf.mjs'), 'text/javascript; charset=utf-8']],
  ['pdf.worker.mjs', [join(pdfjs, 'build', 'pdf.worker.min.mjs'), 'text/javascript; charset=utf-8']],
])
const fontTypes = new Map([
  ['cmaps', new Set(['.bcmap'])],
  ['standard_fonts', new Set(['.pfb', '.ttf'])],
  ['wasm', new Set(['.wasm', '.js'])],
])

function asset(path) {
  const fixed = files.get(path)
  if (fixed) return fixed
  const match = /^(cmaps|standard_fonts|wasm)\/([\w.-]+)(\.[a-z]+)$/.exec(path)
  if (!match || !fontTypes.get(match[1]).has(match[3])) return undefined
  const mime = match[3] === '.wasm' ? 'application/wasm'
    : match[3] === '.js' ? 'text/javascript; charset=utf-8' : 'application/octet-stream'
  return [join(pdfjs, match[1], match[2] + match[3]), mime]
}

export function apply(ctx) {
  const library = createLibraryHandler(ctx.connection)
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: prefix.slice(0, -1),
    handler: async (req, res) => {
      const pathname = req.url?.split('?')[0] ?? ''
      const route = pathname.slice(prefix.length)
      if (pathname.startsWith(prefix) && (route === 'library' || route.startsWith('library/'))) {
        await library(req, res, route, new URL(req.url, 'http://dsh.local').searchParams)
        return
      }
      const entry = pathname.startsWith(prefix) ? asset(pathname.slice(prefix.length)) : undefined
      const file = entry && ['GET', 'HEAD'].includes(req.method) ? await stat(entry[0]).catch(() => null) : null
      if (!file?.isFile()) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, {
        'content-type': entry[1],
        'content-length': file.size,
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, max-age=3600',
      })
      if (req.method === 'HEAD') res.end()
      else pipeline(createReadStream(entry[0]), res, () => {})
    },
  }))
}
