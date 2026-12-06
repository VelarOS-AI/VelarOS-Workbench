export function readWorkbenchLintPosition(
  lines: string[],
  row: unknown,
  column: unknown
): { row: number; column: number } | null {
  if (
    typeof row !== 'number' ||
    !Number.isInteger(row) ||
    row < 1 ||
    row > lines.length ||
    typeof column !== 'number' ||
    !Number.isInteger(column) ||
    column < 1
  )
    return null
  // These CLI formats count Unicode code points. The editor uses UTF-16 columns.
  const line = lines[row - 1]!
  let offset = 0
  for (let point = 1; point < column && offset < line.length; point += 1)
    offset += line.codePointAt(offset)! > 0xffff ? 2 : 1
  return { row, column: offset + 1 }
}
