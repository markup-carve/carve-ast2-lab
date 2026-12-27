import { describe, expect, it } from 'vitest'
import { citations, parse, toAstJson, fromAstJson, renderCarve } from '@markup-carve/carve'
import { countNodes, loadValidator } from '../src/measure.ts'
import { upgrade } from '../src/upgrade.ts'
import { downgrade } from '../src/downgrade.ts'

const validate20 = loadValidator('schema/ast-schema-2.0.json')
const validate12 = loadValidator('spec/resources/ast-schema.json')

function types(value: any): string[] {
  if (Array.isArray(value)) return value.flatMap(types)
  if (!value || typeof value !== 'object') return []
  return [...(value.type ? [value.type] : []), ...Object.values(value).flatMap(types)]
}

const cases: [string, string, string[]][] = [
  ['list', '* a\n* b\n', ['list', 'list_item']],
  ['task items', '- [ ] todo\n- [x] done\n', ['list', 'list_item']],
  ['table header defaults', '|=> a |\n|= b |\n| 1 |\n', ['table', 'table_column', 'table_head', 'table_body', 'table_cell']],
  ['table spans', '|= Wide|<|= Last|\n|a|b|c|\n', ['table', 'table_cell']],
  ['figure and caption', '![Apollo 11](apollo.jpg)\n^ Figure 1: First moon landing\n', ['figure', 'caption']],
  ['footnote', 'See[^n].\n\n[^n]: Note.\n', ['footnote', 'footnote_ref']],
  ['inline footnote', 'A note^[see *later*] inline.\n', ['inline_footnote']],
  ['reference', 'Read [intro][x].\n\n[x]: https://example.com\n', ['link_reference_definition', 'link']],
  ['abbreviation', 'The HTML spec.\n\n*[HTML]: HyperText Markup Language\n', ['abbreviation_def', 'abbreviation']],
  ['comment', 'Visible.\n\n%% hidden\n', ['comment']],
  ['math', 'Inline $`E = mc^2`.\n', ['math']],
  ['code block', '```python\nprint("hi")\n```\n', ['code_block']],
  ['image with alt', '![Apollo](apollo.jpg)\n', ['image']],
  ['image without alt', '![](apollo.jpg)\n', ['image']],
  ['extension', ':_[x]\n', ['inline_extension']],
]

describe('2.0 upgrade and downgrade', () => {
  for (const [name, source, expected] of cases) it(name, () => {
    const parsed = parse(source)
    const original = toAstJson(parsed)
    const next = upgrade(original as any)
    expect(validate20(next), JSON.stringify(validate20.errors?.[0])).toBe(true)
    for (const type of expected) expect(types(next)).toContain(type)
    const previous = downgrade(next)
    expect(previous.losses).toEqual([])
    expect(validate12(previous.tree)).toBe(true)
    expect(previous.tree).toEqual(original)
    expect(renderCarve(fromAstJson(previous.tree as any))).toBe(renderCarve(parsed))
  })

  it('preserves schema-valid 1.2 optional-field presence', () => {
    const original = toAstJson(parse('- a\n\n%% comment\n')) as any
    const list = original.children[0]
    list.bulletChar = '-'
    const comment = original.children.find((node: any) => node.type === 'comment')
    delete comment.form
    expect(validate12(original)).toBe(true)
    const next = upgrade(original)
    expect(validate20(next), JSON.stringify(validate20.errors?.[0])).toBe(true)
    expect(downgrade(next).tree).toEqual(original)
  })

  it('reports foreign data removed by downgrade', () => {
    const next = upgrade(toAstJson(parse('Text.\n')) as any)
    next.children[0].data = { 'org.example.editor': { cursor: 1 } }
    next.children[0].dir = 'rtl'
    expect(validate20(next)).toBe(true)
    const result = downgrade(next)
    expect(result.losses).toContain('/children/0/data/org.example.editor')
    expect(result.losses).toContain('/children/0/dir')
    expect(validate12(result.tree)).toBe(true)
  })

  it('rejects unknown core fields', () => {
    const next = upgrade(toAstJson(parse('# Title\n')) as any)
    next.children[0].bogus = true
    expect(validate20(next)).toBe(false)
  })

  it('rejects a 1.2 list slot', () => {
    const next = upgrade(toAstJson(parse('- a\n')) as any)
    next.children[0].items = next.children[0].children
    delete next.children[0].children
    expect(validate20(next)).toBe(false)
  })

  it('rejects a contradictory list marker', () => {
    const next = upgrade(toAstJson(parse('- a\n')) as any)
    next.children[0].marker.delimiter = '.'
    expect(validate20(next)).toBe(false)
  })

  it('rejects cell_wrap in a heading', () => {
    const next = upgrade(toAstJson(parse('# Title\n')) as any)
    next.children[0].children = [{ type: 'cell_wrap', line: 1 }]
    expect(validate20(next)).toBe(false)
  })
})

