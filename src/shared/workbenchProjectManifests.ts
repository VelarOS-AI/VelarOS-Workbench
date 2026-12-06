const ManifestName =
  /^(?:package(?:-lock)?\.json|bun\.lockb?|pnpm-lock\.yaml|yarn\.lock|go\.(?:mod|work)|Cargo\.toml|pom\.xml|(?:build|settings)\.gradle(?:\.kts)?|CMake(?:Lists\.txt|(?:User)?Presets\.json)|GNUmakefile|[Mm]akefile|pyproject\.toml|setup\.(?:cfg|py)|tox\.ini|\.?pytest\.(?:ini|toml)|requirements\.txt|pubspec\.yaml|Package\.swift|velar\.json)$/u
const DotnetManifestExtension = /\.(?:[cfv]sproj|slnx?)$/iu
export const WorkbenchTypeConfigName = /^(?:tsconfig(?:\.[\w.-]+)?|jsconfig)\.json$/u

export function isWorkbenchProjectManifest(name: string): boolean {
  return (
    ManifestName.test(name) ||
    name === 'compile_commands.json' ||
    DotnetManifestExtension.test(name) ||
    WorkbenchTypeConfigName.test(name)
  )
}
