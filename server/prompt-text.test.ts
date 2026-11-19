import { describe, expect, test } from 'bun:test'
import { toPromptText } from './prompt-text'

describe('toPromptText', () => {
  test('writes a change request or an issue as header, link, project, branches and body, and leaves out a forge Paseo did not name', () => {
    expect(
      toPromptText({
        type: 'forge_change_request',
        mimeType: 'application/paseo-forge-change-request',
        forge: 'gitlab',
        number: 12,
        title: 'Fix login',
        url: 'https://git.example.com/team/app/-/merge_requests/12',
        body: 'Closes the login bug.',
        projectPath: '/work/app',
        baseRefName: 'main',
        headRefName: 'fix-login',
      }),
    ).toBe(
      [
        'gitlab PR #12: Fix login',
        'https://git.example.com/team/app/-/merge_requests/12',
        'Project: /work/app',
        'Base: main',
        'Head: fix-login',
        '',
        'Closes the login bug.',
      ].join('\n'),
    )
    expect(
      toPromptText({
        type: 'forge_issue',
        mimeType: 'application/paseo-forge-issue',
        number: 7,
        title: 'Crash on start',
        url: 'https://git.example.com/team/app/-/issues/7',
        body: null,
      }),
    ).toBe('Issue #7: Crash on start\nhttps://git.example.com/team/app/-/issues/7')
    expect(
      toPromptText({
        type: 'github_pr',
        mimeType: 'application/github-pr',
        number: 3,
        title: 'Add tests',
        url: 'https://github.com/team/app/pull/3',
        headRefName: 'tests',
      }),
    ).toBe('github PR #3: Add tests\nhttps://github.com/team/app/pull/3\nHead: tests')
  })

  test('writes each review comment with its place, text, hunk header and context lines, marking the line it is on', () => {
    expect(
      toPromptText({
        type: 'review',
        mimeType: 'application/paseo-review',
        cwd: '/work/app',
        mode: 'base',
        baseRef: 'main',
        comments: [
          {
            filePath: 'src/login.ts',
            side: 'new',
            lineNumber: 11,
            body: 'Check for null here.',
            context: {
              hunkHeader: '@@ -9,3 +9,4 @@',
              targetLine: { oldLineNumber: null, newLineNumber: 11, type: 'add', content: 'return user.name' },
              lines: [
                { oldLineNumber: 9, newLineNumber: 9, type: 'context', content: 'const user = find(id)' },
                { oldLineNumber: 10, newLineNumber: null, type: 'remove', content: 'return user' },
                { oldLineNumber: null, newLineNumber: 11, type: 'add', content: 'return user.name' },
              ],
            },
          },
        ],
      }),
    ).toBe(
      [
        'Paseo review attachment (base)',
        'CWD: /work/app',
        'Base: main',
        '',
        'Comment 1: src/login.ts:new:11',
        'Check for null here.',
        '@@ -9,3 +9,4 @@',
        '   9  9  const user = find(id)',
        '  10  - -return user',
        '>  - 11 +return user.name',
      ].join('\n'),
    )
  })
})
