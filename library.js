import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { access, copyFile, link, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { isDeepStrictEqual } from 'node:util'

const idPattern = /^[a-f0-9]{32}$/
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const libraryName = 'dsh-pdf-study'

function fail(status, message) {
  throw Object.assign(new Error(message), { status })
}

function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(data))
}

async function readJson(req, maxBytes = 16384) {
  if (!req.headers['content-type']?.startsWith('application/json')) fail(415, '请求格式不正确。')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) fail(413, '请求内容太长。')
    chunks.push(chunk)
  }
  let payload
  try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { fail(400, '请求格式不正确。') }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail(400, '请求格式不正确。')
  return payload
}

function annotationNote(note) {
  if (typeof note !== 'string' || note.length > 1000) fail(400, '批注最多 1000 字。')
  return note.trim()
}

function annotationData(payload, book) {
  const { id, page, rects, text } = payload
  if (typeof id !== 'string' || !uuidPattern.test(id)
    || !Number.isSafeInteger(page) || page < 1 || page > (book.pages || 1000000)
    || typeof text !== 'string' || text.length > 2000 || !text.trim()
    || !Array.isArray(rects) || !rects.length || rects.length > 192
    || rects.some(rect => !Array.isArray(rect) || rect.length !== 4
      || rect.some(value => !Number.isFinite(value) || Math.abs(value) > 1e9)
      || rect[0] >= rect[2] || rect[1] >= rect[3])) {
    fail(400, '选区无效，请在同一页选中文字后重试。')
  }
  return { id, page, rects, text: text.trim(), note: annotationNote(payload.note) }
}

function chatInput(payload, book) {
  const { id, question, source } = payload
  if (typeof id !== 'string' || !uuidPattern.test(id) || typeof question !== 'string'
    || !question.trim() || question.length > 2000) fail(400, '请输入不超过 2000 字的问题。')
  if (source !== undefined && (!source || !Number.isSafeInteger(source.page)
    || source.page < 1 || source.page > (book.pages || 1000000)
    || typeof source.text !== 'string' || !source.text.trim() || source.text.length > 9000)) {
    fail(400, 'PDF 引用无效，请重新划选。')
  }
  return { id, question: question.trim(), ...(source && { source: { page: source.page, text: source.text.trim() } }) }
}

function documentName(value) {
  const name = basename((value || '').replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '').trim()
  if (!name.toLowerCase().endsWith('.pdf')) fail(400, '请选择 PDF 文件。')
  return name.slice(0, -4).slice(0, 150) + '.pdf'
}

