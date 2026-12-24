const GitQuotedEscapes: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  '\\': 92,
}

/** 影响 Git 状态的元数据所属目录前缀，项目根上的仓库返回空串。 */
export function getWorkbenchGitMetadataScope(path: string): string | null {
  const marker = /(^|\/)\.git\//u.exec(path)
  if (!marker) return null

  const metadata = path.slice(marker.index + marker[0].length)
  if (
    metadata === 'HEAD' ||
    metadata === 'index' ||
    metadata === 'packed-refs' ||
    metadata === 'info/exclude' ||
    metadata === 'refs' ||
    metadata.startsWith('refs/')
  )
    return path.slice(0, marker.index + marker[1].length)
  return null
}

/** 忽略规则或暂存区改变时，已经打开的文件也要更新 Git 忽略标记。 */
export function isWorkbenchGitIgnoreChangeForPath(changed: string, path: string): boolean {
  if (changed === '.gitignore' || changed.endsWith('/.gitignore'))
    return path.startsWith(changed.slice(0, -'.gitignore'.length))

  const scope = getWorkbenchGitMetadataScope(changed)
  return (
    scope !== null &&
    path.startsWith(scope) &&
    (changed === `${scope}.git/index` || changed === `${scope}.git/info/exclude`)
  )
}

/**
 * git 给特殊文件名（含引号、反斜杠、制表符、换行，或没关 core.quotePath 时的非 ASCII 字符）加的 C 风格
 * 引号还原成原文：`"a/\346\226\207.txt"` → `a/文.txt`。不带引号的原样返回。
 */
export function unquoteWorkbenchGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw

  const body = raw.slice(1, -1)
  const encoder = new TextEncoder()
  const bytes: number[] = []
  let index = 0
  while (index < body.length) {
    const char = String.fromCodePoint(body.codePointAt(index) ?? 0)
    if (char !== '\\') {
      bytes.push(...encoder.encode(char))
      index += char.length
      continue
    }
    const octal = body.slice(index + 1, index + 4)
    if (/^[0-7]{3}$/u.test(octal)) {
      bytes.push(Number.parseInt(octal, 8))
      index += 4
      continue
    }
    const escaped = body[index + 1] ?? ''
    bytes.push(GitQuotedEscapes[escaped] ?? escaped.charCodeAt(0))
    index += 2
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}
