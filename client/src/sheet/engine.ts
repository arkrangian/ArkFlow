import {BorderStyleTypes, BorderType, CanceledError, CommandType, Direction, createUniver, DOCS_NORMAL_EDITOR_UNIT_ID_KEY, IContextService, ICommandService, LifecycleService, LifecycleStages, LocaleType} from '@univerjs/presets'
import type {IDisposable, IWorkbookData} from '@univerjs/presets'
import {
  InsertRowCommand, InsertColCommand, InsertRowByRangeCommand, InsertColByRangeCommand, RemoveRowCommand, RemoveColCommand, RemoveSheetCommand,
  AddDecimalCommand, SubtractDecimalCommand, SetStyleCommand, AddWorksheetMergeCommand,
  DISABLE_AUTO_FOCUS_KEY, DocSelectionRenderService, IRenderManagerService, SheetsSelectionsService, SheetInterceptorService, UniverSheetsCorePreset,
} from '@univerjs/preset-sheets-core'
import ko from '@univerjs/preset-sheets-core/locales/ko-KR'
import '@univerjs/preset-sheets-core/lib/index.css'
import {bounded, checkWorkbook, dimensionError} from './bounds.ts'
import type {Definition} from '../api'
import {address, adjust, adjustImage, parseRange, reference} from './tables.ts'
import type {Edit, Picture, Rect} from './tables.ts'

export type SheetMeta = {tables: Definition[]; images: Picture[]}
export type Book = Partial<IWorkbookData> & {images?: Picture[]; date1904?: boolean; calc_pending?: boolean}
export type Pointer = {sheet: string; range: string; value: string; multiple: boolean; address: string}
const commands = new Map<string, [Edit['axis'], boolean]>([
  [InsertRowCommand.id, ['row', false]], [InsertColCommand.id, ['col', false]],
  [RemoveRowCommand.id, ['row', true]], [RemoveColCommand.id, ['col', true]], [RemoveSheetCommand.id, ['sheet', true]],
])
const mutation = 'sheet.mutation.table-geometry'
const delay = () => new Promise(resolve => setTimeout(resolve, 0))