describe('reference namespace', () => {
  it('appears only with a key', () => {
    const tree = upgrade(toAstJson(parse('![a](x.png)\n')) as any)
    expect(JSON.stringify(tree)).not.toContain('"namespace"')
    expect(validate20(tree)).toBe(true)
    const image = JSON.parse(JSON.stringify(tree).replace('"type":"image"', '"type":"image","namespace":"link"'))
    expect(JSON.stringify(image)).toContain('"namespace":"link"')
    expect(validate20(image)).toBe(false)
  })
})

describe('table row groups', () => {
  it('are recounted from the current groups on downgrade', () => {
    const source = '{header-rows=2 footer-rows=1}\n| Region | Q1 |\n| Detail | EUR |\n|= North | 11 |\n|= South | 22 |\n| All | 33 |\n'
    expect(JSON.stringify(toAstJson(parse(source)))).toContain('"rowGroups"')
    const tree = upgrade(toAstJson(parse(source)) as any)
    const body = tree.children[0].children.find((g: any) => g.type === 'table_body')
    body.children.pop()
    const back = downgrade(tree).tree as any
    expect(validate12(back)).toBe(true)
    const groups = back.children[0].rowGroups
    const counted = groups.headRows + groups.footRows + groups.bodies.reduce((n: number, b: any) => n + b.headRows + b.bodyRows, 0)
    expect(back.children[0].rows.length).toBe(4)
    expect(counted).toBe(4)
  })
})

