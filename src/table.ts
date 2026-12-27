import type { Tree } from './upgrade.ts'

export interface Cover { origin: Tree, leads: boolean }

/**
 * Per row, the merged cell covering each span marker. A marker no merged cell
 * covers has no entry: it was blocked and stays a cell with its own content.
 * `leads` marks the first position of a merged cell in a later row.
 */
export function coveredMarkers(rows: Tree[]): Cover[][] {
  const covers: Cover[][] = rows.map(() => [])
  for (const [r, row] of rows.entries()) for (const [c, origin] of (row.children ?? []).entries()) {
    if ((origin.rowspan === undefined && origin.colspan === undefined) || covers[r][c]) continue
    for (let i = r; i < Math.min(rows.length, r + (origin.rowspan ?? 1)); i++) {
      const cells = rows[i].children ?? []
      if (i > r && (!cells[c]?.span || covers[i][c])) break
      for (let j = i === r ? c + 1 : c; j < Math.min(cells.length, c + (origin.colspan ?? 1)); j++) {
        if (cells[j].span) covers[i][j] ??= { origin, leads: j === c }
      }
    }
  }
  return covers
}

/** Head and body of a table without authored groups, the way the engine splits it. */
export function inferGroups(rows: Tree[], covers = coveredMarkers(rows)): { headerRun: number, groups: Tree[] } {
  let headerRun = 0
  while (headerRun < rows.length
    && (rows[headerRun].children ?? []).some((_: Tree, c: number) => !covers[headerRun][c])
    && rows[headerRun].children.every((cell: Tree, c: number) => cell.header || covers[headerRun][c])) headerRun++
  // A merged cell cannot cross groups, so a header reaching into the body keeps the table in one group.
  const crosses = headerRun < rows.length && covers[headerRun].some((cover) => cover.leads)
  const head = crosses ? 0 : headerRun
  const groups: Tree[] = []
  if (head) groups.push({ type: 'table_head', children: rows.slice(0, head) })
  if (head < rows.length || !head) groups.push({ type: 'table_body', children: rows.slice(head) })
  return { headerRun, groups }
}

export const tableWidth = (columns: unknown[], rows: Tree[], least = 0): number =>
  rows.reduce((width, row) => Math.max(width, row.children?.length ?? 0), Math.max(columns.length, least))
