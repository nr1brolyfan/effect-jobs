import assert from "node:assert/strict"
import { resolve } from "node:path"
import * as ts from "typescript/unstable/ast"
import { createVirtualFileSystem } from "typescript/unstable/fs"
import { API } from "typescript/unstable/sync"

// Parse archive bytes without executing them or resolving their dependencies.
// The compiler is an existing, exact-pinned development tool, not a package peer.
export const releaseImports = (
  sources: ReadonlyArray<{ readonly filename: string; readonly source: string }>
) => {
  const directory = resolve(import.meta.dirname, "../.toolchain/release-graph")
  const config = resolve(directory, "tsconfig.json")
  const files = Object.fromEntries(sources.map((entry) => [resolve(directory, entry.filename), entry.source]))

  files[config] = JSON.stringify({
    compilerOptions: { allowJs: true, noResolve: true, noLib: true },
    files: Object.keys(files)
  })

  const api = new API({ fs: createVirtualFileSystem(files) })

  try {
    using snapshot = api.updateSnapshot({ openProjects: [config] })
    const project = snapshot.getProject(config)
    assert(project, "Missing archive source project")
    const { program } = project
    assert.deepEqual(program.getSyntacticDiagnostics(), [], "Invalid archive syntax")

    return sources.map((entry) => {
      const imports: string[] = []

      const add = (literal: ts.Node | undefined) => {
        if (literal && (ts.isStringLiteral(literal) || ts.isNoSubstitutionTemplateLiteral(literal))) {
          imports.push(literal.text)
        }
      }

      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          add(node.moduleSpecifier)
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
          add(node.argument.literal)
        } else if (ts.isExternalModuleReference(node)) {
          add(node.expression)
        } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          add(node.arguments[0])
        }

        node.forEachChild(visit)
      }

      const sourceFile = program.getSourceFile(resolve(directory, entry.filename))
      assert(sourceFile, `Missing archive source ${entry.filename}`)
      visit(sourceFile)

      return { filename: entry.filename, imports }
    })
  } finally {
    api.close()
  }
}