describe('downgrade of 2.0-only shapes', () => {
  it('reports a non-heading cross-reference as a loss', () => {
    const tree = upgrade(toAstJson(parse('# Intro {#intro}\n\nSee </#intro>.\n')) as any)
    const text = JSON.stringify(tree)
    expect(text).toContain('"type":"xref"')
    expect(text).toContain('"namespace":"heading"')
    expect(downgrade(tree).losses).toEqual([])
    const edited = JSON.parse(text.replace('"namespace":"heading"', '"namespace":"figure"'))
    expect(downgrade(edited).losses.some((l: string) => l.endsWith('/namespace'))).toBe(true)
  })

  it('keeps authored groups of a table that had no rowGroups', () => {
    const tree = upgrade(toAstJson(parse('|= a |= b |\n| 1 | 2 |\n')) as any)
    const table = tree.children[0]
    const body = table.children.find((g: any) => g.type === 'table_body')
    body.attrs = { classes: ['totals'] }
    const back = downgrade(tree).tree as any
    expect(validate12(back)).toBe(true)
    expect(back.children[0].rowGroups?.bodies?.[0]?.attrs).toEqual({ classes: ['totals'] })
  })

  const valid = (tree: any) => {
    expect(validate20(tree), JSON.stringify(validate20.errors?.[0])).toBe(true)
    const { tree: back, losses } = downgrade(tree)
    expect(validate12(back), JSON.stringify(validate12.errors?.[0])).toBe(true)
    return { node: (back as any).children[0], losses, carve: renderCarve(fromAstJson(back as any)) }
  }

  it('reads a cell with one wrapper and no sourceContent as inline', () => {
    const tree = upgrade(toAstJson(parse('| abc |\n')) as any)
    delete tree.children[0].children[0].children[0].children[0].sourceContent
    const { node, losses } = valid(tree)
    expect(node.rows[0].cells[0].children).toMatchObject([{ type: 'text', value: 'abc' }])
    expect(losses).toEqual([])
  })

  it('writes a wrapper beside other blocks as a paragraph and reports it', () => {
    const tree = upgrade(toAstJson(parse('| abc |\n')) as any)
    const cell = tree.children[0].children[0].children[0].children[0]
    delete cell.sourceContent
    cell.children.push(upgrade(toAstJson(parse('- x\n')) as any).children[0])
    const { node, losses } = valid(tree)
    expect(node.rows[0].cells[0].blocks.map((block: any) => block.type)).toEqual(['paragraph', 'list'])
    expect(losses).toEqual(['/children/0/children/0/children/0/children/0/children/0/type'])
  })

  it('turns a cell join into a line break where the cell has other blocks', () => {
    const tree = upgrade(toAstJson(parse('| abc |\n')) as any)
    const cell = tree.children[0].children[0].children[0].children[0]
    delete cell.sourceContent
    cell.children[0].children.push({ type: 'cell_wrap', line: 1 }, { type: 'text', value: 'd' })
    cell.children.push(upgrade(toAstJson(parse('- x\n')) as any).children[0])
    const { node, losses } = valid(tree)
    expect(node.rows[0].cells[0].blocks[0].children[1]).toEqual({ type: 'soft_break' })
    const wrapper = '/children/0/children/0/children/0/children/0/children/0'
    expect(losses).toEqual([`${wrapper}/type`, `${wrapper}/children/1/type`])
    const again = upgrade(downgrade(tree).tree as any)
    expect(validate20(again), JSON.stringify(validate20.errors?.[0])).toBe(true)
  })

  it('reports a block image flag on an unwrapped cell and leaves metadata alone', () => {
    const tree = upgrade(toAstJson(parse('| abc |\n')) as any)
    tree.children[0].children[0].children[0].children[0].children[0].blockImage = true
    tree.metadata = { type: 'table_cell' }
    expect(valid(tree).losses).toEqual(['/children/0/children/0/children/0/children/0/children/0/blockImage', '/metadata'])
  })

  it('writes a figure around an unsupported block as a composite figure and reports it', () => {
    const tree = upgrade(toAstJson(parse('![fig](x)\n^ cap\n')) as any)
    tree.children[0].children = [...upgrade(toAstJson(parse('# hi\n\ntext\n')) as any).children]
    tree.children[0].caption.short = [{ type: 'text', value: 's' }]
    const { node, losses, carve } = valid(tree)
    expect(node.type).toBe('figure_group')
    expect(node.children.map((child: any) => child.type)).toEqual(['heading', 'paragraph'])
    expect(losses).toEqual(['/children/0/type', '/children/0/caption/short'])
    expect(carve).toContain('^ cap')
    tree.children[0].children = []
    expect(valid(tree).node.type).toBe('figure_group')
  })

  it('reports the language of a code block and keeps its syntax', () => {
    for (const [fence, lang] of [['```', undefined], ['```js', 'js']]) {
      const tree = upgrade(toAstJson(parse(`${fence}\nx\n\`\`\`\n`)) as any)
      tree.children[0].lang = 'de'
      const { node, losses } = valid(tree)
      expect(node.lang).toBe(lang)
      expect(losses).toEqual(['/children/0/lang'])
    }
  })
})

describe('caption downgrade', () => {
  it('reports fields on the caption paragraph', () => {
    const tree = upgrade(toAstJson(parse('![a](x.png)\n^ A caption\n')) as any)
    expect(downgrade(tree).losses).toEqual([])
    tree.children[0].caption.children[0].attrs = { id: 'cap' }
    expect(downgrade(tree).losses.some((l: string) => l.endsWith('/caption/children/0/attrs'))).toBe(true)
  })
})

describe('block image flag', () => {
  it('is written only as true', () => {
    const tree = upgrade(toAstJson(parse('Just text.\n')) as any)
    expect(tree.stages).toContain('blockImagePromotion')
    expect(JSON.stringify(tree)).not.toContain('"blockImage"')
    expect(validate20(tree)).toBe(true)
    tree.children[0].blockImage = false
    expect(validate20(tree)).toBe(false)
  })
})

describe('citations', () => {
  it('keep their keys through both conversions', () => {
    const parsed = parse('[see @doe, p. 3; -@roe]\n\n[@doe]: info\n\n[@roe]: more\n', { extensions: [citations()] })
    const original = toAstJson(parsed) as any
    const next = upgrade(original)
    expect(validate20(next), JSON.stringify(validate20.errors?.[0])).toBe(true)
    expect(next.children[1]).toMatchObject({ type: 'citation_definition', key: 'doe', namespace: 'citation' })
    const previous = downgrade(next)
    expect(previous.losses).toEqual([])
    expect(validate12(previous.tree)).toBe(true)
    expect(previous.tree).toEqual(original)
    expect(renderCarve(fromAstJson(previous.tree as any))).toBe(renderCarve(parsed))
  })
})

