import { useEffect, useState, useSyncExternalStore } from 'react'
import { CloudOff, CreditCard, Pencil, Plus, ScanBarcode, Trash2, Wifi, WifiOff } from 'lucide-react'
import { Badge } from '@astryxdesign/core/Badge'
import { Button } from '@astryxdesign/core/Button'
import { ClickableCard } from '@astryxdesign/core/ClickableCard'
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog'
import { EmptyState } from '@astryxdesign/core/EmptyState'
import { Grid } from '@astryxdesign/core/Grid'
import { Heading } from '@astryxdesign/core/Heading'
import { HStack } from '@astryxdesign/core/HStack'
import { Icon } from '@astryxdesign/core/Icon'
import { Text } from '@astryxdesign/core/Text'
import { TextInput } from '@astryxdesign/core/TextInput'
import { VStack } from '@astryxdesign/core/VStack'
import { Barcode, Scanner, canDraw, guessFormat } from './Barcode'
import { checkDigitError } from './checkDigit'
import { StoreLogo, StorePicker } from './Stores'
import { search } from './search'
import { type Card, HttpError, enqueue, flush, isOffline, pending, withPending } from './outbox'

type Draft = Omit<Card, 'id'> & { id?: number }

const EMPTY: Draft = { name: '', code: '', format: 'code128', notes: '' }

// Phones get fullscreen dialogs: a standard one caps at 75% of the screen and clips the form.
const PHONE = '(max-width: 600px)'
const usePhone = () =>
  useSyncExternalStore(
    (onChange) => {
      const query = matchMedia(PHONE)
      query.addEventListener('change', onChange)
      return () => query.removeEventListener('change', onChange)
    },
    () => matchMedia(PHONE).matches,
  )

// Phones get a round add button that stays in the bottom corner while the list scrolls.
const FAB = {
  position: 'fixed',
  right: 'calc(16px + env(safe-area-inset-right))',
  bottom: 'calc(16px + env(safe-area-inset-bottom))',
  width: 56,
  height: 56,
  borderRadius: '50%',
  zIndex: 1,
} as const

const ELLIPSIS = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const

// Astryx's dialog wrapper clips overflow, so the content scrolls itself (only on very short
// screens). The inline padding keeps field borders clear of the scrollbar and the clip edge.
const SCROLL = { flex: 1, minHeight: 0, overflowY: 'auto', paddingInline: 4, marginInline: -4 } as const

// The timeout turns a signal too weak to answer into "offline", so the change waits in the outbox.
// Can the server be reached right now? Card 0 never exists, so the server answers 404 at once
// without touching the database, and the offline cache never stores it. A 5xx comes from a proxy
// whose server is down, so it counts as offline.
const reachable = () =>
  fetch('/api/cards/0', { cache: 'no-store', signal: AbortSignal.timeout(5000) }).then(
    (r) => r.status < 500,
    () => false,
  )

async function api(path = '', init?: RequestInit) {
  const res = await fetch(`/api/cards${path}`, { cache: 'no-store', signal: AbortSignal.timeout(8000), ...init })
  if (!res.ok) throw new HttpError(res.status)
  return res.json()
}

