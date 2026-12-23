import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FileCodeIcon } from '@phosphor-icons/react'
import { describe, test } from 'bun:test'

import { WorkbenchFileTypeIcon } from '../src/renderer/src/components/files/WorkbenchFileTypeIcon'
import {
  getWorkbenchFilePresentationVariant,
  registerWorkbenchFileIconContribution,
  resolveWorkbenchFilePresentation,
} from '../src/renderer/src/models/files/workbenchFilePresentation'

void describe('Workbench file icon surface', () => {
  void test('uses product icons for current languages and common project files', () => {
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: '.gitignore' }), 'gitignore')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: '.npmrc' }), 'config')
    // JSON 写的配置用 JSON 图标，不显示成 INI。
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'tsconfig.json' }), 'json')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: '.eslintrc.json' }), 'json')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'pom.xml' }), 'build')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'bun.lock' }), 'lock')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'package.json' }), 'json')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'change.patch' }), 'patch')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'styles/app.css' }), 'css')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'styles/APP.CSS' }), 'css')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'styles/app.module.css' }), 'css')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'styles/app.less' }), 'less')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'styles/app.sass' }), 'sass')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'styles/app.scss' }), 'scss')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'main.js' }), 'javascript')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'view.jsx' }), 'jsx')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'main.ts' }), 'typescript')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'view.tsx' }), 'tsx')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'main.vel' }), 'velarscript')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'catalog.yml' }), 'yaml')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'schema.yaml' }), 'yaml')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'electron-builder.yml' }), 'yaml')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'settings.ini' }), 'config')
  })

  void test('gives projects, solutions and build files distinct shared icons', () => {
    for (const [fileName, variant] of [
      ['Game/Engine.CSPROJ', 'project'],
      ['Library.fsproj', 'project'],
      ['Native.vcxproj', 'project'],
      ['Game.sln', 'solution'],
      ['Game.slnx', 'solution'],
      ['Native.slnf', 'solution'],
      ['Directory.Build.props', 'build'],
      ['Directory.Build.targets', 'build'],
      ['CMakeLists.txt', 'build'],
      ['Makefile', 'build'],
      ['build.gradle.kts', 'build'],
      ['Cargo.lock', 'lock'],
      ['uv.lock', 'lock'],
    ] as const) {
      const markup = renderToStaticMarkup(createElement(WorkbenchFileTypeIcon, { fileName }))
      assert.ok(markup.includes('data-file-icon-kind="' + variant + '"'), fileName)
    }
  })

  void test('renders stylesheet files with the shared CSS file icon', () => {
    for (const [fileName, variant] of [
      ['styles/app.css', 'css'],
      ['styles/app.less', 'less'],
      ['styles/app.sass', 'sass'],
      ['styles/app.scss', 'scss'],
    ] as const) {
      const markup = renderToStaticMarkup(
        createElement(WorkbenchFileTypeIcon, {
          fileName,
          size: 16,
        })
      )

      assert.match(markup, new RegExp(`data-file-icon-kind="${variant}"`, 'u'))
      assert.match(markup, /<img\b[^>]*data-tree-icon="file-css"/u)
    }
  })

  void test('paints both React marks using their own file type color', () => {
    for (const extension of ['jsx', 'tsx']) {
      const markup = renderToStaticMarkup(
        createElement(WorkbenchFileTypeIcon, { fileName: `View.${extension}` })
      )
      assert.match(markup, /data-monochrome="true"/u)
      assert.ok(markup.includes(`var(--workbench-file-${extension})`))
    }
  })

  void test('routes every file-bearing Workbench surface through the shared icon resolver', () => {
    for (const relativePath of [
      'src/renderer/src/components/files/FileSearchResults.tsx',
      'src/renderer/src/components/files/WorkbenchTreeEntryIcon.tsx',
      'src/renderer/src/components/QuickOpen.tsx',
      'src/renderer/src/components/editor/EditorTabBar.tsx',
      'src/renderer/src/components/editor/EditorBreadcrumbBar.tsx',
      'src/renderer/src/components/chrome/StatusBar.tsx',
      'src/renderer/src/components/git/GitDiffEditorPanel.tsx',
    ]) {
      const source = readFileSync(path.resolve(process.cwd(), relativePath), 'utf8')
      assert.match(source, /<WorkbenchFileTypeIcon\b/u, relativePath)
    }
    for (const relativePath of [
      'src/renderer/src/components/files/FileTreeRow.tsx',
      'src/renderer/src/components/git/WorkbenchCommitPanel.tsx',
      'src/renderer/src/components/git/WorkbenchGitDetailsPane.tsx',
    ]) {
      const source = readFileSync(path.resolve(process.cwd(), relativePath), 'utf8')
      assert.match(source, /<WorkbenchTreeEntryIcon\b/u, relativePath)
    }
  })

  void test('lets registered contributions override the built-in language icons', () => {
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'App.vue' }), 'vue')
    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'main.py' }), 'python')

    const contribution = {
      id: 'fixture-framework-icons',
      resolve: ({ fileName }: { fileName?: string | null }) =>
        fileName?.endsWith('.vue')
          ? { variant: 'fixture-vue', icon: FileCodeIcon, color: '#42b883' }
          : null,
    }
    const remove = registerWorkbenchFileIconContribution(contribution)
    try {
      assert.deepEqual(resolveWorkbenchFilePresentation({ fileName: 'App.vue' }), {
        variant: 'fixture-vue',
        icon: FileCodeIcon,
        color: '#42b883',
      })
    } finally {
      remove()
    }

    assert.equal(getWorkbenchFilePresentationVariant({ fileName: 'App.vue' }), 'vue')
  })

  void test('renders distinct colored icons for supported programming languages', () => {
    const paths = [
      'Main.java',
      'main.c',
      'main.cpp',
      'launch.sh',
      'Main.cs',
      'main.go',
      'main.rs',
      'App.vue',
      'main.dart',
      'main.swift',
      'main.kt',
      'module.wat',
      'shader.frag',
      'main.py',
      'index.html',
      'query.sql',
    ]
    const variants = new Set<string>()
    for (const fileName of paths) {
      const presentation = resolveWorkbenchFilePresentation({ fileName })
      variants.add(presentation.variant)
      const markup = renderToStaticMarkup(createElement(WorkbenchFileTypeIcon, { fileName }))
      assert.match(presentation.color ?? '', /^#[\da-f]{6}$/iu)
      assert.match(markup, new RegExp(`data-file-icon-kind="${presentation.variant}"`, 'u'))
      assert.match(markup, /data-tree-icon="file-[^"]+"|var\(--workbench-file-[a-z]+\)/u, fileName)
    }
    assert.equal(variants.size, paths.length)
  })

  void test('uses the same C# asset in the file tree and in the status bar', () => {
    const tree = renderToStaticMarkup(
      createElement(WorkbenchFileTypeIcon, { fileName: 'Block.cs', size: 15 })
    )
    const status = renderToStaticMarkup(
      createElement(WorkbenchFileTypeIcon, { fileName: 'Game/Block.cs', size: 13 })
    )
    assert.match(tree, /data-tree-icon="file-Csharp"/u)
    assert.match(status, /data-tree-icon="file-Csharp"/u)
    const docker = renderToStaticMarkup(
      createElement(WorkbenchFileTypeIcon, { fileName: 'build/Dockerfile' })
    )
    assert.match(docker, /data-tree-icon="file-docker"/u)
  })
})
