import type {
  WorkbenchDirectoryEntry,
  WorkbenchProjectToolTarget,
} from '@shared/contracts/workbench'
import { isWorkbenchCppFilePath } from '@shared/workbenchLanguageServices'
import { WorkbenchTypeConfigName } from '@shared/workbenchProjectManifests'

import { buildWorkbenchProcessRunCommand } from './workbenchCommandLines'
import type { WorkbenchCommandSuggestion } from './workbenchCommandSuggestions'
import { normalizeWorkbenchRunConfigurationCwd } from './workbenchNamedRunConfigurations'
import type { WorkbenchRunConfiguration } from './workbenchRunConfigurations'
import { workbenchVelarCliArguments } from './workbenchVelarFileCommand'

type ReadManifest = (path: string) => Promise<string | null>
type LabelTask = (kind: NonNullable<WorkbenchCommandSuggestion['kind']>, name: string) => string

const ManifestReadConcurrency = 8
const ProjectFilePattern = /\.(?:cs|fs|vb)proj$/iu
const RuntimeProject = [
  { extension: /\.dart$/iu, manifest: 'pubspec.yaml', programs: ['dart', 'flutter'] },
  { extension: /\.swift$/iu, manifest: 'Package.swift', programs: ['swift'] },
]

export function workbenchProjectTasksForPath(
  configurations: readonly WorkbenchRunConfiguration[],
  path: string,
  isDirectory = false
): WorkbenchRunConfiguration[] {
  const normalizedPath = path.replaceAll('\\', '/')
  const tools = configurations.filter(
    ({ launch, source }) =>
      launch?.process?.kind === 'project-tool' ||
      launch?.process?.kind === 'python-test' ||
      (launch?.process?.kind === 'node-package-bin' && isTypeCheckConfig(source)) ||
      workbenchVelarCliArguments(launch?.process) !== undefined ||
      (!isDirectory && launch?.process?.kind === 'shell-script' && source === normalizedPath)
  )
  const goFile = /\.go$/iu.test(normalizedPath)
  const rustFile = /\.rs$/iu.test(normalizedPath)
  const pythonFile = /\.pyw?$/iu.test(normalizedPath)
  const typeCheckFile = /\.(?:[cm]?[jt]s|[jt]sx|vue)$/iu.test(normalizedPath)
  const velarFile = /\.vel$/iu.test(normalizedPath)
  const cmakeFile = /(?:^|\/)CMake(?:Lists\.txt|(?:User)?Presets\.json)$/u.test(normalizedPath)
  const runtime = RuntimeProject.find(({ extension }) => extension.test(normalizedPath))
  const exact = isDirectory ? [] : tools.filter(({ source }) => source === normalizedPath)
  const cppFile = isWorkbenchCppFilePath(normalizedPath)
  if (exact.length && !goFile && !rustFile && !cmakeFile && !velarFile && !runtime && !cppFile)
    return exact
  const directory = isDirectory
    ? normalizedPath === '.'
      ? ''
      : normalizedPath
    : parentDirectory(normalizedPath)
  const dotnetFile = /\.(?:cs|fs|vb)$/iu.test(normalizedPath)
  const jvmFile = /\.(?:java|kt|kts)$/iu.test(normalizedPath)
  if (
    !isDirectory &&
    !dotnetFile &&
    !jvmFile &&
    !goFile &&
    !rustFile &&
    !pythonFile &&
    !typeCheckFile &&
    !velarFile &&
    !cppFile &&
    !cmakeFile &&
    !runtime
  )
    return []
  const matches = tools.filter(({ source, launch }) => {
    const folder = parentDirectory(source)
    const program = launch?.process?.kind === 'project-tool' ? launch.process.program : null
    if (workbenchVelarCliArguments(launch?.process)) {
      if (source !== 'velar.json' && !source.endsWith('/velar.json')) return false
      return isDirectory ? folder === directory : velarFile && isWithinDirectory(directory, folder)
    }
    if (isDirectory)
      return (
        program !== 'clang-check' &&
        folder === directory &&
        (!RuntimeProject.some(({ programs }) => program && programs.includes(program)) ||
          RuntimeProject.some(
            ({ manifest }) => source === manifest || source.endsWith('/' + manifest)
          ))
      )
    if (velarFile) return false
    if (typeCheckFile) return isTypeCheckConfig(source) && isWithinDirectory(directory, folder)
    if (pythonFile)
      return launch?.process?.kind === 'python-test' && isWithinDirectory(directory, folder)
    if (launch?.process?.kind === 'python-test') return false
    if (dotnetFile && (program !== 'dotnet' || !ProjectFilePattern.test(source))) return false
    if (jvmFile && program !== 'mvn' && program !== 'gradle') return false
    if (goFile && program !== 'go') return false
    if (rustFile && (program !== 'cargo' || !source.endsWith('Cargo.toml'))) return false
    if (cmakeFile && program !== 'cmake' && program !== 'ctest') return false
    if (cppFile && program !== 'cmake' && program !== 'ctest' && program !== 'make') return false
    if (
      runtime &&
      (!program ||
        !runtime.programs.includes(program) ||
        (source !== runtime.manifest && !source.endsWith('/' + runtime.manifest)))
    )
      return false
    return isWithinDirectory(directory, folder)
  })
  const nearest = Math.max(0, ...matches.map(({ source }) => parentDirectory(source).length))
  return exact.concat(
    matches.filter((run) => parentDirectory(run.source).length === nearest && !exact.includes(run))
  )
}