async function saveUpload(req, directory, name) {
  await mkdir(directory, { recursive: true })
  const temporary = join(directory, '.' + randomUUID() + '.pdf.part')
  const hash = createHash('sha256')
  let header = Buffer.alloc(0)
  const inspect = new Transform({
    transform(chunk, _encoding, next) {
      hash.update(chunk)
      if (header.length < 1024) header = Buffer.concat([header, chunk.subarray(0, 1024 - header.length)])
      next(null, chunk)
    },
  })
  try {
    await pipeline(req, inspect, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }))
    if (!header.includes('%PDF-')) fail(400, '该文件没有有效的 PDF 文件头。')
    const id = hash.digest('hex').slice(0, 32)
    const stem = Array.from(name.slice(0, -4).replace(/[:*?"<>|]/g, '_')).slice(0, 44).join('') || 'PDF'
    return { id, temporary, file: join(directory, stem + '-' + id + '.pdf') }
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

async function readStored(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')) }
  catch (error) {
    if (error.code !== 'ENOENT' || fallback === undefined) throw error
    return fallback
  }
}

async function writeStored(path, data) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

function portableLibrary(state) {
  return { ...state, directory: '.', books: state.books.map(book => ({ ...book, file: basename(book.file) })) }
}

function resolveLibrary(state, directory) {
  if (state.directory !== '.' || !Array.isArray(state.books) || state.books.some(book =>
    !idPattern.test(book.id) || typeof book.file !== 'string' || basename(book.file) !== book.file
    || !book.file.toLowerCase().endsWith('.pdf'))) fail(409, '阅读台书目格式无效，请检查目录。')
  for (const book of state.books) book.file = join(directory, book.file)
  return { ...state, directory }
}

async function copyLibrary(state, source, directory, existing) {
  const catalog = portableLibrary(state)
  const conflict = () => fail(409, '目标目录已有其他内容，请选择空目录以免覆盖。')
  if (existing && !isDeepStrictEqual(existing, catalog)) conflict()
  const stage = existing ? directory : await mkdtemp(join(dirname(directory), '.' + libraryName + '-'))
  try {
    for (const book of state.books) {
      const target = join(stage, basename(book.file))
      if (!existing) await copyFile(book.file, target, constants.COPYFILE_EXCL)
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(target)) hash.update(chunk)
      if (hash.digest('hex').slice(0, 32) !== book.id) fail(409, 'PDF 内容与书目不符，请检查「' + book.name + '」。')
      for (const section of ['annotations', 'chat']) {
        const file = book.id + '.json'
        const records = await readStored(join(source, section, file), null)
        const destination = join(stage, section, file)
        if (existing) {
          if (!isDeepStrictEqual(records, await readStored(destination, null))) conflict()
        } else if (records !== null) await writeStored(destination, records)
      }
    }
    if (!existing) {
      await writeStored(join(stage, 'library.json'), catalog)
      await rename(stage, directory)
    }
  } finally {
    if (!existing) await rm(stage, { recursive: true, force: true })
  }
}

export function createLibraryHandler(connection, localPath = join(homedir(), '.dsh', libraryName, 'library.json'), answerQuestion) {
  let tail = Promise.resolve()
  const answering = new Set()
  const locationPath = join(dirname(localPath), 'location.json')
  let location
  let active = 0
  let moving

  const statePath = () => location ? join(location.directory, 'library.json') : localPath
  async function readState() {
    const path = statePath()
    const state = await readStored(path, location ? undefined : { directory: '.', books: [] })
    // 老书库的 PDF 可能分散在不同目录，用户主动迁移前沿用原路径。
    if (!location && state.directory !== '.') return state
    return resolveLibrary(state, dirname(path))
  }

  function sendLibrary(res, state) {
    json(res, 200, { ...state, books: state.books.toSorted((a, b) => b.updatedAt - a.updatedAt) })
  }

  async function changeDirectory(input) {
    if (typeof input !== 'string' || input.includes('\0')) fail(400, '请输入阅读台目录。')
    const value = input.trim()
    const expanded = value.startsWith('~/') ? join(homedir(), value.slice(2)) : value
    if (!isAbsolute(expanded)) fail(400, '请输入绝对路径或以 ~/ 开头的路径。')
    const path = resolve(expanded)
    const parent = basename(path) === libraryName ? dirname(path) : path
    await mkdir(parent, { recursive: true, mode: 0o700 })
    const directory = join(await realpath(parent), libraryName)
    const state = await readState()
    if (directory === state.directory && directory === dirname(statePath())) return state
    const entries = await readdir(directory).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    if (entries.length && !entries.includes('library.json')) fail(409, '目标目录已有内容，请选择空目录以免覆盖。')
    const catalogPath = join(directory, 'library.json')
    const existing = entries.length ? await readStored(catalogPath) : null
    if (!existing || state.books.length) await copyLibrary(state, dirname(statePath()), directory, existing)
    const saved = resolveLibrary(await readStored(catalogPath), directory)
    await access(directory, constants.W_OK | constants.X_OK)
    await writeStored(locationPath, { directory })
    location = { directory }
    return saved
  }

  function updateStored(path, fallback, action) {
    const result = tail.then(async () => {
      const catalog = path === statePath()
      const data = catalog ? await readState() : await readStored(path, fallback)
      const value = await action(data)
      const portable = catalog && data.directory === dirname(path) && data.books.every(book => dirname(book.file) === data.directory)
      await writeStored(path, portable ? portableLibrary(data) : data)
      return value
    })
    tail = result.catch(() => {})
    return result
  }

  const update = action => updateStored(statePath(), undefined, action)

  function record(state, id) {
    const book = idPattern.test(id) && state.books.find(value => value.id === id)
    if (!book) fail(404, '找不到这条阅读记录。')
    return book
  }

  async function handleAnnotations(req, res, bookId, annotationId) {
    const book = record(await readState(), bookId)
    const path = join(dirname(statePath()), 'annotations', book.id + '.json')
    if (!annotationId && req.method === 'GET') {
      await tail
      json(res, 200, { annotations: await readStored(path, []) })
      return
    }
    if (!annotationId && req.method === 'POST') {
      const annotation = annotationData(await readJson(req, 32768), book)
      const saved = await updateStored(path, [], annotations => {
        const existing = annotations.find(item => item.id === annotation.id)
        if (existing) return existing
        annotations.push(annotation)
        return annotation
      })
      json(res, 200, saved)
      return
    }
    if (uuidPattern.test(annotationId ?? '') && req.method === 'PATCH') {
      const { note } = await readJson(req)
      const value = annotationNote(note)
      const saved = await updateStored(path, [], annotations => {
        const annotation = annotations.find(item => item.id === annotationId)
        if (!annotation) fail(404, '这条标记已删除。')
        annotation.note = value
        return annotation
      })
      json(res, 200, saved)
      return
    }
    if (uuidPattern.test(annotationId ?? '') && req.method === 'DELETE') {
      await updateStored(path, [], annotations => {
        const index = annotations.findIndex(item => item.id === annotationId)
        if (index !== -1) annotations.splice(index, 1)
      })
      json(res, 200, { ok: true })
      return
    }
    fail(404, '找不到批注操作。')
  }

  async function handleChat(req, res, bookId) {
    const book = record(await readState(), bookId)
    const path = join(dirname(statePath()), 'chat', book.id + '.json')
    if (req.method === 'GET') {
      json(res, 200, { turns: await readStored(path, []) })
      return
    }
    if (req.method !== 'POST') fail(404, '找不到问答操作。')
    if (!answerQuestion) fail(503, '阅读问答服务暂不可用。')
    const turn = chatInput(await readJson(req, 49152), book)
    if (answering.has(book.id)) fail(409, '这本书已有问题正在回答。')
    answering.add(book.id)
    const disconnect = new AbortController()
    const deadline = AbortSignal.timeout(120000)
    const signal = AbortSignal.any([disconnect.signal, deadline])
    const onClose = () => disconnect.abort()
    res.once('close', onClose)
    async function send(event) {
      signal.throwIfAborted()
      if (!res.write(JSON.stringify(event) + '\n')) await once(res, 'drain', { signal })
    }
    try {
      const history = await readStored(path, [])
      signal.throwIfAborted()
      res.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      const previous = history.find(item => item.id === turn.id)
      if (previous) {
        await send({ type: 'done', turn: previous })
        return
      }
      if (!turn.source && !history.length) throw new Error('请先选中文字，或使用「问本页」。')

      let answer = ''
      let route
      for await (const event of answerQuestion({ book, history, turn, signal })) {
        if (event.type === 'model') route = { model: event.model, provider: event.provider }
        if (event.type === 'delta') answer += event.text
        await send(event)
      }
      if (!route || !answer.trim()) throw new Error('模型没有返回正文，请重试。')
      const saved = await updateStored(path, [], turns => {
        signal.throwIfAborted()
        const completed = { ...turn, ...route, answer: answer.trim() }
        turns.push(completed)
        return completed
      })
      await send({ type: 'done', turn: saved })
    } catch (error) {
      if (res.destroyed || disconnect.signal.aborted) return
      if (!res.headersSent) throw error
      const message = deadline.aborted ? '回答超时，请重试。' : error.message
      res.write(JSON.stringify({ type: 'error', message }) + '\n')
    } finally {
      answering.delete(book.id)
      res.off('close', onClose)
      if (res.headersSent && !res.destroyed) res.end()
    }
  }

  return async function handleLibrary(req, res, route, query) {
    const admission = connection.admit(req)
    if (admission.peer?.principal.kind !== 'owner' || req.headers['x-dsh-pdf-study'] !== '1') {
      json(res, 403, { error: '请在已登录的本机 DSH 中使用阅读台。' })
      return
    }

    // 切换时让新请求等到目录落盘，避免进度和批注写入旧库。
    while (moving) await moving
    active++
    try {
      if (location === undefined) location = await readStored(locationPath, null)
      if (route === 'library' && req.method === 'GET') {
        sendLibrary(res, await readState())
        return
      }
      if (route === 'library/directory' && req.method === 'PUT') {
        const { directory } = await readJson(req)
        if (active > 1) fail(409, '阅读台正在读写，请稍后重试。')
        const change = changeDirectory(directory)
        moving = change.catch(() => {})
        try {
          sendLibrary(res, await change)
        } finally {
          moving = null
        }
        return
      }
      if (route === 'library/import' && req.method === 'POST') {
        if (req.headers['content-type'] !== 'application/pdf') fail(415, '请选择 PDF 文件。')
        const name = documentName(query.get('name'))
        const { directory } = await readState()
        const uploaded = await saveUpload(req, directory, name)
        let linkedFile
        try {
          const book = await update(async state => {
            const existing = state.books.find(value => value.id === uploaded.id)
            if (existing && (await stat(existing.file).catch(() => null))?.isFile()) return existing
            let file = uploaded.file
            try { await link(uploaded.temporary, file) }
            catch (error) {
              if (error.code !== 'EEXIST') throw error
              file = uploaded.file.slice(0, -4) + '-' + randomUUID().slice(0, 8) + '.pdf'
              await link(uploaded.temporary, file)
            }
            linkedFile = file
            if (existing) {
              existing.file = file
              return existing
            }
            const entry = { id: uploaded.id, name, file, page: 1, pages: 0, offset: 0, progressAt: 0, updatedAt: Date.now() }
            state.books.push(entry)
            return entry
          })
          linkedFile = undefined
          json(res, 200, book)
        } finally {
          if (linkedFile) await unlink(linkedFile).catch(() => {})
          await unlink(uploaded.temporary).catch(() => {})
        }
        return
      }

      const chatRoute = /^library\/([a-f0-9]{32})\/chat$/.exec(route)
      if (chatRoute) {
        await handleChat(req, res, chatRoute[1])
        return
      }
      const annotationsRoute = /^library\/([a-f0-9]{32})\/annotations(?:\/([a-f0-9-]+))?$/.exec(route)
      if (annotationsRoute) {
        await handleAnnotations(req, res, annotationsRoute[1], annotationsRoute[2])
        return
      }
      const [, id, operation] = /^library\/([a-f0-9]{32})\/(pdf|progress|session|name)$/.exec(route) || []
      if (operation === 'pdf' && req.method === 'GET') {
        const book = record(await readState(), id)
        const handle = await open(book.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
          .catch(() => fail(404, '找不到保存的 PDF，请重新导入源文件。'))
        try {
          const file = await handle.stat()
          if (!file.isFile()) fail(404, '找不到保存的 PDF。')
          res.writeHead(200, {
            'content-type': 'application/pdf', 'content-length': file.size,
            'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
          })
          await pipeline(handle.createReadStream({ autoClose: false }), res)
        } finally {
          await handle.close()
        }
        return
      }
      if (operation === 'progress' && req.method === 'PUT') {
        const { page, pages, offset, at } = await readJson(req)
        if (!Number.isSafeInteger(page) || !Number.isSafeInteger(pages) || page < 1 || page > pages
          || !Number.isFinite(offset) || !Number.isSafeInteger(at)) fail(400, '阅读进度无效。')
        await update(state => {
          const book = record(state, id)
          if (at < book.progressAt) return
          Object.assign(book, { page, pages, offset, progressAt: at, updatedAt: Date.now() })
        })
        json(res, 200, { ok: true })
        return
      }
      if (operation === 'name' && req.method === 'PUT') {
        const payload = await readJson(req)
        const name = typeof payload.name === 'string' ? payload.name.trim() : ''
        if (!name || name.length > 180 || /[\x00-\x1f\x7f]/.test(name)) fail(400, '请输入 1 到 180 字的书名。')
        await update(state => { record(state, id).name = name })
        json(res, 200, { name })
        return
      }
      if (operation === 'session' && req.method === 'PUT') {
        const { sessionId } = await readJson(req)
        if (typeof sessionId !== 'string' || !/^[-a-z0-9_]{1,128}$/i.test(sessionId)) fail(400, '会话标识无效。')
        await update(state => { record(state, id).sessionId = sessionId })
        json(res, 200, { ok: true })
        return
      }
      json(res, 404, { error: '找不到阅读台操作。' })
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        json(res, error.status || 500, { error: error.status ? error.message : '读写阅读台失败 · ' + error.message })
      }
    } finally {
      active--
    }
  }
}
