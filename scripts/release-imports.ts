import { posix, resolve } from "node:path"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Iterable from "effect/Iterable"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Order from "effect/Order"
import * as Record from "effect/Record"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import * as ts from "typescript/unstable/ast"
import { createVirtualFileSystem } from "typescript/unstable/fs"
import { API } from "typescript/unstable/sync"
import { assert } from "vitest"

// Parse source or archive bytes without executing them or resolving their dependencies.
// The compiler is an existing, exact-pinned development tool, not a package peer.
export interface Source {
  readonly filename: string
  readonly source: string
}

export const parseImports = (
  sources: ReadonlyArray<Source>,
  inspect?: (filename: string, node: ts.Node) => void,
  allowComputed?: (filename: string) => boolean,
  onSpecifier?: (entry: Source, path: string, end: number) => void
) => {
  const directory = resolve(import.meta.dirname, "../.toolchain/release-graph")
  const config = resolve(directory, "tsconfig.json")

  const files = Record.fromEntries(
    Array.map(sources, (entry) => [resolve(directory, entry.filename), entry.source])
  )

  const encoded = Schema.encodeResult(Schema.fromJsonString(Schema.Unknown))({
    compilerOptions: { allowJs: true, jsx: "preserve", noResolve: true, noLib: true },
    files: Record.keys(files)
  })

  assert(Result.isSuccess(encoded))
  const api = new API({ fs: createVirtualFileSystem({ ...files, [config]: encoded.success }) })
  const dispose = () => api.close()

  using connection = { api, [Symbol.dispose]: dispose }
  using snapshot = connection.api.updateSnapshot({ openProjects: [config] })
  const project = snapshot.getProject(config)
  assert(project, "Missing source project")
  const { program } = project
  assert.deepEqual(program.getSyntacticDiagnostics(), [], "Invalid module syntax")

  return Array.map(sources, (entry) => {
    const imports = MutableRef.make<string[]>([])

    const add = (literal: ts.Node | undefined, call = false) => {
      const specifier = Option.fromUndefinedOr(literal).pipe(
        Option.filter((node) => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      )

      assert(
        !call || Option.isSome(specifier) || allowComputed?.(entry.filename),
        `Computed import in ${entry.filename}`
      )

      Option.match(specifier, {
        onNone: () => undefined,
        onSome: (node) => {
          MutableRef.update(imports, Array.append(node.text))
          onSpecifier?.(entry, node.text, node.end)
        }
      })
    }

    const visit = (node: ts.Node): void => {
      inspect?.(entry.filename, node)

      Match.value(node).pipe(
        Match.when(ts.isImportDeclaration, (n) => add(n.moduleSpecifier)),
        Match.when(ts.isExportDeclaration, (n) => add(n.moduleSpecifier)),
        Match.when(ts.isImportTypeNode, (n) =>
          Match.value(n.argument).pipe(
            Match.when(ts.isLiteralTypeNode, (t) => add(t.literal)),
            Match.orElse(() => undefined)
          )
        ),
        Match.when(ts.isExternalModuleReference, (n) => add(n.expression)),
        Match.when(ts.isCallExpression, (n) =>
          Boolean.match(
            n.expression.kind === ts.SyntaxKind.ImportKeyword ||
              (ts.isIdentifier(n.expression) && n.expression.text === "require"),
            { onTrue: () => add(n.arguments[0], true), onFalse: () => undefined }
          )
        ),
        Match.orElse(() => undefined)
      )

      node.forEachChild(visit)
    }

    const sourceFile = program.getSourceFile(resolve(directory, entry.filename))
    assert(sourceFile, `Missing source ${entry.filename}`)
    visit(sourceFile)

    return { filename: entry.filename, imports: MutableRef.get(imports) }
  })
}

export const checkGraph = (
  sources: ReadonlyArray<Source>,
  entries: ReadonlyArray<{ subpath: string; import: string; types: string }>
) => {
  const graph = new Map(Array.map(parseImports(sources), (entry) => [entry.filename, entry.imports] as const))
  const reached = new Set<string>()

  const dependencies = Array.map(entries, (entry) => {
    const peers = new Set<string>()
    const files = new Set([entry.import, entry.types])

    // Set iteration includes newly discovered modules once, even through cycles.
    Iterable.forEach(files, (file) => {
      const stem = String.replace(file, /\.(?:d\.ts|js)$/, "")
      reached.add(stem)
      files.add(`${stem}.js`)
      files.add(`${stem}.d.ts`)
      const imports = graph.get(file)
      assert(imports, `Missing module ${file}`)

      Array.forEach(imports, (specifier) =>
        Boolean.match(String.startsWith(specifier, "."), {
          onTrue: () => {
            const target = posix.join(posix.dirname(file), specifier)

            assert(
              String.startsWith(target, "dist/") && String.endsWith(target, ".js"),
              `Invalid relative import ${specifier} in ${file}`
            )

            const path = Boolean.match(String.endsWith(file, ".d.ts"), {
              onTrue: () => String.replace(target, /\.js$/, ".d.ts"),
              onFalse: () => target
            })

            assert(graph.has(path), `Missing relative import ${specifier} in ${file}`)
            files.add(path)
          },
          onFalse: () => {
            const parts = String.split(specifier, "/")
            const [name] = parts

            assert(
              name &&
                /^(effect|alchemy|drizzle-orm)(?:\/[\w.-]+)*$/.test(specifier) &&
                !Array.contains(parts, ".."),
              `Unexpected dependency ${specifier} in ${file}`
            )

            peers.add(name)
          }
        })
      )
    })

    const allowed = Match.value(entry.subpath).pipe(
      Match.when("./alchemy", () => ["alchemy", "drizzle-orm", "effect"]),
      Match.when(Match.is("./postgres", "./sqlite"), () => ["drizzle-orm", "effect"]),
      Match.orElse(() => ["effect"])
    )

    const actual = Array.sort([...peers], Order.String)
    assert.deepEqual(actual, allowed, `Wrong peers for ${entry.subpath}`)

    return [entry.subpath, actual] as const
  })

  Array.forEach([...graph.keys()], (file) =>
    assert(reached.has(String.replace(file, /\.(?:d\.ts|js)$/, "")), `Unreachable module ${file}`)
  )

  return Record.fromEntries(dependencies)
}
