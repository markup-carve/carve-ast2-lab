import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contentEntries } from '../nodes.ts'
import { coveredMarkers, tableWidth } from '../table.ts'
import type { Tree } from '../upgrade.ts'

export interface Loss { type: string, path: string }
const item = (t: string, c?: unknown): any => c === undefined ? { t } : { t, c }
const attr = (node: Tree): any[] => [node.attrs?.id ?? '', node.attrs?.classes ?? [], Object.entries(node.attrs?.keyValues ?? {})]
const align = (value?: string) => item(value === 'left' ? 'AlignLeft' : value === 'right' ? 'AlignRight' : value === 'center' ? 'AlignCenter' : 'AlignDefault')
export function toPandoc(tree: Tree): { doc: Tree, losses: Loss[] } {
  const losses: Loss[] = []
  const footnotes = new Map<string, { node: Tree, path: string }>()
  // Undefined while the note's own body is being written.
  const notes = new Map<string, Tree | undefined>()
  // The first reference outside note bodies and short captions holds the note: writers drop nested notes.
  const visible = new Map<string, string>()
  const links: { key: string, text: Tree, target: any[] }[] = []
  const ids = new Set<string>()
  let scanning = true
  let hidden = 0
  const hide = <T>(write: () => T): T => { hidden++; const result = write(); hidden--; return result }
  function index(value: any, path: string) {
    if (Array.isArray(value)) { value.forEach((child, i) => index(child, `${path}/${i}`)); return }
    if (!value || typeof value !== 'object') return
    if (value.type === 'footnote' && value.key && !footnotes.has(value.key)) footnotes.set(value.key, { node: value, path })
    if (value.attrs?.id) ids.add(value.attrs.id)
    for (const [key, child] of contentEntries(value)) index(child, `${path}/${key}`)
  }
  index(tree, '')
  const loss = (node: Tree, path: string) => { losses.push({ type: node.type, path }); return [] }
  const inlineList = (nodes: Tree[] = [], path: string): any[] => nodes.flatMap((node, i) => inline(node, `${path}/${i}`))
  const blocks = (nodes: Tree[] = [], path: string): any[] => nodes.flatMap((node, i) => block(node, `${path}/${i}`))
  const unresolved = (node: Tree, destination?: string) => node.key !== undefined && destination === undefined
  // An unresolved reference is its literal source; a comment-only line in it renders empty.
  const sourceText = (node: Tree, path: string): any[] => node.rawRef === undefined ? loss(node, path)
    : node.rawRef.split('\n').flatMap((line: string, i: number) => [...(i ? [item('SoftBreak')] : []), item('Str', /^[ \t]*%%/.test(line) ? '' : line)])
  function inline(node: Tree, path: string): any[] {
    const content = () => inlineList(node.children, `${path}/children`)
    switch (node.type) {
      case 'text': case 'escaped_text': case 'literal_inline': return [item('Str', node.value ?? '')]
      case 'soft_break': return [item('SoftBreak')]
      case 'cell_wrap': return [item('Space')]
      case 'hard_break': return [item('LineBreak')]
      case 'non_breaking_space': return [item('Str', '\u00a0')]
      case 'smart_punctuation': return [item('Str', node.glyph ?? node.source ?? '')]
      case 'code': return [item('Code', [attr(node), node.value ?? ''])]
      case 'emphasis': return [item('Emph', content())]
      case 'strong': return [item('Strong', content())]
      case 'underline': return [item('Underline', content())]
      case 'strike': case 'delete': return [item('Strikeout', content())]
      case 'highlight': return [item('Span', [['', ['mark'], []], content()])]
      case 'superscript': return [item('Superscript', content())]
      case 'subscript': return [item('Subscript', content())]
      case 'small_caps': return [item('SmallCaps', content())]
      case 'span': return [item('Span', [attr(node), content()])]
      case 'link':
        if (unresolved(node, node.href)) return sourceText(node, path)
        return [item('Link', [attr(node), content(), [node.href ?? '', node.tooltip ?? '']])]
      case 'image':
        if (unresolved(node, node.src)) return sourceText(node, path)
        return [item('Image', [attr(node), node.decorative ? [] : [item('Str', node.alt ?? '')], [node.src ?? '', node.tooltip ?? '']])]
      case 'autolink': return [item('Link', [attr(node), [item('Str', node.text ?? node.href ?? '')], [node.href ?? '', '']])]
      case 'raw_inline': return [item('RawInline', [node.format ?? '', node.value ?? ''])]
      case 'math': return [item('Math', [item(node.display ? 'DisplayMath' : 'InlineMath'), node.value ?? ''])]
      case 'inline_footnote': return [item('Note', [item('Para', hide(content))])]
      case 'footnote_ref': {
        const entry = footnotes.get(node.key)
        if (!entry || (notes.has(node.key) && !notes.get(node.key))) return loss(node, path)
        if (scanning) {
          if (!hidden && !visible.has(node.key)) visible.set(node.key, path)
          return []
        }
        if (notes.has(node.key) || (visible.get(node.key) ?? path) !== path) {
          // Pandoc notes have no identity: a further reference links to the one note.
          const text = item('Str', ''), target = ['', '']
          links.push({ key: node.key, text, target })
          loss(node, path)
          return [item('Superscript', [item('Link', [['', [], []], [text], target])])]
        }
        notes.set(node.key, undefined)
        const note = item('Note', hide(() => blocks(entry.node.children, `${entry.path}/children`)))
        notes.set(node.key, note)
        return [note]
      }
      default: return loss(node, path)
    }
  }
  const cell = (node: Tree, path: string, column: Tree | undefined, rowsLeft: number, isHeader: boolean) => {
    // Pandoc has no merge across row groups and no header cell in a body row.
    if ((node.rowspan ?? 1) > rowsLeft || (node.header && !isHeader)) loss(node, path)
    return [attr(node), align(node.align ?? column?.resolvedAlign), Math.min(node.rowspan ?? 1, rowsLeft), node.colspan ?? 1, blocks(node.children, `${path}/children`)]
  }
  const rows = (nodes: Tree[] = [], path: string, columns: Tree[], headerColumns = Infinity) => {
    const covers = coveredMarkers(nodes)
    return nodes.map((node, r) => [attr(node), (node.children ?? []).flatMap((child: Tree, c: number) => covers[r][c] ? [] : [cell(child, `${path}/${r}/children/${c}`, columns[c], nodes.length - r, c < headerColumns)])])
  }
  function caption(node?: Tree, path = ''): any[] { return [node?.short ? hide(() => inlineList(node.short, `${path}/short`)) : null, node ? blocks(node.children, `${path}/children`) : []] }
  function table(node: Tree, path: string): any {
    const columns = node.columns ?? []
    const groups = node.children ?? []
    const allRows = groups.flatMap((group: Tree) => group.children ?? [])
    const width = tableWidth(columns, allRows)
    const specs = Array.from({ length: width }, (_, i) => [align(columns[i]?.resolvedAlign), item('ColWidthDefault')])
    const head = groups.find((group: Tree) => group.type === 'table_head')
    const foot = groups.find((group: Tree) => group.type === 'table_foot')
    const heads = [attr(head ?? {}), rows(head?.children, `${path}/children/head`, columns)]
    const bodies = groups.filter((group: Tree) => group.type === 'table_body').map((group: Tree, i: number) => [attr(group), group.rowHeadColumns ?? 0, rows((group.children ?? []).slice(0, group.headRows ?? 0), `${path}/children/body/${i}/head`, columns), rows((group.children ?? []).slice(group.headRows ?? 0), `${path}/children/body/${i}/rows`, columns, group.rowHeadColumns ?? 0)])
    const feet = [attr(foot ?? {}), rows(foot?.children, `${path}/children/foot`, columns, 0)]
    return item('Table', [attr(node), caption(node.caption, `${path}/caption`), specs, heads, bodies, feet])
  }
  function block(node: Tree, path: string): any[] {
    const content = () => blocks(node.children, `${path}/children`)
    switch (node.type) {
      case 'paragraph': {
        const para = item('Para', inlineList(node.children, `${path}/children`))
        const attrs = attr(node)
        return attrs[0] || attrs[1].length || attrs[2].length ? [item('Div', [attrs, [para]])] : [para]
      }
      case 'cell_paragraph': return [item('Plain', inlineList(node.children, `${path}/children`))]
      case 'heading': return [item('Header', [node.level ?? 1, attr(node), inlineList(node.children, `${path}/children`)])]
      case 'code_block': {
        const title = (node.title ?? []).map((part: Tree, i: number) => {
          if (part.type === 'text') return part.value ?? ''
          loss(part, `${path}/title/${i}`)
          return ''
        }).join('')
        const attrs = attr({ attrs: { ...node.attrs, classes: [node.syntax, ...(node.attrs?.classes ?? [])].filter(Boolean) } })
        if (title) attrs[2].push(['title', title])
        return [item('CodeBlock', [attrs, node.value ?? ''])]
      }
      case 'block_quote': return [item('BlockQuote', content())]
      case 'section': case 'div': return [item('Div', [attr(node), content()])]
      case 'admonition': return [item('Div', [[node.attrs?.id ?? '', [node.kind ?? 'admonition', ...(node.attrs?.classes ?? [])], Object.entries(node.attrs?.keyValues ?? {})], [...(node.title?.length ? [item('Para', inlineList(node.title, `${path}/title`))] : []), ...content()]])]
      case 'list': {
        const items = (node.children ?? []).map((child: Tree, i: number) => {
          const content = blocks(child.children, `${path}/children/${i}/children`)
          if (!child.task) return content
          const mark = item('Str', `[${child.task.mark}]`)
          const first = child.children[0]?.type === 'paragraph' && content[0]?.t === 'Div' ? content[0].c[1][0] : content[0]
          if (first?.t === 'Para' || first?.t === 'Plain') first.c.unshift(mark, item('Space'))
          else content.unshift(item('Plain', [mark]))
          return content
        })
        if (node.marker?.kind === 'bullet') return [item('BulletList', items)]
        const styles: Record<string, string> = { '1': 'Decimal', a: 'LowerAlpha', A: 'UpperAlpha', i: 'LowerRoman', I: 'UpperRoman' }
        const delimiters: Record<string, string> = { '.': 'Period', ')': 'OneParen', '()': 'TwoParens' }
        return [item('OrderedList', [[node.marker?.start ?? 1, item(styles[node.marker?.style] ?? 'DefaultStyle'), item(delimiters[node.marker?.delimiter] ?? 'DefaultDelim')], items])]
      }
      case 'definition_list': {
        const entries: any[] = []
        for (const child of node.children ?? []) {
          if (child.type === 'definition_term') entries.push([inlineList(child.children, `${path}/children`), []])
          else if (child.type === 'definition_description' && entries.length) entries.at(-1)[1].push(blocks(child.children, `${path}/children`))
          else loss(child, `${path}/children`)
        }
        return [item('DefinitionList', entries)]
      }
      case 'table': return [table(node, path)]
      case 'figure': return [item('Figure', [attr(node), caption(node.caption, `${path}/caption`), content()])]
      case 'footnote': return []
      case 'raw_block': return [item('RawBlock', [node.format ?? '', node.value ?? ''])]
      case 'thematic_break': return [item('HorizontalRule')]
      case 'line_block': return [item('LineBlock', (node.children ?? []).map((child: Tree, i: number) => inlineList(child.children, `${path}/children/${i}/children`)))]
      case 'image': return [item('Para', inline(node, path))]
      default: return loss(node, path)
    }
  }
  // Number the notes as Pandoc does and point every further reference at its note.
  function linkNotes(doc: any[]) {
    const order: Tree[] = []
    const visit = (value: any): void => {
      if (Array.isArray(value)) { value.forEach(visit); return }
      if (!value || typeof value !== 'object') return
      if (value.t === 'Note') order.push(value)
      else if (value.t === 'Table') visit([value.c[1][1], value.c.slice(2)])
      else if (value.t === 'Figure') visit([value.c[2], value.c[1][1]])
      else visit(value.c)
    }
    if (!links.length) return
    visit(doc)
    const numbers = new Map(order.map((note, i) => [note, String(i + 1)]))
    const anchors = new Map<string, { id: string, number: string }>()
    let n = 1
    for (const { key, text, target } of links) {
      let anchor = anchors.get(key)
      if (!anchor) {
        const note = notes.get(key)!
        while (ids.has(`carve-fnref-${n}`)) n++
        anchor = { id: `carve-fnref-${n}`, number: numbers.get(note) ?? key } // A note only in other notes has no number.
        ids.add(anchor.id)
        anchors.set(key, anchor)
        Object.assign(note, item('Span', [[anchor.id, [], []], [item('Note', note.c)]]))
      }
      text.c = anchor.number
      target[0] = `#${anchor.id}`
    }
  }
  blocks(tree.children, '/children')
  scanning = false
  losses.length = 0
  const converted = blocks(tree.children, '/children')
  linkNotes(converted)
  for (const [key, entry] of footnotes) if (!notes.has(key)) loss(entry.node, entry.path)
  return { doc: { 'pandoc-api-version': [1, 23, 1], meta: {}, blocks: converted }, losses }
}
export function validatePandoc(doc: Tree): { ok: boolean, native: string, error: string } {
  const dir = mkdtempSync(join(tmpdir(), 'carve-pandoc-'))
  const path = join(dir, 'trial.json')
  try {
    writeFileSync(path, JSON.stringify(doc))
    const run = spawnSync('pandoc', ['-f', 'json', '-t', 'native', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 10000 })
    return { ok: run.status === 0, native: run.stdout ?? '', error: run.stderr ?? run.error?.message ?? '' }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
