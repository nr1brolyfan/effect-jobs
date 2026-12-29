import assert from "node:assert/strict"
import { posix, resolve } from "node:path"
import * as ts from "typescript/unstable/ast"
import { createVirtualFileSystem } from "typescript/unstable/fs"
import { API } from "typescript/unstable/sync"

// Parse source or archive bytes without executing them or resolving their dependencies.
// The compiler is an existing, exact-pinned development tool, not a package peer.
export interface Source {
  readonly filename: string
  readonly source: string
}

export const parseImports = (
  sources: ReadonlyArray<Source>,
  inspect?: (filename: string, node: ts.Node) => void,
  allowComputed?: (filename: string) => boolean
) => {
  const directory = resolve(import.meta.dirname, "../.toolchain/release-graph")
  const config = resolve(directory, "tsconfig.json")
  const files = Object.fromEntries(sources.map((entry) => [resolve(directory, entry.filename), entry.source]))

  files[config] = JSON.stringify({
    compilerOptions: { allowJs: true, jsx: "preserve", noResolve: true, noLib: true },
    files: Object.keys(files)
  })

  const api = new API({ fs: createVirtualFileSystem(files) })

  try {
    using snapshot = api.updateSnapshot({ openProjects: [config] })
    const project = snapshot.getProject(config)
    assert(project, "Missing source project")
    const { program } = project
    assert.deepEqual(program.getSyntacticDiagnostics(), [], "Invalid module syntax")

    return sources.map((entry) => {
      const imports: string[] = []

      const add = (literal: ts.Node | undefined) => {
        if (literal && (ts.isStringLiteral(literal) || ts.isNoSubstitutionTemplateLiteral(literal))) {
          imports.push(literal.text)
        }
      }

      const visit = (node: ts.Node) => {
        inspect?.(entry.filename, node)

        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          add(node.moduleSpecifier)
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
          add(node.argument.literal)
        } else if (ts.isExternalModuleReference(node)) {
          add(node.expression)
        } else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ) {
          const before = imports.length
          add(node.arguments[0])

          assert(
            imports.length > before || allowComputed?.(entry.filename),
            `Computed import in ${entry.filename}`
          )
        }

        node.forEachChild(visit)
      }

      const sourceFile = program.getSourceFile(resolve(directory, entry.filename))
      assert(sourceFile, `Missing source ${entry.filename}`)
      visit(sourceFile)

      return { filename: entry.filename, imports }
    })
  } finally {
    api.close()
  }
}

export const checkGraph = (
  sources: ReadonlyArray<Source>,
  entries: ReadonlyArray<{ subpath: string; import: string; types: string }>
) => {
  const graph = new Map(parseImports(sources).map((entry) => [entry.filename, entry.imports]))
  const reached = new Set<string>()
  const dependencies: Record<string, string[]> = {}

  for (const entry of entries) {
    const peers = new Set<string>()
    const files = new Set([entry.import, entry.types])

    for (const file of files) {
      const stem = file.replace(/\.(?:d\.ts|js)$/, "")
      reached.add(stem)
      files.add(`${stem}.js`)
      files.add(`${stem}.d.ts`)
      const imports = graph.get(file)
      assert(imports, `Missing module ${file}`)

      for (const specifier of imports) {
        if (specifier.startsWith(".")) {
          const target = posix.join(posix.dirname(file), specifier)

          assert(
            target.startsWith("dist/") && target.endsWith(".js"),
            `Invalid relative import ${specifier} in ${file}`
          )

          const path = file.endsWith(".d.ts") ? target.replace(/\.js$/, ".d.ts") : target
          assert(graph.has(path), `Missing relative import ${specifier} in ${file}`)
          files.add(path)
        } else {
          const [name] = specifier.split("/")

          assert(
            name &&
              /^(effect|alchemy|drizzle-orm)(?:\/[\w.-]+)*$/.test(specifier) &&
              !specifier.split("/").includes(".."),
            `Unexpected dependency ${specifier} in ${file}`
          )

          peers.add(name)
        }
      }
    }

    const allowed = ["effect"]

    if (["./postgres", "./sqlite", "./alchemy"].includes(entry.subpath)) {
      allowed.push("drizzle-orm")
    }

    if (entry.subpath === "./alchemy") {
      allowed.push("alchemy")
    }

    assert.deepEqual([...peers].sort(), allowed.sort(), `Wrong peers for ${entry.subpath}`)
    dependencies[entry.subpath] = [...peers].sort()
  }

  for (const file of graph.keys()) {
    const stem = file.replace(/\.(?:d\.ts|js)$/, "")
    assert(reached.has(stem), `Unreachable module ${file}`)
  }

  return dependencies
}
