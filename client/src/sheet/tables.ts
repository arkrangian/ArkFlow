import type { Definition } from '../api'

export type Rect = { startRow: number; startColumn: number; endRow: number; endColumn: number }
export type Grid = { cellData?: Record<number, Record<number, {v?: unknown; f?: unknown}>>; mergeData?: Rect[] }
export type Layout = 'raw_grid' | 'column_header' | 'row_header' | 'key_value'
export type StructuredLayout = Exclude<Layout, 'raw_grid'>
export type Field = {key: string; label: string; unit?: string | null; scale?: number}
export type Pair = {key_col: number; value_col: number}
export type Spec = {
  note?: string | null
  fields?: Field[]
  header_depth?: number
  fill_down?: boolean
  group_col?: number | null
  pairs?: Pair[]
  needs_review?: boolean
}
export type Picture = {
  attachment_id: string; sheet_id: string
  anchor: {row: number; col: number; width: number; height: number}
}
export const tableKey = (t: Definition) => t.id || t.client_key!
export const field = (label: string): Field => ({key: 'f_' + crypto.randomUUID().replaceAll('-', ''), label})

// 구조 표를 자유 영역으로 전환할 때도 이전 필드와 단위 설정을 남기지 않는다.
export function rawSpec(note?: string | null): Spec {
  if (note && ([...note].length > 500 || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(note)))
    throw new Error('표 메모는 제어 문자가 없는 500자 이내의 한 줄이어야 합니다.')
  return note?.trim() ? {note: note.trim()} : {}
}

export function sourceAddress(sheet: string, cell: string) {
  const prefix = /^[\p{L}\p{N}_.]+$/u.test(sheet) ? sheet : "'" + sheet.replaceAll("'", "''") + "'"
  return prefix + '!' + cell
}

export function column(n: number) {
  let s = ''
  for (let i = n + 1; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + (i - 1) % 26) + s
  return s
}
export const address = (r: number, c: number) => column(c) + (r + 1)
export const reference = (r: Rect) => address(r.startRow, r.startColumn) + ':' + address(r.endRow, r.endColumn)
export function parseRange(text: string): Rect {
  const m = /^([A-Z]{1,3})([1-9]\d{0,6})(?::([A-Z]{1,3})([1-9]\d{0,6}))?$/.exec(text.trim().toUpperCase())
  const col = (s: string) => [...s].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1
  const error = new Error('올바른 셀 주소나 범위를 입력하세요.')
  if (!m) throw error
  const r = {startRow: +m[2] - 1, startColumn: col(m[1]), endRow: +(m[4] ?? m[2]) - 1, endColumn: col(m[3] ?? m[1])}
  if (r.endRow < r.startRow || r.endColumn < r.startColumn || r.endColumn > 16383 || r.endRow > 1048575) throw error
  return r
}

export function overlaps(a: Rect, b: Rect) {
  return a.startRow <= b.endRow && b.startRow <= a.endRow && a.startColumn <= b.endColumn && b.startColumn <= a.endColumn
}
export const contains = (a: Rect, r: number, c: number) => a.startRow <= r && r <= a.endRow && a.startColumn <= c && c <= a.endColumn

export function validateRange(grid: Grid, draft: Definition, others: Definition[]) {
  const r = parseRange(draft.range_a1)
  if ((r.endRow - r.startRow + 1) * (r.endColumn - r.startColumn + 1) > 250_000) throw new Error('표 범위를 줄여 주세요.')
  if (others.some(t => !t.spec.needs_review && t.sheet_id === draft.sheet_id && tableKey(t) !== tableKey(draft) && overlaps(parseRange(t.range_a1), r))) throw new Error('다른 AI 표와 겹칩니다.')
  if (grid.mergeData?.some(m => overlaps(r, m) && !(contains(r, m.startRow, m.startColumn) && contains(r, m.endRow, m.endColumn)))) throw new Error('병합된 셀 전체를 포함하세요.')
  return r
}

const present = (v: unknown) => v !== null && v !== undefined && String(v).trim() !== ''
const title = (v: unknown) => typeof v === 'string' && present(v)
export const defaultPairs = (columns: number, skip?: number | null) => {
  const available = Array.from({length: columns}, (_, i) => i).filter(i => i !== skip)
  return Array.from({length: Math.floor(available.length / 2)}, (_, i) => ({key_col: available[i * 2], value_col: available[i * 2 + 1]}))
}

