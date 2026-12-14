// Offline outbox replay: node --test (Node 22.18+ runs TypeScript directly).
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { HttpError, enqueue, flush, pending } from '../src/outbox.ts'

const data = new Map<string, string>()
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v) },
})
beforeEach(() => data.clear())

const body = (name: string, code: string) => ({ name, code, format: 'code128', notes: '' })

/** A fake server: answers each call with the next reply (a value, or an error to throw), and records the calls. */
function server(...replies: unknown[]) {
  const calls: string[] = []
  const send = async (path: string, init: RequestInit) => {
    calls.push(`${init.method ?? 'GET'} ${path}`)
    const reply = replies.shift()
    if (reply instanceof Error) throw reply
    return reply
  }
  return { calls, send }
}

test('a card created offline gets its server id before the edit made after it', async () => {
  enqueue({ kind: 'create', id: -1, body: body('Coop', '123') })
  enqueue({ kind: 'update', id: -1, body: body('Coop 2', '123') })
  const s = server({ id: 7 }, { id: 7 })
  assert.deepEqual(await flush(s.send), [])
  assert.deepEqual(s.calls, ['POST ', 'PUT /7'])
  assert.deepEqual(pending(), [])
})

test('a create that had already reached the server (422) passes the edit to the saved card', async () => {
  enqueue({ kind: 'create', id: -1, body: body('Coop', '123') })
  enqueue({ kind: 'update', id: -1, body: body('Coop 2', '123') })
  const s = server(new HttpError(422), [{ id: 4, ...body('Coop', ' 123 ') }], { id: 4 })
  assert.deepEqual(await flush(s.send), [])
  assert.deepEqual(s.calls, ['POST ', 'GET ', 'PUT /4'])
  assert.deepEqual(pending(), [])
})

test('no connection halfway keeps the rest for next time', async () => {
  enqueue({ kind: 'delete', id: 1 })
  enqueue({ kind: 'delete', id: 2 })
  const s = server({}, new TypeError('Failed to fetch'))
  assert.deepEqual(await flush(s.send), [])
  assert.deepEqual(pending(), [{ kind: 'delete', id: 2 }])
})

test('a 5xx from the proxy while the server is down keeps the change', async () => {
  enqueue({ kind: 'create', id: -1, body: body('Coop', '123') })
  assert.deepEqual(await flush(server(new HttpError(502)).send), [])
  assert.equal(pending().length, 1)
})

test('a change the server refuses is dropped with a message', async () => {
  enqueue({ kind: 'create', id: -1, body: body('Coop', '123') })
  enqueue({ kind: 'update', id: -1, body: body('Coop 2', '123') })
  const refused = await flush(server(new HttpError(400)).send)
  assert.equal(refused.length, 1)
  assert.match(refused[0], /Coop/)
  assert.deepEqual(pending(), [])
})