describe('attributes named like node fields', () => {
  for (const attributes of ['type=table', 'type=text lang=en', 'type=note', 'type=footnote key=n', 'type=inline_extension name=x']) it(`stay data: {${attributes}}`, () => {
    const original = toAstJson(parse(`{${attributes}}\n# Hi\n`)) as any
    expect(validate12(original)).toBe(true)
    expect(countNodes(original)).toBe(3)
    const next = upgrade(original)
    expect(validate20(next), JSON.stringify(validate20.errors?.[0])).toBe(true)
    expect(next.children[0].attrs).toEqual(original.children[0].attrs)
    expect(next.extensions).toBeUndefined()
    expect(countNodes(next)).toBe(3)
    expect(downgrade(next)).toEqual({ tree: original, losses: [] })
  })

  it('stay data on table groups', () => {
    const original = toAstJson(parse('{header-rows=1}\n| a |\n| b |\n')) as any
    original.children[0].rowGroups.bodies[0].attrs = { keyValues: { type: 'table' } }
    expect(validate12(original)).toBe(true)
    expect(downgrade(upgrade(original)).tree).toEqual(original)
  })

  it('stay data in an extension payload', () => {
    const original = toAstJson(parse('Text.\n')) as any
    original.children[0] = { type: 'block_extension', name: 'org.example.chart', fallback: original.children[0], payload: { format: 'json', value: { type: 'table', lang: 'en' } } }
    expect(validate12(original)).toBe(true)
    expect(downgrade(upgrade(original))).toEqual({ tree: original, losses: [] })
  })
})

describe('table groups inferred from header cells', () => {
  const shape = (source: string) => {
    const original = toAstJson(parse(source))
    const next = upgrade(original as any)
    expect(validate20(next), JSON.stringify(validate20.errors?.[0])).toBe(true)
    expect(downgrade(next)).toEqual({ tree: original, losses: [] })
    const table = next.children[0]
    return { groups: table.children.map((g: any) => [g.type, g.children.length]), align: table.columns.map((c: any) => c.resolvedAlign) }
  }

  it('counts a merged header row as a head', () => {
    expect(shape('|= A | < |\n| a | b |\n').groups).toEqual([['table_head', 1], ['table_body', 1]])
    expect(shape('|= A |= B |\n|= C | ^ |\n| a | b |\n').groups).toEqual([['table_head', 2], ['table_body', 1]])
  })

  it('does not treat a blocked marker as part of a merged header', () => {
    expect(shape('| ^ |= A |\n| a | b |\n').groups).toEqual([['table_body', 2]])
  })

  it('keeps rows together when a header cell reaches into the body', () => {
    expect(shape('|= A |= B |\n|^ | d |\n').groups).toEqual([['table_body', 2]])
    expect(shape('|= A |=> B |\n|^ | d |\n').align).toEqual([undefined, 'right'])
  })

  it('takes column alignment from the last header row that sets one', () => {
    expect(shape('|=> A |\n|=< B |\n| x |\n').align).toEqual(['left'])
    expect(shape('|=> A |\n|= B |\n| x |\n').align).toEqual(['right'])
    expect(shape('|=> A | < |\n| x | y |\n').align).toEqual(['right', undefined])
    expect(shape('| a |\n|=> B |\n| x |\n').align).toEqual([undefined])
  })

  it('upgrades a table with 130,000 rows', () => {
    expect(upgrade(toAstJson(parse('| x |\n'.repeat(130000))) as any).children[0].columns).toHaveLength(1)
  })

  it('downgrades an edited boundary as an explicit group', () => {
    const tree = upgrade(toAstJson(parse('|= H |\n|= B |\n| z |\n')) as any)
    const [head, body] = tree.children[0].children
    body.children.unshift(head.children.pop())
    expect(validate20(tree)).toBe(true)
    const { tree: back, losses } = downgrade(tree)
    expect(losses).toEqual([])
    expect(validate12(back)).toBe(true)
    expect(back.children[0].rowGroups).toEqual({ headRows: 1, bodies: [{ headRows: 0, bodyRows: 2 }], footRows: 0 })
    expect(upgrade(back).children[0].children.map((g: any) => g.children.length)).toEqual([1, 2])
    expect(renderCarve(fromAstJson(back as any))).toContain('{header-rows=1}')
  })
})