export default function App() {
  // The last list shows at once on open; the fresh one from the server replaces it a moment later.
  const [cards, setCards] = useState<Card[]>(() => JSON.parse(localStorage.getItem('cards') ?? '[]'))
  useEffect(() => localStorage.setItem('cards', JSON.stringify(cards)), [cards])
  const [query, setQuery] = useState('')
  const [shown, setShown] = useState<Card | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [scanning, setScanning] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [waiting, setWaiting] = useState(pending)
  const [online, setOnline] = useState<boolean | null>(null)
  const phone = usePhone()
  const dialogVariant = phone ? 'fullscreen' : 'standard'

  // Send waiting changes first, then fetch the list (the service worker answers it from cache when offline).
  const reload = async () => {
    const up = await reachable()
    setOnline(up)
    if (!up) return api().then(setCards, () => {}) // the cached list
    const refused = await flush(api)
    setWaiting(pending())
    if (refused.length) setError(refused.join(' '))
    await api().then(setCards, (e) => setError(String(e.message)))
  }
  useEffect(() => {
    void reload()
    // iOS rarely fires "online" for a web app, so also sync whenever the app comes back to the screen.
    const onVisible = () => document.visibilityState === 'visible' && void reload()
    addEventListener('online', reload)
    addEventListener('offline', reload)
    document.addEventListener('visibilitychange', onVisible)
    // Keeps the online badge honest while the app stays open (one tiny request every 20 s).
    const timer = setInterval(() => document.visibilityState === 'visible' && void reload(), 20000)
    return () => {
      removeEventListener('online', reload)
      removeEventListener('offline', reload)
      document.removeEventListener('visibilitychange', onVisible)
      clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const later = (op: Parameters<typeof enqueue>[0]) => {
    enqueue(op)
    setWaiting(pending())
    setOnline(false)
    setError(null)
  }

  const save = async () => {
    if (!draft) return
    const { id, ...body } = draft
    try {
      // A card that is itself still waiting to be created can only be changed in the outbox.
      if (id && id < 0) throw new TypeError('not on the server yet')
      const saved: Card = await api(id ? `/${id}` : '', { method: id ? 'PUT' : 'POST', body: JSON.stringify(body) })
      setDraft(null)
      setShown(saved)
      setError(null)
      await reload()
    } catch (e) {
      if (!isOffline(e)) return setError(`Could not save: ${(e as Error).message}`)
      const card = { id: id ?? -Date.now(), ...body }
      later({ kind: id ? 'update' : 'create', id: card.id, body })
      setDraft(null)
      setShown(card)
    }
  }

  const remove = async (card: Card) => {
    try {
      if (card.id < 0) throw new TypeError('not on the server yet')
      await api(`/${card.id}`, { method: 'DELETE' })
      setShown(null)
      setError(null)
      await reload()
    } catch (e) {
      if (!isOffline(e)) return setError(`Could not delete: ${(e as Error).message}`)
      later({ kind: 'delete', id: card.id })
      setShown(null)
    }
  }

  // A new card starts with the camera open; editing starts on the form.
  const edit = (card: Draft) => {
    setDraft(card)
    setScanning(!card.id)
  }

  const show = (card: Card | null) => {
    setShown(card)
    setConfirmDelete(false)
  }

  const all = withPending(cards, waiting)
  const unsynced = new Set(waiting.map((op) => op.id))
  const visible = search(all, query, (c) => c.name)
  // Same rule as the server's unique index: codes compared after trimming spaces.
  const duplicate = draft && all.find((c) => c.id !== draft.id && c.code.trim() === draft.code.trim())
  const codeError = !draft?.code.trim()
    ? null
    : duplicate
      ? `This number is already saved for ${duplicate.name}.`
      : !canDraw(draft.format, draft.code)
        ? 'This number cannot be shown as a barcode.'
        : null
  // A warning only: some stores print numbers that look like a retail barcode without being one.
  const badDigit = draft && !codeError ? checkDigitError(draft.code) : null
  const codeWarning = badDigit && `This looks like an ${badDigit.kind} number, but its last digit should be ${badDigit.expected}. Check it for a typo; you can still save it.`
  const canSave = !!draft && !!draft.name.trim() && !!draft.code.trim() && !codeError

  return (
    // On phones the bottom padding keeps the last card clear of the add button.
    <VStack gap={6} padding={6} maxWidth={960} style={{ marginInline: 'auto', paddingBottom: phone ? 96 : undefined }}>
      <HStack justify="between" align="center" gap={3}>
        <VStack gap={1}>
          <Heading level={1}>Fidelio</Heading>
          <HStack gap={2}>
            {online !== null &&
              (online ? (
                <Badge variant="success" icon={<Icon icon={Wifi} />} label="Online" />
              ) : (
                <Badge variant="warning" icon={<Icon icon={WifiOff} />} label={waiting.length ? `Offline, ${waiting.length} to sync` : 'Offline'} />
              ))}
            {all.length > 0 && (
              <Badge
                icon={<Icon icon={CreditCard} />}
                label={query.trim() ? `${visible.length} of ${all.length}` : `${all.length} ${all.length === 1 ? 'card' : 'cards'}`}
              />
            )}
          </HStack>
        </VStack>
        {!phone && <Button variant="primary" label="Add card" icon={<Icon icon={Plus} />} onClick={() => edit(EMPTY)} />}
      </HStack>

      {error && <Text color="secondary">{error}</Text>}

      {all.length > 0 && <TextInput label="Search cards" isLabelHidden placeholder="Search cards" startIcon="search" hasClear value={query} onChange={setQuery} />}

      {all.length === 0 ? (
        <EmptyState
          title="No cards yet"
          description="Add a loyalty card to keep its barcode at hand."
          actions={<Button variant="primary" label="Add card" onClick={() => edit(EMPTY)} />}
        />
      ) : visible.length === 0 ? (
        <EmptyState title="No matches" description={`No card name matches "${query}".`} />
      ) : (
        <Grid columns={{ minWidth: 220 }} gap={3}>
          {visible.map((card) => (
            <ClickableCard key={card.id} label={`Show ${card.name}`} onClick={() => show(card)}>
              <HStack gap={3} vAlign="start">
                <StoreLogo name={card.name} size="lg" />
                <VStack gap={1} style={{ minWidth: 0 }}>
                  <Heading level={2} maxLines={1}>{card.name}</Heading>
                  <Text type="supporting" color="secondary">{card.code}</Text>
                  {(card.notes || unsynced.has(card.id)) && (
                    <HStack gap={1} style={{ minWidth: 0 }}>
                      {unsynced.has(card.id) && <Badge variant="warning" icon={<Icon icon={CloudOff} />} label="Not synced" />}
                      {card.notes && <Badge label={<span style={ELLIPSIS}>{card.notes}</span>} style={{ maxWidth: '100%' }} />}
                    </HStack>
                  )}
                </VStack>
              </HStack>
            </ClickableCard>
          ))}
        </Grid>
      )}

      <Dialog isOpen={!!shown} onOpenChange={(open) => !open && show(null)} width={480} variant={dialogVariant}>
        {shown && (
          <VStack gap={4} style={SCROLL}>
            <DialogHeader title={shown.name} onOpenChange={(open) => !open && show(null)} />
            <VStack gap={2} hAlign="center">
              <Barcode format={shown.format} code={shown.code} />
              <Text type="code" hasTabularNumbers>{shown.code}</Text>
            </VStack>
            {shown.notes && <Text as="p">{shown.notes}</Text>}
            <HStack gap={2} justify="end">
              <Button
                variant="destructive"
                label={confirmDelete ? 'Confirm delete' : 'Delete'}
                icon={<Icon icon={Trash2} />}
                onClick={() => (confirmDelete ? remove(shown) : setConfirmDelete(true))}
              />
              <Button label="Edit" icon={<Icon icon={Pencil} />} onClick={() => edit(shown)} />
            </HStack>
          </VStack>
        )}
      </Dialog>

      <Dialog isOpen={!!draft} onOpenChange={(open) => !open && setDraft(null)} purpose="form" width={480} variant={dialogVariant}>
        {draft && (
          <form
            style={SCROLL}
            onSubmit={(e) => {
              e.preventDefault()
              if (canSave) save()
            }}
          >
            <VStack gap={4}>
              <DialogHeader title={draft.id ? 'Edit card' : 'Add card'} onOpenChange={(open) => !open && setDraft(null)} />
              {scanning ? (
                <VStack gap={3}>
                  <Text color="secondary">Point the camera at the barcode on your card.</Text>
                  <Scanner
                    onResult={(code, format) => {
                      setDraft((d) => d && { ...d, code, format })
                      setScanning(false)
                    }}
                  />
                  <Button label="Type the number instead" onClick={() => setScanning(false)} />
                </VStack>
              ) : (
                <>
                  <StorePicker value={draft.name} onChange={(name) => setDraft({ ...draft, name })} />
                  <TextInput
                    label="Card number"
                    isRequired
                    autoComplete="off"
                    value={draft.code}
                    onChange={(code) => setDraft({ ...draft, code, format: guessFormat(code) })}
                    status={codeError ? { type: 'error', message: codeError } : codeWarning ? { type: 'warning', message: codeWarning } : undefined}
                  />
                  <Button label={draft.code ? 'Scan again' : 'Scan with camera'} icon={<Icon icon={ScanBarcode} />} onClick={() => setScanning(true)} />
                  <TextInput label="Notes" isOptional value={draft.notes} onChange={(notes) => setDraft({ ...draft, notes })} />
                </>
              )}
              <HStack gap={2} justify="end">
                <Button label="Cancel" onClick={() => setDraft(null)} />
                {!scanning && <Button variant="primary" type="submit" label="Save" isDisabled={!canSave} />}
              </HStack>
            </VStack>
          </form>
        )}
      </Dialog>

      {phone && <Button variant="primary" label="Add card" isIconOnly elevation="high" icon={<Icon icon={Plus} size="lg" />} onClick={() => edit(EMPTY)} style={FAB} />}
    </VStack>
  )
}
