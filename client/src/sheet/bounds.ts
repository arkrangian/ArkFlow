import type {Rect} from './tables.ts'

// 실행 취소 중에는 시트 크기가 선택 모델보다 한 명령 먼저 바뀔 수 있다.
export function bounded(range: Rect, rows: number, cols: number): Rect {
  if (range.startRow >= 0 && range.startColumn >= 0 && range.endRow < rows && range.endColumn < cols) return range
  const clamp = (index: number, size: number) => Math.max(0, Math.min(index, size - 1))
  return {
    startRow: clamp(range.startRow, rows), endRow: clamp(range.endRow, rows),
    startColumn: clamp(range.startColumn, cols), endColumn: clamp(range.endColumn, cols),
  }
}

export const MAX_ROWS = 1_048_576, MAX_COLUMNS = 16_384, MAX_CELLS = 1_000_000
export const sheetLimits = '시트당 최대 1,048,576행 · 16,384열, 통합 문서 전체 데이터·서식 셀 최대 100만 개'
export const cellLimit = '통합 문서의 데이터·서식 셀이 100만 개를 넘습니다. 범위를 줄여 주세요.'

export function dimensionError(rows:number, columns:number) {
  if (rows > MAX_ROWS) return '행은 최대 1,048,576행까지 추가할 수 있습니다.'
  if (columns > MAX_COLUMNS) return '열은 최대 16,384열까지 추가할 수 있습니다.'
}

// 비어 있는 격자 칸은 세지 않는다. 시트별로 따로 계산하면 여러 시트에 걸친 상한을 놓친다.
export function checkWorkbook(sheets:Record<string, {cellData?: Record<number, Record<number, unknown>>} | undefined>) {
  let remaining = MAX_CELLS
  for (const sheet of Object.values(sheets)) {
    for (const row of Object.values(sheet?.cellData ?? {})) {
      for (const col in row) {
        if (row[col] != null && --remaining < 0) throw new Error(cellLimit)
      }
    }
  }
}