function reader(grid: Grid, r: Rect) {
  const merge = new Map<number, [number, number]>()
  for (const m of grid.mergeData || []) {
    if (!overlaps(r, m)) continue
    for (let i = Math.max(m.startRow, r.startRow); i <= Math.min(m.endRow, r.endRow); i++)
      for (let j = Math.max(m.startColumn, r.startColumn); j <= Math.min(m.endColumn, r.endColumn); j++)
        merge.set(i * 16384 + j, [m.startRow, m.startColumn])
  }
  return (row: number, col: number) => {
    const i = row + r.startRow, j = col + r.startColumn
    const [a, b] = merge.get(i * 16384 + j) ?? [i, j]
    const cell = grid.cellData?.[a]?.[b]
    return {address: address(a, b), value: cell?.v ?? cell?.f ?? null}
  }
}

// 구조 표의 방향을 추정한다. 신규 자유 영역에는 적용하지 않는다.
export function propose(grid: Grid, r: Rect) {
  const read = reader(grid, r)
  const h = r.endRow - r.startRow + 1, w = r.endColumn - r.startColumn + 1
  const valid = (transpose: boolean) => {
    for (let i = 0; i < (transpose ? h : w); i++) {
      const v = (n: number) => transpose ? read(i, n).value : read(n, i).value
      if (!title(v(0))) return false
      let paired = false
      for (let n = 1; n < (transpose ? w : h); n++) if (present(v(n))) { paired = true; break }
      if (!paired) return false
    }
    return true
  }
  const a = valid(false), b = valid(true), group_col = w % 2 ? 0 : null
  const pairs = defaultPairs(w, group_col)
  let cardRows = 0
  if (pairs.length) for (let i = 0; i < h && cardRows < 2; i++) {
    if (pairs.some(p => title(read(i, p.key_col).value) && present(read(i, p.value_col).value)) &&
        pairs.every(p => !present(read(i, p.key_col).value) || title(read(i, p.key_col).value))) cardRows++
  }
  const card = cardRows >= 2
  const merged = grid.mergeData?.some(m => overlaps(m, r) && (m.startRow === r.startRow || m.startColumn === r.startColumn))
  const layout: StructuredLayout = card && (!a || !b && pairs.length > 1) ? 'key_value' : b && !a ? 'row_header' : 'column_header'
  return {layout, spec: (layout === 'key_value' ? {pairs, group_col} : {header_depth: 1}) as Spec, confirm: a === b || card || !!merged}
}

export type Preview = {fields: Field[]; records: {group?: string; values: {label: string; raw: unknown; addr: string}[]}[]}
export function preview(grid: Grid, r: Rect, layout: StructuredLayout, spec: Spec): Preview {
  const read = reader(grid, r)
  const h = r.endRow - r.startRow + 1, w = r.endColumn - r.startColumn + 1
  const old = spec.fields || []
  const fields: Field[] = [], records: Preview['records'] = []
  if (layout !== 'key_value') {
    const transposed = layout === 'row_header', depth = spec.header_depth ?? 1
    if (depth < 1 || depth > 3 || depth >= (transposed ? w : h)) throw new Error('제목 다음에 데이터가 있어야 합니다.')
    const item = (i: number, j: number) => transposed ? read(j, i) : read(i, j)
    const cols = transposed ? h : w
    for (let c = 0; c < cols; c++) {
      const parts = new Map<string, string>()
      for (let i = 0; i < depth; i++) {
        const v = item(i, c)
        if (present(v.value)) parts.set(v.address, String(v.value).trim())
      }
      const label = [...parts.values()].join(' / ') || (transposed ? '행 ' : '열 ') + (c + 1)
      fields.push(old[c] ? {...old[c], label} : field(label))
    }
    for (let i = depth; i < (transposed ? w : h) && records.length < 3; i++) {
      const values = fields.map(({label}, j) => {
        const cell = item(i, j)
        return {label, raw: cell.value, addr: cell.address}
      })
      if (values.some(v => present(v.raw))) records.push({values})
    }
  } else {
    const {group_col: group} = spec
    const pairs = [...spec.pairs ?? []].sort((a, b) => a.key_col - b.key_col)
    const indexes = pairs.flatMap(p => [p.key_col, p.value_col])
    if (group != null) indexes.push(group)
    if (!pairs.length || new Set(indexes).size !== indexes.length || indexes.some(n => n < 0 || n >= w)) throw new Error('항목, 값, 그룹 열을 서로 다르게 지정하세요.')
    const byLabel = new Map<string, Field[]>(), previous = new Map<string, Field[]>()
    for (const f of old) {
      if (!previous.has(f.label)) previous.set(f.label, [])
      previous.get(f.label)!.push(f)
    }
    let anchor = '', record: Preview['records'][number] | undefined
    const occurrences = new Map<string, number>()
    for (let i = 0; i < h; i++) {
      const g = group == null ? undefined : read(i, group)
      if (!record || g && ((present(g.value) && g.address !== anchor) || (!present(g.value) && !spec.fill_down))) {
        anchor = g?.address ?? ''
        record = {group: String(g?.value ?? ''), values: []}
        occurrences.clear()
      }
      for (const pair of pairs) {
        const name = read(i, pair.key_col).value, cell = read(i, pair.value_col)
        if (!present(name) && !present(cell.value)) continue
        if (!present(name) || (group != null && !record.group)) throw new Error('값마다 항목명과 선택한 그룹을 확인하세요.')
        const label = String(name).trim()
        const n = occurrences.get(label) ?? 0
        occurrences.set(label, n + 1)
        if (!byLabel.has(label)) byLabel.set(label, [])
        const list = byLabel.get(label)!
        if (!list[n]) {
          list.push(previous.get(label)?.[n] ?? field(label))
          fields.push(list[n])
        }
        if (!record.values.length && records.length < 3) records.push(record)
        record.values.push({label, raw: cell.value, addr: cell.address})
      }
    }
  }
  return {fields, records}
}