function parentDirectory(path: string): string {
  const separator = path.lastIndexOf('/')
  return separator < 0 ? '' : path.slice(0, separator)
}

function isWithinDirectory(path: string, directory: string): boolean {
  return !directory || path === directory || path.startsWith(`${directory}/`)
}

async function readManifests(
  paths: readonly string[],
  readManifest: ReadManifest
): Promise<Array<{ path: string; content: string | null }>> {
  const manifests: Array<{ path: string; content: string | null }> = []
  for (let offset = 0; offset < paths.length; offset += ManifestReadConcurrency) {
    const batch = paths.slice(offset, offset + ManifestReadConcurrency)
    manifests.push(
      ...(await Promise.all(
        batch.map(async (path) => ({
          path,
          content: await readManifest(path),
        }))
      ))
    )
  }
  return manifests
}

function parseXml(content: string): Document | null {
  const document = new DOMParser().parseFromString(content, 'application/xml')
  return document.querySelector('parsererror') ? null : document
}

function readSolutionProjects(path: string, content: string): string[] {
  const paths = path.toLowerCase().endsWith('.slnx')
    ? Array.from(
        parseXml(content)?.querySelectorAll('Project[Path]') ?? [],
        (project) => project.getAttribute('Path') ?? ''
      )
    : Array.from(
        content.matchAll(
          /^\s*Project\("[^"]+"\)\s*=\s*"[^"]*"\s*,\s*"([^"]+\.(?:cs|fs|vb)proj)"/gimu
        ),
        (match) => match[1]!
      )
  return paths.flatMap((entry) => {
    const project = entry.trim().replaceAll('\\', '/')
    if (!ProjectFilePattern.test(project) || /^(?:\/|[A-Za-z]:)/u.test(project)) return []
    const resolved = parentDirectory(path).split('/').filter(Boolean)
    for (const segment of project.split('/')) {
      if (segment === '..') {
        if (!resolved.length) return []
        resolved.pop()
      } else if (segment && segment !== '.') resolved.push(segment)
    }
    return [resolved.join('/')]
  })
}

function canStartDotnetProject(content: string): boolean {
  const project = parseXml(content)?.documentElement
  if (!project || project.localName !== 'Project') return false
  const sdks = [
    ...(project.getAttribute('Sdk') ?? '').split(';').filter(Boolean),
    ...Array.from(
      project.querySelectorAll('Sdk[Name], Import[Sdk]'),
      (element) => element.getAttribute('Name') ?? element.getAttribute('Sdk') ?? ''
    ),
  ]
  if (!sdks.length) return false
  const outputTypes = Array.from(project.querySelectorAll('OutputType'), (element) =>
    element.textContent.trim()
  ).filter(Boolean)
  if (outputTypes.length)
    return outputTypes.some((outputType) => /^(?:win)?exe$/iu.test(outputType))
  return sdks.some((sdk) => sdk.trim().split('/')[0] === 'Microsoft.NET.Sdk.Web')
}

