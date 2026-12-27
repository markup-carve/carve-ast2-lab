// Author and bridge data: a `type` key in one of these maps does not make the map an AST node.
const opaqueKeys = new Set(['attrs', 'rowGroups', 'data', 'metadata', 'props', 'payload'])

export const isNode = (value: any): boolean => typeof value?.type === 'string'
export const isOpaque = (owner: any, key: string): boolean => isNode(owner) && opaqueKeys.has(key)

/** The nested entries of a node or record that can hold AST nodes; scalars are left out. */
export function contentEntries(value: any): [string, any][] {
  const node = isNode(value)
  const entries: [string, any][] = []
  for (const key in value) if (typeof value[key] === 'object' && !(node && opaqueKeys.has(key))) entries.push([key, value[key]])
  return entries
}
