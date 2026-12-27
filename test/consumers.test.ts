import { describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { coverage, slots12, slots20 } from '../src/consumers/walk.ts'
import { toPandoc, validatePandoc } from '../src/consumers/pandoc.ts'
import { toDocx, validateDocx } from '../src/consumers/docx.ts'
import { htmlToAst, parse, toAstJson } from '@markup-carve/carve'
import { upgrade } from '../src/upgrade.ts'

const hasPandoc = spawnSync('pandoc', ['--version']).status === 0
if (!hasPandoc) console.warn('pandoc is missing; Pandoc and DOCX consumer tests are skipped')
const text = (value: string) => ({ type: 'text', value })
const paragraph = (value: string) => ({ type: 'paragraph', children: [text(value)] })
const document = (children: any[]) => ({ type: 'document', children })
const table = { type: 'table', caption: { type: 'caption', children: [paragraph('Caption text')] }, columns: [{ type: 'table_column', resolvedAlign: 'right' }], children: [{ type: 'table_head', children: [{ type: 'table_row', children: [{ type: 'table_cell', children: [{ type: 'cell_paragraph', children: [text('Header')] }] }] }] }, { type: 'table_body', children: [{ type: 'table_row', children: [{ type: 'table_cell', children: [{ type: 'cell_paragraph', children: [text('Body')] }] }] }] }] }

describe('consumer walker', () => {
  it('reaches secondary caption and column slots', () => {
    const result = coverage(document([table]), slots20)
    expect(result.missing).toEqual([])
    expect(result.childrenReached).toBeLessThan(result.total)
  })
  it('fails coverage when a secondary slot is hidden', () => {
    const broken = { ...slots20, table: ['children'] }
    expect(coverage(document([table]), broken).missing).toContain('/children/0/caption')
  })
})

describe('walker coverage', () => {
  it('ignores an attribute named type', () => {
    const old = toAstJson(parse('{type=note}\n# Hi\n')) as any
    expect(coverage(old, slots12)).toMatchObject({ total: 3, reached: 3, missing: [] })
    expect(coverage(upgrade(old), slots20)).toMatchObject({ total: 3, reached: 3, missing: [] })
  })
  it('reaches ruby text in both versions', () => {
    const old = toAstJson(htmlToAst('<p><ruby>東<rt>とう</rt></ruby></p>').value) as any
    expect(coverage(old, slots12)).toMatchObject({ total: 5, reached: 5, missing: [] })
    expect(coverage(upgrade(old), slots20)).toMatchObject({ total: 6, reached: 6, missing: [] })
  })
  it('looks each node up once', () => {
    const includes = vi.spyOn(Array.prototype, 'includes')
    coverage(document(Array.from({ length: 50 }, () => paragraph('word'))), slots20)
    const calls = includes.mock.calls.length
    includes.mockRestore()
    expect(calls).toBeLessThan(50)
  })
})

describe.skipIf(!hasPandoc)('Pandoc consumers', () => {
  it('accepts tables and preserves constructors', () => {
    const checked = validatePandoc(toPandoc(document([table])).doc)
    expect(checked.ok).toBe(true)
    expect(checked.native).toContain('Table')
    expect(checked.native).toContain('Header')
  })
  it('writes a referenced footnote as a Pandoc Note', () => {
    const tree = document([paragraph('Before'), { type: 'footnote', key: 'a', children: [paragraph('Footnote body')] }, { type: 'paragraph', children: [{ type: 'footnote_ref', key: 'a' }] }])
    const result = toPandoc(tree)
    expect(result.losses).toEqual([])
    expect(validatePandoc(result.doc).native).toContain('Note')
  })
  it('rejects a broken Pandoc document', () => {
    expect(validatePandoc({ 'pandoc-api-version': [1, 23, 1], meta: {}, blocks: [{ t: 'Bogus' }] }).ok).toBe(false)
  })
  it('reads DOCX tables and captions', () => {
    const checked = validateDocx(toDocx(document([table])).bytes)
    expect(checked.ok).toBe(true)
    expect(JSON.stringify(checked.json)).toContain('Header')
    expect(JSON.stringify(checked.json)).toContain('Caption')
    expect(JSON.stringify(checked.json)).toContain('text')
  })
  it('preserves a colspan through the DOCX read', () => {
    const wide = document([{ type: 'table', children: [{ type: 'table_body', children: [{ type: 'table_row', children: [
      { type: 'table_cell', colspan: 2, children: [{ type: 'cell_paragraph', children: [text('wide')] }] },
      { type: 'table_cell', span: 'colspan', children: [] },
    ] }] }] }])
    const checked = validateDocx(toDocx(wide).bytes)
    expect(checked.ok).toBe(true)
    expect(checked.json?.blocks[0].c[4][0][3][0][1][0][3]).toBe(2)
  })
  it('rejects corrupt DOCX XML', () => {
    const bytes = toDocx(document([paragraph('Hi')])).bytes
    const broken = Buffer.from(bytes)
    const index = broken.indexOf('<w:document')
    expect(index).toBeGreaterThan(0)
    broken[index + 1] = 0
    expect(validateDocx(broken).ok).toBe(false)
  })
})

describe('trial writer review fixes', () => {
  it('DOCX reports inline markup it cannot write', () => {
    const tree = upgrade(toAstJson(parse('|= A |\n| *bold* |\n')) as any)
    expect(toDocx(tree).losses.some((l: any) => l.type === 'strong')).toBe(true)
  })

  it('Pandoc keeps the source column of a cell after a span marker', () => {
    const tree = upgrade(toAstJson(parse('|= A |= B |= C |\n| x |< | y |\n')) as any)
    tree.children[0].columns[1].resolvedAlign = 'right'
    tree.children[0].columns[2].resolvedAlign = 'center'
    const found: any[] = []
    const visit = (x: any) => {
      if (!Array.isArray(x)) { if (x && typeof x === 'object') Object.values(x).forEach(visit); return }
      if (x.length === 5 && typeof x[1]?.t === 'string' && x[1].t.startsWith('Align') && JSON.stringify(x[4]).includes('"y"')) found.push(x[1].t)
      x.forEach(visit)
    }
    visit(toPandoc(tree).doc)
    expect(found).toEqual(['AlignCenter'])
  })
})

describe('DOCX cell alignment', () => {
  it('sits on the paragraph holding the cell text', () => {
    const tree = upgrade(toAstJson(parse('|= A |\n| x |\n')) as any)
    tree.children[0].columns[0].resolvedAlign = 'right'
    const xml = toDocx(tree).bytes.toString('latin1')
    expect(xml).toMatch(/<w:jc w:val="right"\/><\/w:pPr><w:r><w:t xml:space="preserve">x</)
  })
})

describe('DOCX image placeholder', () => {
  it('is reported as a loss', () => {
    const tree = upgrade(toAstJson(parse('![a](x.png)\n^ Caption\n')) as any)
    expect(toDocx(tree).losses.some((l: any) => l.type === 'image')).toBe(true)
  })
})

describe('footnote index', () => {
  it('ignores an attribute map that looks like a footnote', () => {
    const tree = upgrade(toAstJson(parse('{type=footnote key=n}\n# Hi\n')) as any)
    expect(toPandoc(tree).losses).toEqual([])
  })
})

describe('merged table cells', () => {
  const convert = (source: string) => toPandoc(upgrade(toAstJson(parse(source)) as any))
  const flat = (value: any): string => {
    if (Array.isArray(value)) return value.map(flat).join('')
    if (value?.t === 'Str') return value.c
    if (value?.t === 'Space') return ' '
    return value?.c ? flat(value.c) : ''
  }
  const grid = (part: any[]) => part.map((row) => row[1].map((cell: any) => [flat(cell[4]), cell[2], cell[3]]))
  const parts = (source: string) => {
    const { doc, losses } = convert(source)
    const [, , , head, bodies] = doc.blocks[0].c
    return { head: grid(head[1]), body: bodies.flatMap((body: any) => [...grid(body[2]), ...grid(body[3])]), losses: losses.map((loss) => loss.type) }
  }
  const xml = (source: string) => toDocx(upgrade(toAstJson(parse(source)) as any)).bytes.toString('latin1')

  it('Pandoc keeps the content of a blocked marker', () => {
    expect(parts('| ^ | < |\n+ x | y |\n')).toEqual({ head: [], body: [[['x y', 1, 2]]], losses: [] })
    expect(parts('| a | b |\n| ^ | < |\n+ x | y |\n').body).toEqual([[['a x', 2, 1], ['b', 1, 1]], [['y', 1, 1]]])
  })

  it('Pandoc writes a merged header', () => {
    expect(parts('|= A | < |\n| a | b |\n')).toEqual({ head: [[['A', 1, 2]]], body: [[['a', 1, 1], ['b', 1, 1]]], losses: [] })
  })

  it('Pandoc keeps columns under a header merged into the body', () => {
    const { head, body, losses } = parts('|= A |= B |\n|^ | d |\n')
    expect(head).toEqual([])
    expect(body).toEqual([[['A', 2, 1], ['B', 1, 1]], [['d', 1, 1]]])
    expect(losses).toEqual(['table_cell', 'table_cell'])
  })

  it('Pandoc ends a merge at an authored group boundary and reports it', () => {
    const { head, body, losses } = parts('{header-rows=1}\n| H | G |\n| ^ | b |\n')
    expect(head).toEqual([[['H', 1, 1], ['G', 1, 1]]])
    expect(body).toEqual([[['', 1, 1], ['b', 1, 1]]])
    expect(losses).toEqual(['table_cell'])
  })

  it('DOCX keeps the content of a blocked marker', () => {
    const out = xml('| a | b |\n| ^ | < |\n+ x | y |\n')
    expect(out).toContain('>y</w:t>')
    expect(out.match(/<w:tc>/g)).toHaveLength(4)
  })

  it('DOCX repeats the width of a merged cell in its later rows', () => {
    expect(xml('| A | < | C |\n| ^ | < | d |\n')).toContain('<w:gridSpan w:val="2"/><w:vMerge w:val="continue"/>')
  })

  it('DOCX marks a merged header row', () => {
    expect(xml('|= A | < |\n| a | b |\n')).toContain('<w:tblHeader w:val="true"/>')
  })

  it('both writers accept 130,000 rows', () => {
    const row = { type: 'table_row', children: [{ type: 'table_cell', header: false, children: [] }] }
    const tree = document([{ type: 'table', children: [{ type: 'table_body', children: Array(130000).fill(row) }] }])
    expect(toPandoc(tree).doc.blocks[0].c[4][0][3]).toHaveLength(130000)
    expect(toDocx(tree).losses).toEqual([])
  })
})

describe('Pandoc text the reader sees', () => {
  const convert = (source: string) => toPandoc(upgrade(toAstJson(parse(source)) as any))
  const count = (doc: any, t: string) => JSON.stringify(doc).split(`"t":"${t}"`).length - 1

  it('writes a repeated footnote once and links back to it', () => {
    const { doc, losses } = convert('x[^n] y[^n]\n\n[^n]: Body.\n')
    expect(count(doc, 'Note')).toBe(1)
    const [, note, , again] = doc.blocks[0].c
    expect(note).toMatchObject({ t: 'Span', c: [['carve-fnref-1', [], []], [{ t: 'Note' }]] })
    expect(again.c[0].c[2]).toEqual(['#carve-fnref-1', ''])
    expect(losses).toEqual([{ type: 'footnote_ref', path: '/children/0/children/3' }])
  })

  it('writes each of a chain of repeated footnotes once', () => {
    const n = 14
    const { doc } = convert('start[^n0]\n\n' + Array.from({ length: n }, (_, i) => `[^n${i}]: ` + (i === n - 1 ? 'end' : `[^n${i + 1}]`.repeat(2))).join('\n\n') + '\n')
    expect(count(doc, 'Note')).toBe(n)
    expect(new Set(JSON.stringify(doc).match(/"carve-fnref-\d+"/g)).size).toBe(n - 1)
  })

  it('keeps a note at its first reference outside other notes', () => {
    const { doc } = convert('Read[^a] then[^b]\n\n[^a]: A[^b].\n\n[^b]: B-body.\n')
    const [, a, , b] = doc.blocks[0].c
    expect(JSON.stringify(a)).not.toContain('B-body')
    expect(JSON.stringify(a)).toContain('"#carve-fnref-1"')
    expect(b).toMatchObject({ t: 'Span', c: [['carve-fnref-1', [], []], [{ t: 'Note' }]] })
  })

  it('shows the number of the note and avoids authored ids', () => {
    const { doc } = convert('{#carve-fnref-1}\nx\n\na[^2] b[^1] c[^2]^[inline] d[^1]\n\n[^1]: one\n\n[^2]: two\n')
    const again = doc.blocks[1].c.filter((part: any) => part.t === 'Superscript').map((part: any) => [part.c[0].c[1][0].c, part.c[0].c[2][0]])
    expect(again).toEqual([['1', '#carve-fnref-2'], ['2', '#carve-fnref-3']])
  })

  it('numbers a figure before its caption and leaves a note without a number its label', () => {
    const labels = (source: string) => convert(source).doc.blocks.at(-1).c.filter((part: any) => part.t === 'Superscript').map((part: any) => part.c[0].c[1][0].c)
    expect(labels('> quote[^q]\n^ caption[^c]\n\nagain[^q] and[^c]\n\n[^q]: one\n\n[^c]: two\n')).toEqual(['1', '2'])
    const { doc } = convert('a[^x]\n\n[^x]: b[^deep] c[^deep]\n\n[^deep]: d\n')
    expect(JSON.stringify(doc)).toContain('[{"t":"Str","c":"deep"}],["#carve-fnref-1",""]')
  })

  it('keeps a task marker in an attributed paragraph', () => {
    const [list] = convert('- [x] {#task}\n  here\n').doc.blocks
    expect(list.c[0][0]).toMatchObject({ t: 'Div', c: [['task', [], []], [{ t: 'Para', c: [{ t: 'Str', c: '[x]' }, { t: 'Space' }, { t: 'Str', c: 'here' }] }]] })
  })

  it('leaves a footnote used once unwrapped', () => {
    const { doc, losses } = convert('x[^n]\n\n[^n]: Body.\n')
    expect(doc.blocks[0].c[1].t).toBe('Note')
    expect(losses).toEqual([])
  })

  it('keeps the source of unresolved references', () => {
    const { doc, losses } = convert('see [x][lost] ![alt][gone]\n')
    expect(doc.blocks[0].c.map((part: any) => part.c)).toEqual(['see ', '[x][lost]', ' ', '![alt][gone]'])
    expect(losses).toEqual([])
    expect(convert('[a\u2028%%b][lost]\n').doc.blocks[0].c).toEqual([{ t: 'Str', c: '[a\u2028%%b][lost]' }])
    expect(convert('[a\nb][lost]\n').doc.blocks[0].c.map((part: any) => part.t)).toEqual(['Str', 'SoftBreak', 'Str'])
  })

  it('keeps a link with an authored empty destination', () => {
    expect(convert('[y]()\n').doc.blocks[0].c[0].t).toBe('Link')
  })

  it('keeps paragraph attributes', () => {
    const { doc } = convert('[jump](#target)\n\n{#target .note lang=de}\nhere\n')
    expect(doc.blocks[0].t).toBe('Para')
    expect(doc.blocks[1]).toMatchObject({ t: 'Div', c: [['target', ['note'], [['lang', 'de']]], [{ t: 'Para' }]] })
  })
})

describe('DOCX XML', () => {
  const hasPython = spawnSync('python3', ['--version']).status === 0
  const convert = (value: string) => {
    const tree = upgrade(toAstJson(parse('| x |\n')) as any)
    tree.children[0].children[0].children[0].children[0].children[0].children[0].value = value
    return toDocx(tree)
  }

  it('replaces characters XML cannot hold and reports them', () => {
    const { bytes, losses } = convert('A\u0001B\ud800C')
    expect(bytes.toString('utf8')).toContain('>A\ufffdB\ufffdC<')
    expect(losses).toHaveLength(1)
    expect(losses[0].type).toBe('text')
  })

  it('keeps characters XML can hold', () => {
    const { bytes, losses } = convert('A\tB 東 😀 &')
    expect(bytes.toString('utf8')).toContain('>A\tB 東 😀 &amp;<')
    expect(losses).toEqual([])
  })

  it.skipIf(!hasPython)('is well-formed for an XML parser', () => {
    const script = 'import io,sys,zipfile,xml.dom.minidom as m\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\nfor n in z.namelist(): m.parseString(z.read(n))'
    expect(spawnSync('python3', ['-c', script], { input: convert('A\u0001B').bytes }).status).toBe(0)
  })
})