export function isDotnetTestProject(content: string): boolean {
  const project = parseXml(content)?.documentElement
  return Boolean(
    project?.localName === 'Project' &&
      ([...project.querySelectorAll('IsTestProject')].some(({ textContent }) =>
        /^true$/iu.test(textContent.trim())
      ) ||
        [...project.querySelectorAll('PackageReference[Include], Sdk[Name]')].some((element) =>
          /^(?:Microsoft\.NET\.Test\.Sdk|Microsoft\.Testing\.Platform\.MSBuild|MSTest\.Sdk|xunit\.v3)$/iu.test(
            element.getAttribute('Include') ?? element.getAttribute('Name') ?? ''
          )
        ) ||
        /^MSTest\.Sdk(?:\/|$)/iu.test(project.getAttribute('Sdk') ?? ''))
  )
}

function testTaskForGradle(content: string): string | null {
  const source = content.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/[^\n]*/gmu, '')
  if (
    /\b(?:java|application)\b|\btestImplementation\b|['"](?:java-library|org\.jetbrains\.kotlin\.jvm|org\.springframework\.boot)['"]|\bkotlin\s*\(\s*['"]jvm/u.test(
      source.match(/\bplugins\s*\{([^}]+)\}/u)?.[1] ?? ''
    ) ||
    /\btestImplementation\b|\btasks\.test\b/u.test(source)
  )
    return 'test'
  return null
}

function readMavenModules(content: string): string[] {
  const project = parseXml(content)?.documentElement
  return [...(project?.querySelectorAll(':scope > modules > module') ?? [])].flatMap((element) => {
    const path = normalizeWorkbenchRunConfigurationCwd(element.textContent)
    return path && /^[\w./ -]+$/u.test(path) ? [path] : []
  })
}

function readMavenStartArguments(content: string): string[] | null {
  const project = parseXml(content)?.documentElement
  if (
    !project ||
    project.localName !== 'project' ||
    project.querySelector(':scope > packaging')?.textContent.trim() === 'pom'
  )
    return null
  const plugins = Array.from(project.querySelectorAll(':scope > build > plugins > plugin'))
  const plugin = (name: string): Element | undefined =>
    plugins.find(
      (element) => element.querySelector(':scope > artifactId')?.textContent.trim() === name
    )
  if (plugin('spring-boot-maven-plugin')) return ['spring-boot:run']
  const mainClass =
    project.querySelector(':scope > properties > exec\\.mainClass')?.textContent.trim() ||
    plugin('exec-maven-plugin')?.querySelector('mainClass')?.textContent.trim() ||
    plugin('maven-jar-plugin')?.querySelector('manifest > mainClass')?.textContent.trim() ||
    plugin('maven-shade-plugin')?.querySelector('mainClass')?.textContent.trim()
  return mainClass && /^[a-z_$][\w$]*(?:\.[a-z_$][\w$]*)*$/iu.test(mainClass)
    ? ['compile', 'exec:java', `-Dexec.mainClass=${mainClass}`]
    : null
}

