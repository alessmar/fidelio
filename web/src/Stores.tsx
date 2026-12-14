import { Avatar } from '@astryxdesign/core/Avatar'
import { Typeahead, TypeaheadItem, type SearchableItem } from '@astryxdesign/core/Typeahead'
import list from './stores.json'

// Common Italian chains; each logo is public/logos/<website>.png. A store without one shows its initials.
const STORES = list.map(([name, domain]) => ({ name, logo: `/logos/${domain}.png` }))

const fold = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim()
const byName = new Map(STORES.map((s) => [fold(s.name), s]))

export function StoreLogo({ name, size = 'md' }: { name: string; size?: 'sm' | 'md' | 'lg' }) {
  return <Avatar src={byName.get(fold(name))?.logo} name={name} size={size} shape="rounded" tooltip={false} />
}

const OTHER = 'other'
const items: SearchableItem[] = STORES.map((s) => ({ id: s.name, label: s.name }))

const source = {
  bootstrap: () => items,
  search(query: string) {
    const q = fold(query)
    const hits = items.filter((i) => fold(i.label).includes(q))
    // Any name works: offer what was typed when it is not exactly a listed store.
    return byName.has(q) || !q ? hits : [...hits, { id: OTHER, label: query.trim() }]
  },
}

/** Store field: pick a common store from the list, or type any other name. */
export function StorePicker({ value, onChange }: { value: string; onChange: (name: string) => void }) {
  return (
    <Typeahead
      label="Store"
      isRequired
      placeholder="Search or type a store"
      searchSource={source}
      value={value ? { id: value, label: value } : null}
      onChange={(item) => onChange(item?.label ?? '')}
      hasEntriesOnFocus
      maxMenuItems={items.length + 1}
      renderItem={(item) =>
        item.id === OTHER ? (
          <TypeaheadItem item={{ ...item, label: `Use "${item.label}"` }} icon={<StoreLogo name={item.label} size="sm" />} description="Not in the list" />
        ) : (
          <TypeaheadItem item={item} icon={<StoreLogo name={item.label} size="sm" />} />
        )
      }
    />
  )
}