export function createSheet(
  container: HTMLElement, data: Book,
  ui: {warn: (message: string) => void; read: () => SheetMeta; replace: (m: SheetMeta) => void; changed: () => void; point: (p: Pointer) => void},
) {
  const {univer, univerAPI} = createUniver({
    locale: LocaleType.KO_KR, locales: {[LocaleType.KO_KR]: ko},
    presets: [UniverSheetsCorePreset({container, header: false, toolbar: false, formulaBar: false,
      sheets: {allowArrowKeyWrapOnSheetBoundary: false, selectionAnimation: false},
    })],
  })
  const {images, date1904, calc_pending, ...source} = data
  const book = univerAPI.createWorkbook(source.sheetOrder?.length ? structuredClone(source) : {
    name: '통합 문서', sheetOrder: ['s1'], defaultStyle: {ff: 'Pretendard', fs: 11},
    sheets: {s1: {id: 's1', name: 'Sheet1', rowCount: 1000, columnCount: 100, defaultRowHeight: 30, defaultColumnWidth: 104}},
  })
  const injector = univer.__getInjector()
  const life = injector.get(LifecycleService)
  const service = injector.get(ICommandService)
  const shortcut = univerAPI.getShortcut()
  const disposables: IDisposable[] = []
  const current = () => book.getActiveSheet()
  let disposed = false, blocked = false, needsCalc = true, pending = false
  const context = injector.get(IContextService)
  const selections = injector.get(SheetsSelectionsService)
  let frame = 0, paint = 0
  function selection(s = current()) {
    // FRange 생성자 자체가 범위를 검사하므로 원시 선택부터 확인한다.
    const raw = selections.getCurrentSelections()
    const rowCount = s.getMaxRows(), columnCount = s.getMaxColumns()
    const active = raw.find(item => item.primary)?.range
    const range = active && bounded(active, rowCount, columnCount)
    const stale = raw.some(item => item.range !== bounded(item.range, rowCount, columnCount))
    return {range, stale, multiple: raw.length > 1}
  }
  function activeRange() {
    const s = current()
    const {range} = selection(s)
    return range && s.getRange(reference(range))
  }
  function refresh() {
    if (paint || disposed || life.stage < LifecycleStages.Rendered) return
    paint = requestAnimationFrame(() => {
      paint = 0
      if (disposed || !container.clientWidth || !container.clientHeight) return
      injector.get(IRenderManagerService).getRenderUnitById(book.id)?.engine.resize()
      current().refreshCanvas()
      sync()
    })
  }
  const observer = new ResizeObserver(refresh)
  observer.observe(container)
  // 가져오기나 탭 닫기로 첫 렌더 전에 폐기될 수 있다.
  const lifecycle = life.lifecycle$.subscribe(stage => {
    if (stage !== LifecycleStages.Rendered) return
    refresh()
    void document.fonts.ready.then(refresh)
  })
  disposables.push({dispose: () => lifecycle.unsubscribe()})
  function pointer(): Pointer {
    const s = current()
    const {range = parseRange('A1'), multiple} = selection(s)
    const anchor = address(range.startRow, range.startColumn)
    const cell = s.getSheet().getCellRaw(range.startRow, range.startColumn)
    return {sheet: s.getSheetId(), address: anchor, range: reference(range),
      value: String(cell?.f ?? cell?.v ?? cell?.p?.body?.dataStream?.trimEnd() ?? ''),
      multiple}
  }
  function sync() {
    if (!frame && !disposed) frame = requestAnimationFrame(() => {
      frame = 0
      if (disposed) return
      // 렌더 중에는 읽기만 하고 명령 처리가 끝난 뒤 남은 오래된 선택을 복구한다.
      const s = current()
      const {stale, range} = selection(s)
      if (stale) s.setActiveRange(s.getRange(range ? reference(range) : 'A1'))
      ui.point(pointer())
    })
  }
  // 우클릭과 확장 버튼이 같은 명령 경로에서 상한 검사를 받는다.
  disposables.push(service.beforeCommandExecuted(cmd => {
    const row = cmd.id === InsertRowByRangeCommand.id
    if (!row && cmd.id !== InsertColByRangeCommand.id) return
    const {range, subUnitId} = cmd.params as {range: Rect; subUnitId?: string}
    const s = subUnitId ? book.getSheetBySheetId(subUnitId) : current()
    if (!s) return
    const error = dimensionError(s.getMaxRows() + (row ? range.endRow - range.startRow + 1 : 0),
      s.getMaxColumns() + (row ? 0 : range.endColumn - range.startColumn + 1))
    if (error) {
      ui.warn(error)
      throw new CanceledError()
    }
  }))
  function dimensions() {
    const s = current()
    return {rows:s.getMaxRows(), columns:s.getMaxColumns()}
  }
  async function extend(axis:'row'|'col') {
    const s = current()
    if (book.isCellEditing() && !await book.endEditingAsync(true)) throw new Error('셀 입력을 먼저 마쳐 주세요.')
    if (disposed || s.getSheetId()!==current().getSheetId()) return
    const {rows, columns} = dimensions()
    const row = axis==='row'
    const error = dimensionError(rows + (row ? 500 : 0), columns + (row ? 0 : 26))
    if (error) throw new Error(error)
    // 셀별 서식 사본을 만들지 않고 빈 영역 하나만 기존 실행 취소 스택에 넣는다.
    const target = {unitId: book.id, subUnitId: s.getSheetId()}
    const ok = row ? await service.executeCommand(InsertRowCommand.id, {...target, direction:Direction.DOWN,
      range:{startRow:rows,endRow:rows+499,startColumn:0,endColumn:columns-1}})
      : await service.executeCommand(InsertColCommand.id, {...target, direction:Direction.RIGHT,
        range:{startRow:0,endRow:rows-1,startColumn:columns,endColumn:columns+25}})
    if (!ok) throw new Error('시트를 확장할 수 없습니다. 선택 범위를 확인해 주세요.')
    sync()
  }
  // 범위 및 앵커 변경을 원래 명령의 실행 취소 스택에 넣는다.
  disposables.push(service.registerCommand({
    id: mutation, type: CommandType.MUTATION,
    handler: (_, params) => { ui.replace(params as SheetMeta); return true },
  }))
  disposables.push(injector.get(SheetInterceptorService).interceptCommand({
    getMutations(command) {
      const operation = commands.get(command.id)
      const empty = {redos: [], undos: []}
      if (!operation) return empty
      const [axis, remove] = operation
      const {subUnitId, range} = command.params as {subUnitId?: string; range?: Rect}
      const start = (axis === 'row' ? range?.startRow : range?.startColumn) ?? 0
      const end = (axis === 'row' ? range?.endRow : range?.endColumn) ?? start
      const edit = {axis, remove, start, count: end - start + 1, sheet: subUnitId ?? current().getSheetId()}
      const before = ui.read()
      const after = {tables: before.tables.map(t => adjust(t, edit)), images: before.images.flatMap(p => adjustImage(p, edit))}
      if (!before.tables.length && !before.images.length) return empty
      return {redos: [{id: mutation, params: after}], undos: [{id: mutation, params: before}]}
    },
  }))
  disposables.push(service.onCommandExecuted((cmd, opts) => {
    if (cmd.id === 'sheet.operation.set-worksheet-active') sync()
    if (!cmd.id.startsWith('sheet.mutation.')) return
    sync()
    if (opts?.onlyLocal || opts?.fromChangeset || cmd.id.endsWith('set-worksheet-row-auto-height')) return
    needsCalc = true
    ui.changed()
  }))
  disposables.push(book.onSelectionChange(sync))
  sync()
  function block(value: boolean) {
    if (disposed) return
    // 셀 편집기 커서 동기화는 자동 포커스 설정과 별개로 blur 중 focus()를 호출한다.
    // 외부 컨트롤로 이동하는 동안 숨은 입력기만 포커스 대상에서 제외한다.
    const editor = injector.get(IRenderManagerService).getRenderUnitById(DOCS_NORMAL_EDITOR_UNIT_ID_KEY)
    const input = editor?.with(DocSelectionRenderService)?.inputElement
    if (input && input.inert !== value) input.inert = value
    if (blocked === value) return
    blocked = value
    context.setContextValue(DISABLE_AUTO_FOCUS_KEY, value)
    if (value) shortcut.disableShortcut()
    else shortcut.enableShortcut()
  }
  function select(sheet: string, range: string) {
    const target = book.getSheetBySheetId(sheet)
    const r = parseRange(range)
    if (!target || r.endColumn >= target.getMaxColumns() || r.endRow >= target.getMaxRows()) throw new Error('시트 범위를 확인하세요.')
    if (current().getSheetId() !== sheet) book.setActiveSheet(target)
    target.setActiveRange(target.getRange(reference(r)))
    const visible = target.getVisibleRange()
    if (!visible || visible.startRow > r.startRow || visible.startColumn > r.startColumn ||
        visible.endRow <= r.startRow || visible.endColumn <= r.startColumn)
      target.scrollToCell(Math.max(0,r.startRow-2), Math.max(0,r.startColumn-1))
    sync()
  }
  function formatState() {
    const active = disposed ? undefined : activeRange()
    const style = active?.getCellStyleData()
    const defaults = typeof source.defaultStyle === 'string' ? source.styles?.[source.defaultStyle] : source.defaultStyle
    return {
      bold: style?.bl === 1, italic: style?.it === 1, size: style?.fs ?? defaults?.fs ?? 11,
      align: ['general', 'left', 'center', 'right'][style?.ht ?? 0] ?? 'general',
      vertical: ['general', 'top', 'middle', 'bottom'][style?.vt ?? 0] ?? 'general',
      merged: active?.isPartOfMerge() ?? false, pattern: style?.n?.pattern || 'General',
    }
  }
  async function format(action: string, value = '') {
    const before = pointer()
    if (before.multiple && action !== 'undo' && action !== 'redo') throw new Error('한 번에 한 영역만 선택해 주세요.')
    if (book.isCellEditing()) {
      if (!await book.endEditingAsync(true) || book.isCellEditing()) throw new Error('셀 입력을 먼저 마쳐 주세요.')
      await delay()
      if (disposed || current().getSheetId() !== before.sheet) return
      select(before.sheet, before.range)
    }
    if (action === 'undo' || action === 'redo') {
      book[action]()
      sync()
      return
    }
    const s = current()
    const cellRange = activeRange()
    if (!cellRange || pointer().multiple) throw new Error('서식을 적용할 영역을 하나 선택하세요.')
    const range = cellRange.getRange()
    const {startRow, endRow, startColumn, endColumn} = range
    const count = (endRow - startRow + 1) * (endColumn - startColumn + 1)
    if (count > 250_000) throw new Error('서식을 적용할 범위를 25만 셀 이내로 선택해 주세요.')
    const target = {unitId: book.id, subUnitId: s.getSheetId()}
    const state = formatState()
    switch (action) {
      case 'bold': cellRange.setFontWeight(state.bold ? 'normal' : 'bold'); break
      case 'italic': cellRange.setFontStyle(state.italic ? 'normal' : 'italic'); break
      case 'size':
        if (!Number.isFinite(+value) || +value < 1 || +value > 409) throw new Error('글꼴 크기는 1~409 사이로 입력하세요.')
        cellRange.setFontSize(+value)
        break
      case 'fontColor':
      case 'fill':
        if (value && !/^#[\da-f]{6}$/i.test(value)) throw new Error('색상을 확인하세요.')
        service.syncExecuteCommand(SetStyleCommand.id, {...target, range,
          style: {type: action === 'fill' ? 'bg' : 'cl', value: value ? {rgb: value} : null}})
        break
      case 'borders': cellRange.setBorder(BorderType.ALL, BorderStyleTypes.THIN, '#64748b'); break
      case 'horizontal':
        if (value !== 'left' && value !== 'center' && value !== 'right') throw new Error('가로 정렬을 확인하세요.')
        cellRange.setHorizontalAlignment(value === 'right' ? 'normal' : value)
        break
      case 'vertical':
        if (value !== 'top' && value !== 'middle' && value !== 'bottom') throw new Error('세로 정렬을 확인하세요.')
        cellRange.setVerticalAlignment(value)
        break
      case 'merge': {
        if (state.merged) throw new Error('기존 병합을 해제한 뒤 다시 선택하세요.')
        if (count < 2) throw new Error('병합하려면 두 셀 이상 선택하세요.')
        // Univer의 기본 병합은 좌상단 이외의 값을 삭제하므로 명령 실행 전에 원본을 검사한다.
        for (let row = startRow; row <= endRow; row++) {
          for (let col = startColumn; col <= endColumn; col++) {
            if (row === startRow && col === startColumn) continue
            const raw = s.getSheet().getCellRaw(row, col)
            if (raw && (raw.f || raw.si || raw.p || (raw.v != null && raw.v !== '')))
              throw new Error('좌상단 이외의 셀에 값이나 수식이 있어 병합할 수 없습니다.')
          }
        }
        const merged = await service.executeCommand(AddWorksheetMergeCommand.id, {...target, selections: [range], defaultMerge: true})
        if (!merged) throw new Error('선택 영역을 병합할 수 없습니다.')
        break
      }
      case 'unmerge': {
        const matches = s.getSheet().getMergedCellRange(startRow, startColumn, endRow, endColumn)
        if (!matches.length) throw new Error('병합된 셀을 선택하세요.')
        if (matches.some(m => m.startRow < startRow || m.startColumn < startColumn || m.endRow > endRow || m.endColumn > endColumn)) {
          if (count === 1) s.getRange(reference(matches[0])).breakApart()
          else throw new Error('병합된 영역을 모두 포함하도록 선택하세요.')
        } else cellRange.breakApart()
        break
      }
      case 'number': cellRange.setNumberFormat(value === 'General' ? '' : value); break
      case 'moreDecimals': await service.executeCommand(AddDecimalCommand.id); break
      case 'lessDecimals': await service.executeCommand(SubtractDecimalCommand.id); break
      default: throw new Error('지원하지 않는 서식입니다.')
    }
    sync()
  }
  async function commit() {
    if (book.isCellEditing()) {
      if (!await book.endEditingAsync(true) || book.isCellEditing()) throw new Error('셀 입력을 먼저 마쳐 주세요.')
      await delay()
    }
    if (!needsCalc) return
    needsCalc = false
    const workbook = book.save()
    if (workbook.sheetOrder.some(id => Object.values(workbook.sheets[id]?.cellData ?? {})
      .some(row => Object.values(row).some(c => c && typeof c === 'object' && 'f' in c && c.f)))) {
      const engine = univerAPI.getFormula()
      try {
        const applied = engine.onCalculationResultApplied(4500)
        engine.executeCalculation()
        await applied
        pending = false
      } catch {
        pending = needsCalc = true
      }
    } else pending = false
  }
  return {
    pointer, sync, refresh, dimensions, extend, select, formatState, format, block, commit, rendered: () => life.onStage(LifecycleStages.Rendered),
    snapshot(): Book {
      const value = book.save()
      checkWorkbook(value.sheets)
      return {...value, images: ui.read().images, ...(date1904 && {date1904}), ...(pending && {calc_pending: true})}
    },
    sheet: (id: string) => book.getSheetBySheetId(id)?.getSheet().getSnapshot(),
    title: (id: string) => book.getSheetBySheetId(id)?.getSheetName(),
    write(p: Pointer, text: string) {
      const cell = book.getSheetBySheetId(p.sheet)?.getRange(p.address)
      if (!cell) throw new Error('해당 셀을 찾을 수 없습니다.')
      const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(text) && Number.isFinite(+text)
      cell.setValue(number ? +text : /^(true|false)$/i.test(text) ? text.toLowerCase() === 'true' : text)
      sync()
    },
    highlight(t: Definition) {
      if (disposed || life.stage < LifecycleStages.Rendered) return
      const target = current()
      if (t.sheet_id === target.getSheetId() && !t.spec.needs_review) {
        const rect = parseRange(t.range_a1)
        if (bounded(rect, target.getMaxRows(), target.getMaxColumns()) !== rect) return
        return target.getRange(t.range_a1).highlight({
          stroke: '#4f46e5', strokeWidth: 2, fill: 'rgba(79,70,229,0.03)', widgetSize: 0, autofillSize: 0,
        })
      }
    },
    picturePosition(p: Picture) {
      if (disposed || life.stage < LifecycleStages.Rendered) return
      const s = current()
      if (p.sheet_id !== s.getSheetId()) return
      const zoom = s.getZoom()
      const {row, col, width, height} = p.anchor
      const {sheetViewStartColumn: c = 0, sheetViewStartRow: r = 0, offsetX = 0, offsetY = 0} = book.getScrollStateBySheetId(p.sheet_id) || {}
      if (row < 0 || col < 0 || r < 0 || c < 0 || Math.max(row, r) >= s.getMaxRows() || Math.max(col, c) >= s.getMaxColumns()) return
      const start = s.getRange(r, c).getCellRect(), origin = s.getRange(0, 0).getCellRect()
      const cell = s.getRange(Math.floor(row), Math.floor(col)).getCellRect()
      return {left: (cell.left + col % 1 * cell.width - start.left + origin.left - offsetX) * zoom,
        top: (cell.top + row % 1 * cell.height - start.top + origin.top - offsetY) * zoom,
        width: width * zoom, height: height * zoom}
    },
    dispose() {
      block(false)
      disposed = true
      observer.disconnect()
      cancelAnimationFrame(paint)
      cancelAnimationFrame(frame)
      disposables.reverse().forEach(item => item.dispose())
      univer.dispose()
    },
  }
}
export type Engine = ReturnType<typeof createSheet>