function readGradleStartTask(content: string): 'bootRun' | 'run' | null {
  const source = content.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/[^\n]*/gmu, '')
  const pluginBlock = source.match(/\bplugins\s*\{([^}]+)\}/u)?.[1] ?? ''
  if (
    /['"]org\.springframework\.boot['"](?![^\r\n]*\bapply\s+false\b)/u.test(pluginBlock) ||
    /\bspringBoot\s*\{/u.test(source)
  )
    return 'bootRun'
  if (
    /\bapplication\s*\{/u.test(source) ||
    /(?:^|[\n;])\s*application\s*(?:$|[\n;])/u.test(pluginBlock) ||
    /\bid\s*\(?\s*['"]application['"](?![^\r\n]*\bapply\s+false\b)/u.test(pluginBlock) ||
    /\bapply\s*\(?\s*plugin\s*[:=]\s*['"]application['"]/u.test(source)
  )
    return 'run'
  return null
}

function readGradleModules(settings: string): string[] {
  const modules = new Set<string>()
  for (const include of settings.matchAll(/^\s*include(?:\s*\(([^)]+)\)|[ \t]+([^\r\n]+))/gmu)) {
    for (const path of (include[1] ?? include[2] ?? '').matchAll(
      /['"]:?([\w.-]+(?::[\w.-]+)*)['"]/gu
    )) {
      const module = path[1]!
      if (module.split(':').every((name) => name !== '.' && name !== '..')) modules.add(module)
    }
  }
  return [...modules]
}

/** Reads project manifests and never needs to invoke a toolchain for discovery. */
export async function buildWorkbenchProjectToolSuggestions(
  entries: readonly WorkbenchDirectoryEntry[],
  readManifest: ReadManifest,
  labelTask: LabelTask,
  onBuildSuggestions?: (suggestions: WorkbenchCommandSuggestion[]) => void,
  listDirectory?: (path: string) => Promise<readonly WorkbenchDirectoryEntry[]>,
  discoverProjectManifests?: () => Promise<readonly WorkbenchDirectoryEntry[]>
): Promise<WorkbenchCommandSuggestion[]> {
  const scanned = discoverProjectManifests ? await discoverProjectManifests() : []
  const projectEntries = new Map(
    [...scanned, ...entries]
      .filter((entry) => entry.type === 'file' && !entry.symlink)
      .map((entry) => [entry.path.replaceAll('\\', '/'), entry])
  )
  const files = [...projectEntries.keys()]
  const typeConfigs = files.filter(isTypeCheckConfig)
  const solutions = files.filter((file) => /\.slnx?$/iu.test(file))
  const projects = files.filter((file) => ProjectFilePattern.test(file))
  const poms = files
    .filter((file) => /(?:^|\/)pom\.xml$/u.test(file))
    .sort((left, right) => parentDirectory(left).length - parentDirectory(right).length)
  const gradleBuilds = files.filter((file) => /(?:^|\/)build\.gradle(?:\.kts)?$/u.test(file))
  const gradleSettings = files.filter((file) => /(?:^|\/)settings\.gradle(?:\.kts)?$/u.test(file))
  const suggestions: WorkbenchCommandSuggestion[] = []
  const typeChecks = typeConfigs.length
    ? import('./workbenchTypeCheckTasks').then(({ buildWorkbenchTypeCheckTasks }) =>
        buildWorkbenchTypeCheckTasks(typeConfigs, readManifest, (name) => labelTask('check', name))
      )
    : null
  function add(
    program: WorkbenchProjectToolTarget['program'],
    kind: Parameters<LabelTask>[0],
    name: string,
    source: string,
    argv: string[],
    cwd = parentDirectory(source)
  ): void {
    suggestions.push({
      ...buildWorkbenchProcessRunCommand(
        { kind: 'project-tool', program, argv },
        cwd ? { cwd } : {}
      ),
      kind,
      label: labelTask(kind, name),
      source,
    })
  }

  function baseName(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1)
  }
  function toolName(tool: string, directory: string): string {
    return directory ? `${tool} · ${directory}` : tool
  }
  function dotnetBuild(path: string): void {
    add('dotnet', 'build', path, path, ['build', `./${baseName(path)}`])
  }

  for (const path of [...solutions, ...projects]) dotnetBuild(path)
  const mavenRoot = new Map<string, { root: string; module: string }>()
  const gradleModules = new Map<string, { root: string; task: string }>()
  for (const path of poms) {
    if (!poms.some((parent) => parent !== path && isWithinDirectory(path, parentDirectory(parent))))
      add('mvn', 'build', toolName('Maven', parentDirectory(path)), path, ['package'])
  }
  for (const source of gradleSettings)
    add('gradle', 'build', toolName('Gradle', parentDirectory(source)), source, ['build'])
  if (suggestions.length) onBuildSuggestions?.([...suggestions])

  const standaloneJava = files.filter(
    (path) =>
      /\.java$/iu.test(path) &&
      ![...poms, ...gradleBuilds, ...gradleSettings].some((manifest) =>
        isWithinDirectory(path, parentDirectory(manifest))
      )
  )
  if (standaloneJava.length)
    for (const { path, content } of await readManifests(
      standaloneJava.slice(0, 32),
      readManifest
    )) {
      if (content && /\bstatic\s+void\s+main\s*\(/u.test(content))
        add('java', 'dev', baseName(path), path, [path])
    }

  const nativeProjects = files.some((file) =>
    /(?:^|\/)(?:go\.(?:mod|work)|Cargo\.toml)$/u.test(file)
  )
    ? import('./workbenchGoCargoTasks').then(({ addWorkbenchGoCargoTasks }) =>
        addWorkbenchGoCargoTasks(entries, readManifest, listDirectory, add, scanned)
      )
    : null
  const nativeBuilds = files.some((file) =>
    /(?:^|\/)(?:CMakeLists\.txt|CMake(?:User)?Presets\.json|compile_commands\.json|[Mm]akefile|GNUmakefile)$|\.(?:ba)?sh$|\.ps1$/iu.test(
      file
    )
  )
    ? import('./workbenchNativeProjectTasks').then(({ buildWorkbenchNativeTaskSuggestions }) =>
        buildWorkbenchNativeTaskSuggestions([...projectEntries.values()], readManifest, labelTask)
      )
    : null
  const languageProjects = files.some((file) =>
    /(?:^|\/)(?:pubspec\.yaml|Package\.swift)$|\.(?:dart|swift)$/iu.test(file)
  )
    ? import('./workbenchRuntimeProjectTasks').then(({ buildWorkbenchRuntimeProjectTasks }) =>
        buildWorkbenchRuntimeProjectTasks(files, readManifest, labelTask)
      )
    : null
  const pythonTests = files.some((file) =>
    /(?:^|\/)(?:pyproject\.toml|setup\.(?:cfg|py)|tox\.ini|\.?pytest\.(?:ini|toml)|requirements\.txt)$/u.test(
      file
    )
  )
    ? import('./workbenchPythonTests').then(({ buildWorkbenchPythonProjectTests }) =>
        buildWorkbenchPythonProjectTests(
          files,
          readManifest,
          (name) => labelTask('test', name),
          listDirectory
        )
      )
    : null

  const solutionsByProject = new Map<string, string[]>()
  const velarProjects = files.some((file) => /(?:^|\/)velar\.json$/u.test(file))
    ? import('./workbenchVelarProjectTasks').then(({ buildWorkbenchVelarProjectTasks }) =>
        buildWorkbenchVelarProjectTasks(files, readManifest, labelTask)
      )
    : []
  for (const { path, content } of await readManifests(solutions, readManifest)) {
    for (const project of content ? readSolutionProjects(path, content) : []) {
      const owners = solutionsByProject.get(project) ?? []
      owners.push(path)
      solutionsByProject.set(project, owners)
    }
  }
  const testingSolutions = new Set<string>()
  const sdkFiles = new Map(
    (
      await readManifests(
        files.filter((file) => /(?:^|\/)global\.json$/u.test(file)),
        readManifest
      )
    ).map(({ path, content }) => [parentDirectory(path), content])
  )
  function dotnetTest(path: string, solution = false): void {
    let folder = parentDirectory(path)
    while (folder && !sdkFiles.has(folder)) folder = parentDirectory(folder)
    const sdk = sdkFiles.get(folder)
    let platform = false
    try {
      platform =
        sdk !== null &&
        sdk !== undefined &&
        (JSON.parse(sdk) as { test?: { runner?: string } } | null)?.test?.runner ===
          'Microsoft.Testing.Platform'
    } catch {
      // The SDK will report invalid settings when the task runs.
    }
    add('dotnet', 'test', path, path, [
      'test',
      ...(platform ? [solution ? '--solution' : '--project'] : []),
      `./${baseName(path)}`,
    ])
  }
  const allProjects = [...new Set([...projects, ...solutionsByProject.keys()])]
  for (const { path, content } of await readManifests(allProjects, readManifest)) {
    if (!content) continue
    if (!projects.includes(path)) dotnetBuild(path)
    if (isDotnetTestProject(content)) {
      dotnetTest(path)
      for (const solution of solutionsByProject.get(path) ?? []) testingSolutions.add(solution)
    } else if (canStartDotnetProject(content)) {
      add('dotnet', 'dev', path, path, ['run', '--project', `./${baseName(path)}`])
    }
  }
  for (const path of testingSolutions) dotnetTest(path, true)

  const pomContents = new Map(
    (await readManifests(poms, readManifest)).map(({ path, content }) => [path, content])
  )
  const pendingPoms = [...poms]
  for (let offset = 0; offset < pendingPoms.length && offset < 128; offset += 1) {
    const path = pendingPoms[offset]!
    const content = pomContents.get(path)
    if (!content) continue
    for (const module of readMavenModules(content)) {
      const directory = parentDirectory(path)
      const modulePath = `${directory ? `${directory}/` : ''}${module}/pom.xml`
      const parent = mavenRoot.get(path)
      mavenRoot.set(modulePath, {
        root: parent?.root ?? directory,
        module: parent ? `${parent.module}/${module}` : module,
      })
      if (!pomContents.has(modulePath)) {
        pomContents.set(modulePath, await readManifest(modulePath))
        pendingPoms.push(modulePath)
      }
    }
  }
  const hasBuild = (source: string): boolean =>
    suggestions.some((suggestion) => suggestion.kind === 'build' && suggestion.source === source)
  for (const [path, content] of pomContents) {
    const directory = parentDirectory(path)
    const name = toolName('Maven', directory)
    const reactor = mavenRoot.get(path)
    const prefix = reactor ? ['-pl', `./${reactor.module}`, '-am'] : []
    if (!hasBuild(path))
      add('mvn', 'build', name, path, [...prefix, 'package'], reactor?.root ?? directory)
    add('mvn', 'test', name, path, [...prefix, 'test'], reactor?.root ?? directory)
    const task = content && readMavenStartArguments(content)
    if (task) add('mvn', 'dev', name, path, task)
  }

  const settings = await readManifests(gradleSettings, readManifest)
  for (const { path, content } of settings) {
    const root = parentDirectory(path)
    for (const module of content ? readGradleModules(content) : []) {
      const directory = [root, module.replaceAll(':', '/')].filter(Boolean).join('/')
      gradleModules.set(directory, { root, task: `:${module}:` })
    }
  }
  const gradleFiles = new Map(
    (await readManifests(gradleBuilds, readManifest)).map(({ path, content }) => [path, content])
  )
  for (const directory of gradleModules.keys()) {
    const kotlin = `${directory}/build.gradle.kts`
    const groovy = `${directory}/build.gradle`
    if (gradleFiles.has(kotlin) || gradleFiles.has(groovy)) continue
    const kotlinScript = await readManifest(kotlin)
    if (kotlinScript !== null) gradleFiles.set(kotlin, kotlinScript)
    else {
      const script = await readManifest(groovy)
      if (script !== null) gradleFiles.set(groovy, script)
    }
  }
  const gradleTestRoots = new Set<string>()
  for (const [source, content] of gradleFiles) {
    const directory = parentDirectory(source)
    const group = gradleModules.get(directory)
    const name = toolName('Gradle', directory)
    const root = group?.root ?? directory
    const prefix = group?.task ?? ''
    if (group || !settings.some(({ path }) => parentDirectory(path) === directory))
      add('gradle', 'build', name, source, [`${prefix}build`], root)
    const run = content && readGradleStartTask(content)
    if (run) add('gradle', 'dev', name, source, [`${prefix}${run}`], root)
    const test = content && testTaskForGradle(content)
    if (test) {
      add('gradle', 'test', name, source, [`${prefix}${test}`, '--console=plain'], root)
      gradleTestRoots.add(root)
    }
  }
  for (const { path } of settings) {
    const directory = parentDirectory(path)
    if (
      gradleTestRoots.has(directory) &&
      !suggestions.some(
        (suggestion) =>
          suggestion.kind === 'test' &&
          parentDirectory(suggestion.source) === directory &&
          suggestion.launch?.process?.kind === 'project-tool' &&
          suggestion.launch.process.program === 'gradle'
      )
    )
      add('gradle', 'test', toolName('Gradle', directory), path, ['test', '--console=plain'])
  }
  const [
    ,
    nativeSuggestions,
    runtimeSuggestions,
    velarSuggestions,
    pythonSuggestions,
    typeSuggestions,
  ] = await Promise.all([
    nativeProjects,
    nativeBuilds,
    languageProjects,
    velarProjects,
    pythonTests,
    typeChecks,
  ])
  if (nativeSuggestions) suggestions.push(...nativeSuggestions)
  if (runtimeSuggestions) suggestions.push(...runtimeSuggestions)
  suggestions.push(...velarSuggestions)
  if (pythonSuggestions) suggestions.push(...pythonSuggestions)
  if (typeSuggestions) suggestions.push(...typeSuggestions)
  return suggestions
}

function isTypeCheckConfig(path: string): boolean {
  return WorkbenchTypeConfigName.test(path.slice(path.lastIndexOf('/') + 1))
}
