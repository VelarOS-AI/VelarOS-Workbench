// 用途：为独立 Node 复制代码工具依赖，并核验发行资源及按需导入时的实际执行。
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { NodeDefaultPackages } from '@velaros-ai/velaros/script'

import WorkbenchNodePackages from '../../src/main/conversation/workbenchNodePackages.json' with {
  type: 'json',
}

import {
  prepareNodeRuntimePackages as prepare,
  assertNodeRuntimePackageFiles as verify,
} from '@velaros-ai/host-build/nodeRuntime'
export function prepareNodeRuntimePackages(repository, destination) {
  return prepare(repository, destination, {
    defaults: NodeDefaultPackages,
    extra: WorkbenchNodePackages,
  })
}
export function assertNodeRuntimePackageFiles(directory) {
  return verify(directory, [...NodeDefaultPackages, ...WorkbenchNodePackages])
}
/** 由发行 Node 执行基础工具、重构、格式化、结构搜索与网页测试的原包 API。 */
export async function assertNodeRuntimePackages(directory, executable) {
  const manifest = await assertNodeRuntimePackageFiles(directory)
  const { stdout } = await promisify(execFile)(
    executable,
    [
      '--input-type=module',
      '-e',
      `
    import assert from 'node:assert/strict';
    import {execa} from 'execa';import {rgPath} from '@vscode/ripgrep';
    import {globby} from 'globby';import {diffLines} from 'diff';
    assert((await globby('package.json')).includes('package.json'));
    await assert.rejects(globby('{'.repeat(4000)+'a,b'+'}'.repeat(4000)),/maximum depth/);
    assert(diffLines('a','b').some(part=>part.added));
    assert.match((await execa(rgPath,['--version'])).stdout,/ripgrep/);
    console.log('NODE_DEFAULT_PACKAGES_VERIFIED');
  `,
    ],
    {
      cwd: directory,
      env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '', PATH: '' },
      timeout: 10_000,
      maxBuffer: 64_000,
    }
  )
  assert.match(stdout, /NODE_DEFAULT_PACKAGES_VERIFIED/u)
  const codeTools = await promisify(execFile)(
    executable,
    [
      '--input-type=module',
      '-e',
      `
      import assert from 'node:assert/strict';
      import {Project} from 'ts-morph';import ts from 'typescript';import {format} from 'prettier';
      import * as typescript from 'prettier/plugins/typescript';
      import * as estree from 'prettier/plugins/estree';
      const project=new Project({useInMemoryFileSystem:true});
      const source=project.createSourceFile('/math.ts','export function double(value:number){return value*2}');
      const consumer=project.createSourceFile('/use.ts',"import {double} from './math';export const answer=double(21);");
      source.getFunctionOrThrow('double').rename('twice');
      assert.match(consumer.getFullText(),/answer=twice\\(21\\)/);
      assert.equal(project.getPreEmitDiagnostics().length,0);
      assert.match(ts.transpileModule('const answer:number=42;',{}).outputText,/42/);
      assert.equal(await format('const total:number=42;', {parser:'typescript',plugins:[typescript,estree],semi:false}),'const total: number = 42\\n');
      assert.match(await format('export const View=()=> <p>hello</p>',{filepath:'View.tsx'}),/<p>hello<\\/p>/);
      import {modify,applyEdits} from 'jsonc-parser';
      import {parse as parseCode,Lang} from '@ast-grep/napi';
      import {test} from '@playwright/test';
      const config='{// keep\\n"value":1}';
      assert.match(applyEdits(config,modify(config,['value'],2,{})),/keep/);
      assert.equal(parseCode(Lang.TypeScript,'call(42)').root().findAll('call($A)').length,1);
      assert.equal(typeof test,'function');
      console.log('CODE_TOOLS_VERIFIED');
    `,
    ],
    {
      cwd: directory,
      env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '', PATH: '' },
      timeout: 15_000,
      maxBuffer: 64_000,
    }
  )
  assert.match(codeTools.stdout, /CODE_TOOLS_VERIFIED/u)
  const npm = await promisify(execFile)(
    executable,
    [join(directory, 'node_modules/npm/bin/npm-cli.js'), '--version'],
    {
      cwd: directory,
      env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '', PATH: '' },
      timeout: 10_000,
      maxBuffer: 64_000,
    }
  )
  assert.equal(npm.stdout.trim(), manifest.installers.npm)
  return Object.keys(manifest.files).length
}
