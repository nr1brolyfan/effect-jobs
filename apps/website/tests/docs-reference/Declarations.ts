import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { isClassDeclaration, isTypeQueryNode, isVariableDeclaration } from "typescript/unstable/ast"
import { API, SymbolFlags, type Checker, type Symbol } from "typescript/unstable/sync"
import { assert } from "vitest"

export const resolveAlias = (checker: Checker, symbol: Symbol) =>
  Boolean.match((symbol.flags & SymbolFlags.Alias) !== 0, {
    onTrue: () => checker.getAliasedSymbol(symbol),
    onFalse: () => symbol
  })

/** Extract exact declarations from a fresh emit; never read a potentially stale dist/. */
export const openDeclarations = Effect.fnUntraced(function* (root: string) {
  const parent = join(root, "apps/website/dist")
  mkdirSync(parent, { recursive: true })

  const scratch = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(parent, "reference-declarations-"))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
  )

  const emit = join(scratch, "emit")
  const config = join(scratch, "tsconfig.json")

  const api = yield* Effect.acquireRelease(
    Effect.sync(() => new API({ cwd: root })),
    (api) => Effect.sync(() => api.close())
  )

  execFileSync(
    process.execPath,
    [
      join(root, "node_modules/typescript/bin/tsc"),
      "-p",
      join(root, "tsconfig.build.json"),
      "--emitDeclarationOnly",
      "--declarationMap",
      "false",
      "--outDir",
      emit
    ],
    { cwd: root, stdio: "inherit" }
  )

  execFileSync(process.execPath, [join(root, "scripts/Declarations.ts"), emit], {
    cwd: root,
    stdio: "inherit"
  })

  writeFileSync(
    config,
    yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
      extends: join(root, "tsconfig.json"),
      include: ["emit/**/*.d.ts"]
    })
  )

  const snapshot = yield* Effect.acquireRelease(
    Effect.sync(() => api.updateSnapshot({ openProjects: [config] })),
    (snapshot) => Effect.sync(() => snapshot.dispose())
  )

  const project = snapshot.getProject(config)
  assert(project, "Missing emitted declaration project")
  const { checker, program } = project

  const forModule = (types: string) => {
    assert(String.startsWith(types, "dist/"))
    const file = program.getSourceFile(join(emit, String.slice(types, "dist/".length)))
    assert(file, `Missing declaration file for ${types}`)
    const module = checker.getSymbolAtLocation(file)
    assert(module, `Not a declaration module: ${types}`)

    return new Map(
      Array.map(checker.getExportsOfModule(module), (symbol) => {
        const target = resolveAlias(checker, symbol)

        const parts = Array.map(target.declarations, (handle) => {
          const node = handle.resolve()

          assert(
            node && String.startsWith(handle.path, `${emit}/`),
            `No local declaration for ${types}#${symbol.name}`
          )

          const resolved = Option.fromNullishOr(node).pipe(
            Option.filter(isVariableDeclaration),
            Option.flatMap((variable) => Option.fromNullishOr(variable.type)),
            Option.filter(isTypeQueryNode),
            Option.flatMap((query) => Option.fromNullishOr(checker.getSymbolAtLocation(query.exprName))),
            Option.match({
              onNone: (): string[] => [],
              onSome: (referenced) =>
                Array.flatMap(resolveAlias(checker, referenced).declarations, (item) =>
                  Option.some(item).pipe(
                    Option.filter((item) => String.startsWith(item.path, `${emit}/`)),
                    Option.flatMap((item) => Option.fromNullishOr(item.resolve())),
                    Option.filter((original) => original !== node),
                    Option.map((original) =>
                      Boolean.match(isVariableDeclaration(original), {
                        onTrue: () => original.parent.parent.getText(),
                        onFalse: () => original.getText()
                      })
                    ),
                    Option.toArray
                  )
                )
            })
          )

          const helpers = Option.some(node).pipe(
            Option.filter(isClassDeclaration),
            Option.match({
              onNone: (): string[] => [],
              onSome: (cls) =>
                Array.flatMap(cls.heritageClauses ?? [], (clause) =>
                  Array.flatMap(clause.types, (base) =>
                    Option.fromNullishOr(checker.getSymbolAtLocation(base.expression)).pipe(
                      Option.filter((parent) => String.endsWith(parent.name, "_base")),
                      Option.flatMap((parent) => Option.fromNullishOr(parent.valueDeclaration?.resolve())),
                      Option.filter(isVariableDeclaration),
                      Option.filter((helper) => helper.getSourceFile() === node.getSourceFile()),
                      Option.map((helper) => helper.parent.parent.getText()),
                      Option.toArray
                    )
                  )
                )
            })
          )

          const declaration = Boolean.match(isVariableDeclaration(node), {
            onTrue: () => node.parent.parent.getText(),
            onFalse: () => node.getText()
          })

          return { declarations: [...helpers, declaration], resolved }
        })

        const declarations = new Set(Array.flatMap(parts, (part) => part.declarations))
        const resolved = new Set(Array.flatMap(parts, (part) => part.resolved))
        assert(declarations.size, `No signature for ${types}#${symbol.name}`)

        return [
          symbol.name,
          {
            declaredAs: target.name,
            signature: Array.join([...declarations], "\n\n"),
            resolved: Array.join([...resolved], "\n\n")
          }
        ] as const
      })
    )
  }

  return { forModule }
})
