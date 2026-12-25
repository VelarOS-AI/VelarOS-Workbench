import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, test } from 'bun:test'

import { workbenchMainText } from '../src/main/i18n/workbenchMainMessages'
import { WorkbenchGitService } from '../src/main/workspace/git/WorkbenchGitService'
import { resolveWorkbenchGitSelectedRootPath } from '../src/renderer/src/models/git/workbenchGitRoots'
import { parseWorkbenchGitCommitDiff } from '../src/renderer/src/models/git/changesPanel.model'
import { parseWorkbenchGitFilePatches } from '../src/shared/workbenchGitPatch'

import {
  commitAll,
  createGitService as createService,
  entryCodes,
  filesInCommit,
  git,
  initRepository,
  isAppError,
  porcelain,
  withRepository,
  withTempDirectory,
} from './helpers/gitRepository'

void describe('Workbench Git service', () => {
  void test('a container with one repository routes staging, commit and checkout to that repository', async () => {
    await withTempDirectory(async (container) => {
      const child = join(container, 'child')
      await mkdir(child)
      await initRepository(child)
      await writeFile(join(child, 'sample.txt'), 'base\n')
      await commitAll(child, 'base')
      const service = createService()
      const snapshot = await service.getSummary(container)
      const root = snapshot.roots![0]!
      const target = resolveWorkbenchGitSelectedRootPath(snapshot, root.id, container)
      assert.equal(target, child)
      await writeFile(join(child, 'sample.txt'), 'staged\n')
      await service.performFileAction(target, ['sample.txt'], 'stage')
      await writeFile(join(child, 'sample.txt'), 'working\n')
      await service.commitStaged(target, 'en-US', 'staged only')
      assert.equal(await git(child, ['show', 'HEAD:sample.txt']), 'staged\n')
      await service.switchBranch(target, 'feature', { create: true })
      assert.equal((await git(child, ['branch', '--show-current'])).trim(), 'feature')
      assert.equal(await readFile(join(child, 'sample.txt'), 'utf8'), 'working\n')
    })
  })

  void test('missing Git is reported consistently in changes and history', async () => {
    await withRepository(async (root) => {
      const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
      const service = createService({ [pathKey]: root })
      const requests = [
        service.getSummary(root),
        service.getLineStats(root),
        service.getLog(root),
        service.getLog(root, { path: 'file.txt' }),
        service.getFileAtCommit(root, 'HEAD', 'file.txt'),
      ]
      const expected = { code: 'NOT_FOUND', message: workbenchMainText('git.executableMissing') }
      await Promise.all(requests.map((request) => assert.rejects(request, expected)))
    })
  })

  void test('a project nested in a repository only sees, rolls back and commits its own files', async () => {
    await withRepository(async (repository) => {
      const project = join(repository, 'packages', 'app')
      await mkdir(join(project, 'src'), { recursive: true })
      await mkdir(join(repository, 'other'))
      await writeFile(join(project, 'src', 'a.ts'), 'a\n')
      await writeFile(join(project, 'src', 'b.ts'), 'b\n')
      await writeFile(join(repository, 'other', 'o.ts'), 'o\n')
      await writeFile(join(repository, 'root.ts'), 'root\n')
      await commitAll(repository, 'base')

      await writeFile(join(project, 'src', 'a.ts'), 'a\nchanged\n')
      await writeFile(join(project, 'src', 'b.ts'), 'b\nchanged\n')
      await writeFile(join(project, 'new.ts'), 'new\n')
      await writeFile(join(repository, 'other', 'o.ts'), 'o\nchanged\n')
      // 项目外面已经暂存的改动：「提交全部」也不能把它带走。
      await writeFile(join(repository, 'root.ts'), 'root\nstaged\n')
      await git(repository, ['add', 'root.ts'])

      const service = createService()
      const summary = await service.getSummary(project)
      assert.deepEqual(entryCodes(summary), [' M src/a.ts', ' M src/b.ts', '?? new.ts'])
      assert.equal(summary.lineStats.changedFiles, 3)
      assert.equal(summary.lineStats.additions, 3)

      const diff = await service.getDiff(project, { path: 'src/a.ts' })
      assert.match(diff.diff, /^\+\+\+ b\/src\/a\.ts$/m)
      assert.match(diff.diff, /^\+changed$/m)

      await service.performFileAction(project, ['src/b.ts'], 'discard')
      assert.equal(await readFile(join(project, 'src', 'b.ts'), 'utf8'), 'b\n')

      const committed = await service.commit(project, 'en-US', 'project only')
      assert.equal(committed.commit.changedFiles, 2)
      assert.deepEqual(await filesInCommit(repository, 'HEAD'), [
        'packages/app/new.ts',
        'packages/app/src/a.ts',
      ])
      assert.deepEqual(await porcelain(repository), [' M other/o.ts', 'M  root.ts'])
      assert.equal(committed.summary.status?.isClean, true)
    })
  })

  void test('commits exactly the chosen files as they are in the working tree', async () => {
    await withRepository(async (root) => {
      await mkdir(join(root, 'app'))
      await writeFile(join(root, 'app', '[id].tsx'), 'one\n')
      await writeFile(join(root, 'app', 'i.tsx'), 'one\n')
      await writeFile(join(root, 'partly.ts'), 'head\n')
      await writeFile(join(root, 'other.ts'), 'head\n')
      await writeFile(join(root, 'gone.ts'), 'gone\n')
      await writeFile(join(root, 'removed.ts'), 'removed\n')
      await commitAll(root, 'base')

      await writeFile(join(root, 'app', '[id].tsx'), 'two\n')
      // `[id]` 当通配符时会匹配上 i.tsx：没选它，不能被顺带提交。
      await writeFile(join(root, 'app', 'i.tsx'), 'two\n')
      await writeFile(join(root, 'partly.ts'), 'staged\n')
      await git(root, ['add', 'partly.ts'])
      await writeFile(join(root, 'partly.ts'), 'working\n')
      await writeFile(join(root, 'other.ts'), 'staged\n')
      await git(root, ['add', 'other.ts'])
      // 已暂存的删除，和只在工作区里删掉、没暂存的删除。
      await git(root, ['rm', '-q', 'gone.ts'])
      await rm(join(root, 'removed.ts'))
      await writeFile(join(root, 'added.ts'), 'added\n')

      const service = createService()
      const committed = await service.commit(root, 'en-US', 'chosen', [
        'app/[id].tsx',
        'partly.ts',
        'gone.ts',
        'removed.ts',
        'added.ts',
      ])
      assert.equal(committed.commit.changedFiles, 5)
      assert.deepEqual(await filesInCommit(root, 'HEAD'), [
        'added.ts',
        'app/[id].tsx',
        'gone.ts',
        'partly.ts',
        'removed.ts',
      ])
      assert.equal(await git(root, ['show', 'HEAD:partly.ts']), 'working\n')
      // 没选的：暂存的仍是暂存，没暂存的仍没暂存。
      assert.deepEqual(await porcelain(root), [' M app/i.tsx', 'M  other.ts'])
    })
  })

  void test('rolls back only the file it names, even when the name looks like a wildcard', async () => {
    await withRepository(async (root) => {
      await writeFile(join(root, 'base.txt'), 'base\n')
      await commitAll(root, 'base')
      await writeFile(join(root, '[id].ts'), 'new\n')
      await writeFile(join(root, 'i.ts'), 'keep me\n')

      await createService().performFileAction(root, ['[id].ts'], 'discard')
      assert.equal(existsSync(join(root, '[id].ts')), false)
      assert.equal(await readFile(join(root, 'i.ts'), 'utf8'), 'keep me\n')
    })
  })

  void test('the diff of a partly staged file is what the commit will contain', async () => {
    await withRepository(async (root) => {
      await writeFile(join(root, 'a.txt'), 'head\n')
      await commitAll(root, 'base')
      await writeFile(join(root, 'a.txt'), 'staged\n')
      await git(root, ['add', 'a.txt'])
      await writeFile(join(root, 'a.txt'), 'working\n')

      const diff = await createService().getDiff(root, { path: 'a.txt' })
      assert.equal(diff.scope, 'working')
      assert.match(diff.diff, /^-head$/m)
      assert.match(diff.diff, /^\+working$/m)
      assert.doesNotMatch(diff.diff, /staged/)
    })
  })

  void test('before the first commit the diff and line counts start from an empty tree', async () => {
    await withRepository(async (root) => {
      await writeFile(join(root, 'a.txt'), 'one\n')
      await git(root, ['add', 'a.txt'])
      await writeFile(join(root, 'a.txt'), 'one\ntwo\n')

      const service = createService()
      const diff = await service.getDiff(root, { path: 'a.txt' })
      assert.match(diff.diff, /^new file mode/m)
      assert.match(diff.diff, /^\+one$/m)
      assert.match(diff.diff, /^\+two$/m)
      assert.equal((await service.getLineStats(root)).lineStats.additions, 2)
    })
  })

  void test('merge conflicts block the commit until each file is resolved, then the merge completes', async () => {
    await withRepository(async (root) => {
      await writeFile(join(root, 'both.txt'), 'base\n')
      await writeFile(join(root, 'clean.txt'), 'base\n')
      await commitAll(root, 'base')
      await git(root, ['switch', '-q', '-c', 'feature'])
      await writeFile(join(root, 'both.txt'), 'feature\n')
      await commitAll(root, 'feature')
      await git(root, ['switch', '-q', 'main'])
      await writeFile(join(root, 'both.txt'), 'main\n')
      await commitAll(root, 'main')
      await assert.rejects(git(root, ['merge', 'feature']))

      const service = createService()
      const summary = await service.getSummary(root)
      assert.deepEqual(entryCodes(summary), ['UU both.txt'])
      assert.equal(summary.status?.conflictedFiles, 1)
      assert.equal(summary.status?.stagedFiles, 0)
      // 冲突文件的差异：HEAD 那一版对照工作区里带冲突标记的那一版。
      const conflictDiff = await service.getDiff(root, { path: 'both.txt' })
      assert.match(conflictDiff.diff, /^\+<<<<<<< HEAD$/m)
      assert.match(conflictDiff.diff, /^\+feature$/m)

      await assert.rejects(
        service.commit(root, 'en-US', 'merge'),
        isAppError('VALIDATION', /“both\.txt”还有未解决的合并冲突/)
      )
      await assert.rejects(
        service.performFileAction(root, ['both.txt'], 'discard'),
        isAppError('VALIDATION', /合并冲突，不能回滚/)
      )
      await assert.rejects(
        service.performFileAction(root, ['both.txt'], 'resolve'),
        isAppError('VALIDATION', /还有冲突标记/)
      )
      await assert.rejects(
        service.performFileAction(root, ['clean.txt'], 'resolve'),
        isAppError('VALIDATION', /没有待解决的合并冲突/)
      )

      await writeFile(join(root, 'both.txt'), 'resolved\n')
      const resolved = await service.performFileAction(root, ['both.txt'], 'resolve')
      assert.equal(resolved.fileAction.status.conflictedFiles, 0)
      assert.deepEqual(entryCodes(resolved.summary), ['M  both.txt'])

      // 合并提交要收下全部改动：只提交一部分文件时拒绝，而不是让 git 报「不能部分提交」。
      await writeFile(join(root, 'clean.txt'), 'edited while merging\n')
      await assert.rejects(
        service.commit(root, 'en-US', undefined, ['clean.txt']),
        isAppError('VALIDATION', /正在合并/)
      )
      const merged = await service.commit(root, 'en-US')
      assert.equal(merged.commit.message, "Merge branch 'feature'")
      assert.equal(
        (await git(root, ['rev-list', '--parents', '-n', '1', 'HEAD'])).trim().split(' ').length,
        3
      )
      assert.equal(await git(root, ['show', 'HEAD:clean.txt']), 'edited while merging\n')
      assert.equal(merged.summary.status?.isClean, true)
    })
  })

  void test('git and its hooks run in the injected login-shell environment', async () => {
    await withRepository(async (root) => {
      const output = join(root, '.git', 'hook-environment.txt')
      const hook = join(root, '.git', 'hooks', 'pre-commit')
      await writeFile(
        hook,
        '#!/bin/sh\nprintf "%s|%s" "$WORKBENCH_LOGIN_MARKER" "$GIT_TERMINAL_PROMPT" > "$WORKBENCH_HOOK_OUTPUT"\n'
      )
      await chmod(hook, 0o755)
      await writeFile(join(root, 'a.txt'), 'a\n')

      const service = createService({
        WORKBENCH_LOGIN_MARKER: 'login-shell',
        WORKBENCH_HOOK_OUTPUT: output,
      })
      await service.commit(root, 'en-US', 'with hook')
      assert.equal(await readFile(output, 'utf8'), 'login-shell|0')

      // 登录环境读不出来（应用正在退出）时退回应用自己的环境，照样能用。
      const fallback = new WorkbenchGitService({
        environment: () => Promise.reject(new Error('shell environment disposed')),
      })
      assert.equal((await fallback.getSummary(root)).repository, true)
    })
  })

  void test('user git config cannot change the output the service parses', async () => {
    await withRepository(async (root) => {
      await mkdir(join(root, 'docs'))
      await writeFile(join(root, 'docs', '说明.md'), '旧\n')
      await commitAll(root, 'base')
      for (const [key, value] of [
        ['diff.noprefix', 'true'],
        ['diff.mnemonicPrefix', 'true'],
        ['diff.relative', 'true'],
        ['diff.external', 'false'],
        ['color.ui', 'always'],
        ['core.quotePath', 'true'],
      ])
        await git(root, ['config', key, value])
      await writeFile(join(root, 'docs', '说明.md'), '新\n')

      const service = createService()
      const project = join(root, 'docs')
      assert.deepEqual(entryCodes(await service.getSummary(project)), [' M 说明.md'])
      const working = await service.getDiff(project, { path: '说明.md' })
      assert.match(working.diff, /^diff --git a\/说明\.md b\/说明\.md$/m)
      assert.equal(working.diff.includes('\u001b['), false, 'diff 里不能夹着颜色控制符')

      const committed = await service.commit(project, 'en-US', 'edit')
      const shown = await service.getDiff(project, { commitSha: committed.commit.commitSha })
      assert.match(shown.diff, /^\+\+\+ b\/docs\/说明\.md$/m)
      assert.deepEqual(
        parseWorkbenchGitCommitDiff(shown.diff).map((file) => file.path),
        ['docs/说明.md']
      )
      assert.equal((await service.getLog(project)).commits[0]?.subject, 'edit')
    })
  })

  void test('history pagination preserves literal file names and leaves the index unchanged', async () => {
    await withRepository(async (root) => {
      await writeFile(join(root, '[id].ts'), 'one')
      await commitAll(root, 'first')
      await writeFile(join(root, 'i.ts'), 'other')
      await commitAll(root, 'other')
      await writeFile(join(root, '[id].ts'), 'two')
      await commitAll(root, 'second')
      await writeFile(join(root, 'i.ts'), 'staged')
      await git(root, ['add', 'i.ts'])
      const service = createService()
      const first = await service.getLog(root, { path: '[id].ts', limit: 1 })
      const second = await service.getLog(root, { path: '[id].ts', limit: 1, skip: 1 })
      assert.equal(first.hasMore, true)
      assert.equal(second.hasMore, false)
      assert.deepEqual([first.commits[0]?.subject, second.commits[0]?.subject], ['second', 'first'])
      assert.equal(await git(root, ['show', ':i.ts']), 'staged')
    })
  })

  void test('file history reads each commit at the path the file had then', async () => {
    await withRepository(async (root) => {
      await writeFile(join(root, 'old.ts'), 'v1\n')
      await commitAll(root, 'create')
      await writeFile(join(root, 'old.ts'), 'v2\n')
      await commitAll(root, 'edit')
      await git(root, ['mv', 'old.ts', 'new.ts'])
      await commitAll(root, 'rename')
      await writeFile(join(root, 'new.ts'), 'v3\n')
      await commitAll(root, 'edit again')

      const service = createService()
      const log = await service.getLog(root, { path: 'new.ts' })
      assert.deepEqual(
        log.commits.map((commit) => [commit.subject, commit.path]),
        [
          ['edit again', 'new.ts'],
          ['rename', 'new.ts'],
          ['edit', 'old.ts'],
          ['create', 'old.ts'],
        ]
      )
      const contents = await Promise.all(
        log.commits.map((commit) => service.getFileAtCommit(root, commit.sha, commit.path ?? ''))
      )
      assert.deepEqual(
        contents.map((result) => result.content),
        ['v3\n', 'v2\n', 'v2\n', 'v1\n']
      )
    })
  })

  void test('file history of a nested project stops where the file moved in from outside', async () => {
    await withRepository(async (root) => {
      await mkdir(join(root, 'shared'))
      await mkdir(join(root, 'app'))
      await writeFile(join(root, 'shared', 'util.ts'), 'v1\n')
      await commitAll(root, 'create outside')
      await git(root, ['mv', 'shared/util.ts', 'app/util.ts'])
      await commitAll(root, 'move in')
      await writeFile(join(root, 'app', 'util.ts'), 'v2\n')
      await commitAll(root, 'edit inside')

      const log = await createService().getLog(join(root, 'app'), { path: 'util.ts' })
      assert.deepEqual(
        log.commits.map((commit) => [commit.subject, commit.path]),
        [
          ['edit inside', 'util.ts'],
          ['move in', 'util.ts'],
        ]
      )
    })
  })

  void test('switching branches lets git decide instead of refusing any dirty tree', async () => {
    await withRepository(async (root) => {
      await writeFile(join(root, 'shared.txt'), 'base\n')
      await commitAll(root, 'base')
      await git(root, ['switch', '-q', '-c', 'feature'])
      await writeFile(join(root, 'shared.txt'), 'feature\n')
      await commitAll(root, 'feature')
      await git(root, ['switch', '-q', 'main'])

      const service = createService()
      // 未跟踪文件不挡路：git 能带过去就带过去。
      await writeFile(join(root, 'scratch.txt'), 'untracked\n')
      assert.equal((await service.switchBranch(root, 'feature')).branch, 'feature')
      assert.equal(await readFile(join(root, 'scratch.txt'), 'utf8'), 'untracked\n')
      await service.switchBranch(root, 'main')

      // 会被覆盖的本地改动：git 拒绝，把它说的哪个文件原样转告。
      await writeFile(join(root, 'shared.txt'), 'local edit\n')
      await assert.rejects(
        service.switchBranch(root, 'feature'),
        isAppError('VALIDATION', /Git 拒绝切换分支[\s\S]*shared\.txt/)
      )
      assert.equal((await git(root, ['branch', '--show-current'])).trim(), 'main')
      assert.equal(await readFile(join(root, 'shared.txt'), 'utf8'), 'local edit\n')
    })
  })

  for (const scenario of [
    {
      name: 'the only remote even when it is not origin',
      remotes: ['upstream'],
      branch: 'main',
      config: [],
      expectedRemote: 'upstream',
    },
    {
      name: 'no implicit remote when more than one is available',
      remotes: ['origin', 'upstream'],
      branch: 'topic',
      config: [],
      expectedRemote: null,
    },
    {
      name: 'the default remote for the selected branch',
      remotes: ['origin', 'upstream'],
      branch: 'topic',
      config: [['remote.pushDefault', 'origin']],
      expectedRemote: 'origin',
    },
    {
      name: 'the branch remote ahead of the default remote',
      remotes: ['origin', 'upstream'],
      branch: 'topic2',
      config: [
        ['remote.pushDefault', 'origin'],
        ['branch.topic2.pushRemote', 'upstream'],
      ],
      expectedRemote: 'upstream',
    },
  ] as const) {
    void test(`the first push uses ${scenario.name}`, async () => {
      await withTempDirectory(async (base) => {
        const root = join(base, 'work')
        await mkdir(root)
        await initRepository(root)
        await writeFile(join(root, 'a.txt'), 'a\n')
        await commitAll(root, 'base')
        for (const remote of scenario.remotes) {
          const directory = join(base, `${remote}.git`)
          await git(base, ['init', '-q', '--bare', directory])
          await git(root, ['remote', 'add', remote, directory])
        }
        if (scenario.branch !== 'main') await git(root, ['branch', scenario.branch])
        for (const [key, value] of scenario.config) await git(root, ['config', key, value])
        const service = createService()
        const request = scenario.branch === 'main' ? undefined : { branch: scenario.branch }
        if (!scenario.expectedRemote) {
          await assert.rejects(
            service.performRemoteAction(root, 'upload', request),
            isAppError('VALIDATION', /2 个远端（origin、upstream）/)
          )
          return
        }
        const pushed = await service.performRemoteAction(root, 'upload', request)
        assert.equal(pushed.action.branch, scenario.branch)
        assert.equal(pushed.action.upstream, `${scenario.expectedRemote}/${scenario.branch}`)
        const destination = join(base, `${scenario.expectedRemote}.git`)
        assert.equal(
          (await git(destination, ['rev-parse', `refs/heads/${scenario.branch}`])).trim(),
          (await git(root, ['rev-parse', 'HEAD'])).trim()
        )
        // 菜单选中的分支独立推送，不能顺带推送当前 main 分支。
        if (scenario.branch !== 'main')
          await assert.rejects(git(destination, ['rev-parse', '--verify', 'refs/heads/main']))
      })
    })
  }

  void test('an un-ignored dependency directory is listed as one entry instead of breaking the status', async () => {
    await withRepository(async (root) => {
      await writeFile(join(root, 'a.txt'), 'a\n')
      await commitAll(root, 'base')
      const packageDirectory = join(root, 'node_modules', 'pkg')
      await mkdir(packageDirectory, { recursive: true })
      await Promise.all(
        Array.from({ length: 5_001 }, (_, index) =>
          writeFile(join(packageDirectory, `file-${index}.js`), 'x\n')
        )
      )
      await writeFile(join(root, 'a.txt'), 'a\nb\n')

      const service = createService()
      const summary = await service.getSummary(root)
      assert.deepEqual(entryCodes(summary), [' M a.txt', '?? node_modules/'])
      assert.equal(summary.lineStats.changedFiles, 2)

      await service.performFileAction(root, ['node_modules/'], 'discard')
      assert.equal(existsSync(join(root, 'node_modules')), false)
    })
  }, 30_000)

  void test('each repository under a container root is its own VCS root with its own branch', async () => {
    await withTempDirectory(async (container) => {
      for (const [name, branch] of [
        ['alpha', 'main'],
        ['beta', 'feature'],
      ] as const) {
        const directory = join(container, name)
        await mkdir(directory, { recursive: true })
        await git(directory, ['init', '-q', '-b', branch])
        await git(directory, ['config', 'user.name', 't'])
        await git(directory, ['config', 'user.email', 't@t'])
        await writeFile(join(directory, 'a.txt'), `${name} base\n`)
        await commitAll(directory, 'base')
        await writeFile(join(directory, 'a.txt'), `${name} changed\n`)
      }

      const service = createService()
      const summary = await service.getSummary(container)
      assert.equal(summary.repository, true)
      assert.equal(summary.roots.length, 2)

      // 每个根有自己稳定的标识、自己的目录前缀、自己的分支。
      const [alpha, beta] = summary.roots
      assert.deepEqual(
        summary.roots.map((root) => root.scope),
        ['alpha/', 'beta/']
      )
      assert.equal(alpha?.branches[0]?.name, 'main')
      assert.equal(beta?.branches[0]?.name, 'feature')
      assert.ok(alpha?.id && beta?.id && alpha.id !== beta.id)

      // 根自己那份 status 的路径已经折回项目根。
      assert.deepEqual(
        alpha?.status.entries.map((entry) => entry.path),
        ['alpha/a.txt']
      )
      assert.deepEqual(
        beta?.status.entries.map((entry) => entry.path),
        ['beta/a.txt']
      )

      // 多个根时总览不冒充某一个根的分支。
      assert.deepEqual(summary.branches, [])
      assert.equal(summary.status?.branch, null)
      assert.equal(summary.lineStats.changedFiles, 2)

      // 从总览打开同名文件时，各自读取所属仓库里的补丁与 HEAD。
      const path = 'beta/a.txt'
      const working = await service.getDiff(container, { side: 'unstaged', path })
      assert.match(working.diff, /-beta base\n\+beta changed/u)
      assert.equal((await service.getFileAtCommit(container, 'HEAD', path)).content, 'beta base\n')
      const history = await service.getLog(container, { path })
      assert.deepEqual(
        history.commits.map((commit) => commit.path),
        [path]
      )
      const blame = await service.getBlame(container, { path, commitSha: 'HEAD' })
      assert.deepEqual(blame.lines, [0])
      assert.equal(blame.origins?.[0]?.path, path)
      const [hunk] = parseWorkbenchGitFilePatches(working.diff)[0]?.hunks ?? []
      assert.ok(hunk)
      const staged = await service.applyHunks(container, { action: 'stage', path, hunks: [hunk] })
      assert.deepEqual(entryCodes(staged.summary), [' M alpha/a.txt', 'M  beta/a.txt'])
      assert.match(
        (await service.getDiff(container, { side: 'staged', path })).diff,
        /-beta base\n\+beta changed/u
      )

      const betaPath = join(container, 'beta')
      const image = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      )
      await writeFile(join(betaPath, 'image.png'), image)
      await git(betaPath, ['add', 'image.png'])
      const preview = await service.getImage({
        workspaceRoot: container,
        path: 'beta/image.png',
        source: 'index',
      })
      assert.deepEqual(Buffer.from(preview.data), image)
    })
  }, 30_000)

  void test('a single repository project is exactly one VCS root covering the whole root', async () => {
    await withRepository(async (root) => {
      await writeFile(join(root, 'a.txt'), 'a\n')
      await commitAll(root, 'base')
      await writeFile(join(root, 'a.txt'), 'a\nchanged\n')

      const summary = await createService().getSummary(root)
      assert.equal(summary.roots.length, 1)
      assert.equal(summary.roots[0]?.scope, '')
      // 单个根时总览就直接沿用它的分支，顶栏照旧能显示。
      assert.equal(summary.branches[0]?.name, 'main')
      assert.equal(summary.status?.branch, 'main')
      assert.deepEqual(
        summary.roots[0]?.status.entries.map((entry) => entry.path),
        ['a.txt']
      )
    })
  }, 30_000)

  void test('a folder holding several repositories reports each of them', async () => {
    // 一个文件夹下面并排放好几个仓库（VelarOS 就是这种布局）：项目根自己不是仓库，
    // 但每个子仓库的改动都要折回项目根显示出来。
    await withTempDirectory(async (container) => {
      for (const name of ['alpha', 'beta']) {
        const directory = join(container, name)
        await mkdir(directory, { recursive: true })
        await initRepository(directory)
        await writeFile(join(directory, 'a.txt'), 'a\n')
      }
      await mkdir(join(container, 'notes'))
      await writeFile(join(container, 'notes', 'readme.md'), 'policy\n')

      const service = createService()
      const summary = await service.getSummary(container)
      assert.equal(summary.repository, true)
      assert.deepEqual(entryCodes(summary).sort(), ['?? alpha/a.txt', '?? beta/a.txt'])
      // 容器目录自己不在任何分支上，不给假的分支名。
      assert.equal(summary.status?.branch, null)
      assert.deepEqual(summary.branches, [])

      const lineStats = await service.getLineStats(container)
      assert.equal(lineStats.repository, true)
      assert.equal(lineStats.branch, null)
    })
  }, 30_000)

  void test('finds repositories after ordinary directories without a repository count cap', async () => {
    await withTempDirectory(async (container) => {
      await Promise.all(
        Array.from({ length: 65 }, (_, i) => mkdir(join(container, `archive-${i}`)))
      )
      const names = Array.from({ length: 13 }, (_, i) => `repo-${String(i).padStart(2, '0')}`)
      for (const name of names) {
        const repository = join(container, name)
        await mkdir(repository)
        await initRepository(repository)
      }
      await writeFile(join(container, names[12], 'last.txt'), 'last\n')

      const service = createService()
      const summary = await service.getSummary(container)
      assert.deepEqual(
        summary.roots.map((root) => root.scope),
        names.map((name) => `${name}/`)
      )
      assert.deepEqual(entryCodes(summary), ['?? repo-12/last.txt'])
      assert.equal((await service.getLineStats(container)).lineStats.changedFiles, 1)
    })
  }, 30_000)
})