export type Edit = {sheet: string; axis: 'row' | 'col' | 'sheet'; start: number; count: number; remove: boolean}
export function adjust(t: Definition, edit: Edit): Definition {
  const {axis, start, count, remove} = edit
  if (t.sheet_id !== edit.sheet || t.spec.needs_review) return t
  const review = () => ({...t, spec: {...t.spec, needs_review: true}})
  if (axis === 'sheet') return remove || t.layout_type !== 'raw_grid' ? review() : t
  const last = start + count - 1, row = axis === 'row'
  const r = parseRange(t.range_a1)
  const lo = row ? r.startRow : r.startColumn, hi = row ? r.endRow : r.endColumn
  if (start > hi) return t
  const a = Math.max(start - lo, 0), n = Math.min(last, hi) - Math.max(start, lo) + 1
  if (remove && n === hi - lo + 1) return review()
  const from = remove ? lo - Math.min(count, Math.max(lo - start, 0)) : lo + (start <= lo ? count : 0)
  const to = remove ? hi - Math.min(count, hi - start + 1) : hi + count
  if (row) { r.startRow = from; r.endRow = to } else { r.startColumn = from; r.endColumn = to }
  if (t.layout_type === 'raw_grid') return {...t, range_a1: reference(r)}

  const spec: Spec = {...t.spec}
  const dataAxis = row === (t.layout_type === 'column_header')
  const intersects = remove ? n > 0 : start > lo
  if (intersects) {
    if (t.layout_type === 'key_value') {
      if (!row) {
        const shift = (i: number) => i < a ? i : remove ? i < a + n ? -1 : i - n : i + count
        if (spec.group_col != null) spec.group_col = shift(spec.group_col)
        spec.pairs = spec.pairs?.map(p => ({key_col: shift(p.key_col), value_col: shift(p.value_col)}))
        if (spec.group_col === -1 || spec.pairs?.some(p => p.key_col < 0 || p.value_col < 0)) return review()
      }
    } else if (dataAxis) {
      const depth = spec.header_depth || 1
      if (remove && (a < depth || hi - lo + 1 - n <= depth)) return review()
      if (!remove && a < depth) return review()
    } else if (spec.fields) {
      spec.fields = [...spec.fields]
      if (remove) spec.fields.splice(a, n)
      else spec.fields.splice(a, 0, ...Array.from({length: count}, (_, i) => field((row ? '행 ' : '열 ') + (a + i + 1))))
    }
  }
  return {...t, spec, range_a1: reference(r)}
}

export function adjustImage(p: Picture, e: Edit): Picture[] {
  if (p.sheet_id !== e.sheet) return [p]
  if (e.axis === 'sheet') return []
  const axis = e.axis, pos = p.anchor[axis]
  if (pos < e.start) return [p]
  const next = e.remove ? Math.max(pos - e.count, e.start) : pos + e.count
  return [{...p, anchor: {...p.anchor, [axis]: next}}]
}
