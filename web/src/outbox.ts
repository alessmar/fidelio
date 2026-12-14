// Changes made while the server is unreachable wait here (in localStorage) and are replayed in order
// once it answers again. Cards created offline get a negative temporary id until the server assigns one.
export type Card = { id: number; name: string; code: string; format: string; notes: string }
export type Op = { kind: 'create' | 'update' | 'delete'; id: number; body?: Omit<Card, 'id'> }

const KEY = 'loyalty-outbox'
export const pending = (): Op[] => JSON.parse(localStorage.getItem(KEY) ?? '[]')
const store = (ops: Op[]) => localStorage.setItem(KEY, JSON.stringify(ops))
export const enqueue = (op: Op) => store([...pending(), op])

/** No answer from the app (offline, timed out, or a 5xx from the proxy while the server is down),
 * as opposed to the server saying no. */
export const isOffline = (e: unknown) =>
  e instanceof TypeError || ['TimeoutError', 'AbortError'].includes((e as Error)?.name) || (e as HttpError)?.status >= 500

/** The server's list with the waiting changes applied on top. */
export const withPending = (cards: Card[], ops = pending()) =>
  ops.reduce<Card[]>((list, op) => {
    if (op.kind === 'create') return [...list, { id: op.id, ...op.body! }]
    if (op.kind === 'update') return list.map((c) => (c.id === op.id ? { id: op.id, ...op.body! } : c))
    return list.filter((c) => c.id !== op.id)
  }, cards)

export class HttpError extends Error {
  status: number
  constructor(status: number) {
    super(status === 422 ? 'a card with this number is already saved' : `Server answered ${status}`)
    this.status = status
  }
}

type Send = (path: string, init: RequestInit) => Promise<unknown>
let running: Promise<string[]> | null = null

/** Replays the outbox. Returns messages for changes the server refused (those are dropped). */
export const flush = (send: Send) => (running ??= replay(send).finally(() => (running = null)))

async function replay(send: Send): Promise<string[]> {
  const refused: string[] = []
  let ops = pending()
  while (ops.length) {
    const [op, ...rest] = ops
    try {
      if (op.id < 0 && op.kind !== 'create') {
        // Its card was never created on the server (refused below): nothing to change.
      } else if (op.kind === 'create') {
        const saved = (await send('', { method: 'POST', body: JSON.stringify(op.body) })) as Card
        rest.forEach((o) => o.id === op.id && (o.id = saved.id))
      } else if (op.kind === 'update') {
        await send(`/${op.id}`, { method: 'PUT', body: JSON.stringify(op.body) })
      } else {
        await send(`/${op.id}`, { method: 'DELETE' })
      }
    } catch (e) {
      if (isOffline(e)) break // still no connection: keep the rest for next time
      const status = (e as HttpError).status
      // A create that timed out may have reached the server already: its number then exists (422),
      // and the changes queued after it go to that saved card.
      if (op.kind === 'create' && status === 422) {
        try {
          const cards = (await send('', {})) as Card[]
          const saved = cards.find((c) => c.code.trim() === op.body!.code.trim())
          if (saved) rest.forEach((o) => o.id === op.id && (o.id = saved.id))
        } catch (e2) {
          if (isOffline(e2)) break // keep the create: it is retried (and found) next time
        }
      }
      const alreadyDone = (op.kind === 'create' && status === 422) || (op.kind === 'delete' && status === 404)
      if (!alreadyDone) refused.push(`Could not sync "${op.body?.name ?? 'a deleted card'}": ${(e as Error).message}`)
    }
    ops = rest
    store(ops) // after every step, so a closed app never replays a change twice
  }
  return refused
}
