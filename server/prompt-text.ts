import type { ProviderContent } from '@getpaseo/plugin/server/provider'
import { match, P } from 'ts-pattern'

export function toPromptText(content: Exclude<ProviderContent, { type: 'image' }>): string {
  return match(content)
    .with({ type: 'text' }, ({ text }) => text)
    .with({ type: P.union('forge_change_request', 'github_pr') }, (request) => {
      const forge = request.type === 'github_pr' ? 'github' : request.forge
      return [
        `${forge ? `${forge} ` : ''}PR #${request.number}: ${request.title}`,
        request.url,
        ...(request.type === 'forge_change_request' && request.projectPath ? [`Project: ${request.projectPath}`] : []),
        ...(request.baseRefName ? [`Base: ${request.baseRefName}`] : []),
        ...(request.headRefName ? [`Head: ${request.headRefName}`] : []),
        ...(request.body ? ['', request.body] : []),
      ].join('\n')
    })
    .with({ type: P.union('forge_issue', 'github_issue') }, (issue) => {
      const forge = issue.type === 'github_issue' ? 'github' : issue.forge
      return [
        `${forge ? `${forge} ` : ''}Issue #${issue.number}: ${issue.title}`,
        issue.url,
        ...(issue.type === 'forge_issue' && issue.projectPath ? [`Project: ${issue.projectPath}`] : []),
        ...(issue.body ? ['', issue.body] : []),
      ].join('\n')
    })
    .with({ type: 'review' }, ({ mode, cwd, baseRef, comments }) =>
      [
        `Paseo review attachment (${mode})`,
        `CWD: ${cwd}`,
        ...(baseRef ? [`Base: ${baseRef}`] : []),
        ...comments.flatMap(
          ({ filePath, side, lineNumber, body, context: { hunkHeader, targetLine, lines } }, index) => [
            '',
            `Comment ${index + 1}: ${filePath}:${side}:${lineNumber}`,
            body,
            hunkHeader,
            ...lines.map((line) => {
              const marked =
                line.oldLineNumber === targetLine.oldLineNumber &&
                line.newLineNumber === targetLine.newLineNumber &&
                line.type === targetLine.type &&
                line.content === targetLine.content
              const oldNumber = (line.oldLineNumber?.toString() ?? '-').padStart(2)
              const newNumber = (line.newLineNumber?.toString() ?? '-').padStart(2)
              return `${marked ? '> ' : '  '}${oldNumber} ${newNumber} ${reviewLineMarkers[line.type]}${line.content}`
            }),
          ],
        ),
      ].join('\n'),
    )
    .with({ type: 'uploaded_file' }, ({ fileName, path, mimeType, size }) =>
      [`Uploaded file: ${fileName}`, `Path: ${path}`, `MIME: ${mimeType}`, `Size: ${size} bytes`].join('\n'),
    )
    .exhaustive()
}

const reviewLineMarkers = { add: '+', remove: '-', context: ' ' } as const
