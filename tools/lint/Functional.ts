import { definePlugin, defineRule, type Context, type ESTree, type Node } from "@oxlint/plugins"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as String from "effect/String"

const syntax = (selector: string, message: string) =>
  defineRule({
    create(context) {
      const report = (node: Node) => context.report({ node, message })

      return { [String.replace(selector, /\s+/g, " ")]: report }
    }
  })

// Check the binding rather than assuming a particular spelling for the imported namespace.
const effectImport = (context: Context, node: ESTree.Node, modules: RegExp = /.*/) =>
  Array.findFirst(context.sourceCode.getScope(node).references, (ref) => ref.identifier === node).pipe(
    Option.exists((ref) =>
      Array.some(
        ref.resolved?.defs ?? [],
        ({ parent, node: binding }) =>
          parent?.type === "ImportDeclaration" &&
          /^effect(\/|$)/.test(parent.source.value) &&
          (modules.test(String.slice(parent.source.value, "effect/".length)) ||
            (parent.source.value === "effect" &&
              binding.type === "ImportSpecifier" &&
              binding.imported.type === "Identifier" &&
              modules.test(binding.imported.name)))
      )
    )
  )

const memberSelector = (names: string, prefix = "") =>
  `${prefix}MemberExpression[computed=false][property.name=/^(${names})$/], ${prefix}MemberExpression[computed=true][property.value=/^(${names})$/]`

const memberName = (node: ESTree.Node) =>
  (node.type === "Identifier" && node.name) ||
  (node.type === "MemberExpression" &&
    ((!node.computed && node.property.name) ||
      (node.computed &&
        node.property.type === "Literal" &&
        typeof node.property.value === "string" &&
        node.property.value))) ||
  ""

const isSql = (context: Context, node: ESTree.Node) =>
  memberName(node) === "sql" ||
  (node.type === "Identifier" &&
    Array.some(
      context.sourceCode.getScope(node).references,
      (reference) =>
        reference.identifier === node &&
        Array.some(
          reference.resolved?.defs ?? [],
          ({ node: binding, parent }) =>
            parent?.type === "ImportDeclaration" &&
            /^drizzle-orm(\/|$)/.test(parent.source.value) &&
            binding.type === "ImportSpecifier" &&
            binding.imported.type === "Identifier" &&
            binding.imported.name === "sql"
        )
    ))

const statement =
  /^\s*(?:select\s+(?:[\d*]|\w+\s*\(|[\s\S]+?\s+from\s+)|with\s+(?:recursive\s+)?\w+\s+as\s*\(|(?:insert|replace)\s+into\s+|update\s+\S+\s+set\s+|delete\s+from\s+|(?:create|drop|alter)\s+(?:(?:unique|temp|temporary)\s+)?(?:table|index|trigger|schema|extension|view|function)\s+|truncate\s+table\s+|pragma\s+\w+)/i

const sqlText = (node: ESTree.Node) =>
  (node.type === "Literal" && typeof node.value === "string" && node.value) ||
  (node.type === "TemplateLiteral" &&
    Array.join(
      Array.map(node.quasis, (part) => part.value.raw),
      "?"
    )) ||
  ""

const noRawSql = defineRule({
  create(context) {
    const report = (node: ESTree.Node) =>
      context.report({
        node,
        message: "Use Drizzle builders or explain why this SQL must be written by hand."
      })

    const raw = (node: ESTree.CallExpression) => {
      const callee = node.callee

      return (
        callee.type === "MemberExpression" &&
        ((memberName(callee) === "raw" && isSql(context, callee.object)) ||
          (memberName(callee) === "unsafe" &&
            (isSql(context, callee.object) || /^(client|db|tx|\$client)$/.test(memberName(callee.object)))))
      )
    }

    // Keep an ordered DDL batch under one directive. Tags and raw calls still need their own review.
    const batches = new Set<ESTree.ArrayExpression>()

    const ArrayExpression = (node: ESTree.ArrayExpression) => {
      const literals = Array.filter(node.elements, (part) => part?.type !== "SpreadElement")

      Boolean.match(
        literals.length > 0 && Array.every(literals, (part) => !!part && statement.test(sqlText(part))),
        {
          onTrue: () => {
            batches.add(node)
            report(node)
          },
          onFalse: () => undefined
        }
      )
    }

    const check = (node: ESTree.Node) => {
      const parent = node.parent
      const text = sqlText(node)

      const query =
        parent?.type === "CallExpression" &&
        parent.arguments[0] === node &&
        /^(execute|exec|query|prepare|run|all)$/.test(memberName(parent.callee))

      const explicit =
        query &&
        /^\s*(?:select|with|begin|commit|rollback|explain|set|savepoint|release|vacuum)\b/i.test(text)

      const tagged = parent?.type === "TaggedTemplateExpression" && isSql(context, parent.tag)
      const wrapped = parent?.type === "CallExpression" && raw(parent)
      const batch = parent?.type === "ArrayExpression" && batches.has(parent)

      Boolean.match(!tagged && !wrapped && !batch && (explicit || statement.test(text)), {
        onFalse: () => undefined,
        onTrue: () => report(node)
      })
    }

    const TaggedTemplateExpression = (node: ESTree.TaggedTemplateExpression) =>
      Boolean.match(isSql(context, node.tag), { onTrue: () => report(node), onFalse: () => undefined })

    const CallExpression = (node: ESTree.CallExpression) =>
      Boolean.match(raw(node), { onTrue: () => report(node), onFalse: () => undefined })

    return {
      TaggedTemplateExpression,
      CallExpression,
      ArrayExpression,
      Literal: check,
      TemplateLiteral: check
    }
  }
})

const effectMemberCall = (context: Context, callee: ESTree.Node) =>
  callee.type === "MemberExpression" &&
  memberName(callee) !== "isEffect" &&
  (effectImport(context, callee.object, /^Effect$/) ||
    (callee.object.type === "MemberExpression" &&
      memberName(callee.object) === "Effect" &&
      effectImport(context, callee.object.object)))

const implementation = (context: Context, node: ESTree.Node): boolean =>
  Match.value(node).pipe(
    Match.when({ type: Match.is("ArrowFunctionExpression", "FunctionExpression") }, () => true),
    Match.when(
      { type: Match.is("TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ChainExpression") },
      ({ expression }) => implementation(context, expression)
    ),
    Match.when(
      { type: "CallExpression" },
      ({ callee, arguments: args }) =>
        effectMemberCall(context, callee) ||
        (callee.type === "Identifier" && effectImport(context, callee, /^Effect$/)) ||
        (callee.type === "CallExpression" && implementation(context, callee)) ||
        (memberName(callee) === "pipe" &&
          ((callee.type === "MemberExpression" && implementation(context, callee.object)) ||
            Array.some(
              args,
              (arg) => arg.type === "CallExpression" && effectMemberCall(context, arg.callee)
            )))
    ),
    Match.orElse(() => false)
  )

// Follow nested definitions through their container. Call-site options (e.g. Option.match)
// take callbacks directly, while constructors receive an implementation.
const definition = (node: ESTree.Node): boolean => {
  const parent = node.parent

  return Match.value(parent).pipe(
    Match.when(
      {
        type: Match.is(
          "TSAsExpression",
          "TSSatisfiesExpression",
          "TSNonNullExpression",
          "Property",
          "ObjectExpression",
          "ArrayExpression"
        )
      },
      definition
    ),
    Match.when({ type: "CallExpression" }, ({ callee }) =>
      /^(of|make|succeed|provideService|freeze|set|all)$/.test(memberName(callee))
    ),
    Match.orElse((other) => other?.type !== "NewExpression")
  )
}

const noInlineObjectImplementation = defineRule({
  create(context) {
    const property = (node: ESTree.ObjectProperty | ESTree.ObjectMethodProperty) =>
      Boolean.match(definition(node.parent) && implementation(context, node.value), {
        onTrue: () =>
          context.report({
            node: node.key,
            message: "Declare the function or Effect in a const before the object and use property shorthand."
          }),
        onFalse: () => undefined
      })

    return { 'ObjectExpression > Property[kind="init"][shorthand=false]': property }
  }
})

const getterModules = /^(Option|Result|Array|HashMap)$/
const getterNames = "getOrThrow|getOrThrowWith|getUnsafe"
const getterMessage = "Handle missing values explicitly with Option or Result."

const unsafeGet = defineRule({
  create(context) {
    const check = (node: ESTree.Node, receiver: ESTree.Expression) =>
      Boolean.match(
        effectImport(context, receiver, getterModules) ||
          (receiver.type === "MemberExpression" &&
            !receiver.computed &&
            getterModules.test(receiver.property.name) &&
            effectImport(context, receiver.object)),
        {
          onTrue: () => context.report({ node, message: getterMessage }),
          onFalse: () => undefined
        }
      )

    const member = (node: ESTree.MemberExpression) => check(node, node.object)

    const binding = (node: ESTree.BindingProperty) =>
      Match.value(node.parent.parent).pipe(
        Match.when({ type: "VariableDeclarator", init: Predicate.isNotNullish }, ({ init }) =>
          check(node, init)
        ),
        Match.orElse(() => undefined)
      )

    const imported = (node: Node) => context.report({ node, message: getterMessage })

    return {
      [memberSelector(getterNames)]: member,
      [`VariableDeclarator > ObjectPattern > Property[key.name=/^(${getterNames})$/], VariableDeclarator > ObjectPattern > Property[key.value=/^(${getterNames})$/]`]:
        binding,
      [`ImportDeclaration[source.value=/^effect\\/(Option|Result|Array|HashMap)$/] > ImportSpecifier[imported.name=/^(${getterNames})$/]`]:
        imported
    }
  }
})

const effectMember = (names: string, message: string) =>
  syntax(
    `${memberSelector(names)},
     ObjectPattern > Property[key.name=/^(${names})$/],
     ObjectPattern > Property[key.value=/^(${names})$/],
     ImportDeclaration[source.value=/^effect(\\/|$)/] > ImportSpecifier[imported.name=/^(${names})$/]`,
    message
  )

const nativeMethod = (names: string, message: string) =>
  defineRule({
    create(context) {
      const member = (node: ESTree.MemberExpression) =>
        Boolean.match(
          node.parent.type === "CallExpression" &&
            node.parent.callee === node &&
            !effectImport(context, node.object),
          {
            onTrue: () => context.report({ node, message }),
            onFalse: () => undefined
          }
        )

      return { [memberSelector(names, "CallExpression > ")]: member }
    }
  })

const directive = /^(?:oxlint|eslint)-(?:disable|enable)\b/
const explained = /^(?:oxlint|eslint)-disable-next-line\s+[\w@/-]+\s+--\s+\S[^\n]*\p{L}[^\n]*$/u

export default definePlugin({
  meta: { name: "effect-jobs" },
  rules: {
    "no-raw-sql": noRawSql,
    "no-inline-object-implementation": noInlineObjectImplementation,
    "no-if": syntax("IfStatement", "Use Match, Option.match or an Effect combinator."),
    "no-switch": syntax("SwitchStatement", "Use Match.exhaustive for closed unions."),
    "no-let": syntax('VariableDeclaration[kind="let"]', "Use const, a fold or an Effect Ref."),
    "no-loop": syntax(
      "ForStatement, ForOfStatement, ForInStatement, WhileStatement, DoWhileStatement",
      "Use a collection combinator, Effect.forEach or Effect.loop."
    ),
    "no-throw": syntax("ThrowStatement", "Return a typed failure or preserve the defect with Effect.die."),
    "no-try": syntax("TryStatement", "Use Effect.try, Result.try or scoped finalization."),
    "no-await": syntax("AwaitExpression, ForOfStatement[await=true]", "Yield an Effect in a generator."),
    "no-node-assert": syntax(
      `ImportDeclaration[source.value=/^(node:)?assert(\\/strict)?$/],
       ImportExpression[source.value=/^(node:)?assert(\\/strict)?$/],
       CallExpression[callee.name="require"][arguments.0.value=/^(node:)?assert(\\/strict)?$/]`,
      "Use assertions from @effect/vitest or vitest."
    ),
    "no-domain-null": syntax(
      "TSNullKeyword, Literal[raw='null']:not(BinaryExpression > Literal)",
      "Model absence with Option. Keep null at encoding and interoperability boundaries."
    ),
    "no-mutation": syntax(
      `AssignmentExpression, UpdateExpression, UnaryExpression[operator="delete"]`,
      "Return an updated value or use an Effect state primitive."
    ),
    "no-mutating-method": nativeMethod(
      "push|pop|shift|unshift|splice|sort|reverse|copyWithin",
      "Use an immutable Array operation or update a Ref."
    ),
    "prefer-collection": nativeMethod(
      "at|slice|flat",
      "Use Effect Array, String or the appropriate collection API; handle missing elements with Option."
    ),
    "no-global-alias": syntax(
      `VariableDeclarator[init.name=/^(JSON|Date|Math|performance|crypto|process|console|globalThis|window|self)$/] > ObjectPattern > Property[key.name=/^(parse|stringify|now|random|hrtime|randomUUID|env|log|debug|info|warn|error|Promise|fetch|setTimeout|setInterval|Date|JSON|console|crypto|process)$/],
       VariableDeclarator[id.type="Identifier"][init.name=/^(JSON|Date|Math|performance|crypto|process|console|fetch|setTimeout|setInterval)$/],
       VariableDeclarator[init.object.name=/^(JSON|Date|Math|performance|crypto|process|console|globalThis|window|self)$/][init.property.name=/^(parse|stringify|now|random|hrtime|randomUUID|env|log|debug|info|warn|error|Promise|fetch|setTimeout|setInterval|Date|JSON|console|crypto|process)$/]`,
      "Use Schema, Clock, Random, Config, Console or the corresponding Effect service."
    ),
    "no-unsafe-get": unsafeGet,
    "no-run-effect": effectMember(
      "run(Promise|Sync|Fork)(Exit)?(With)?",
      "Run effects only at the host boundary. Use it.effect in tests."
    ),
    "no-global-time": syntax(
      `MemberExpression[object.name="performance"][property.name="now"],
       MemberExpression[object.name="process"][property.name="hrtime"]`,
      "Use Clock.monotonicTimeNanos for elapsed time."
    ),
    "require-disable-reason": {
      create: (context) => {
        const Program = () => {
          const invalid = Array.filter(context.sourceCode.getAllComments(), (comment) => {
            const text = String.trim(comment.value)

            return (
              /^@effect-diagnostics.*:off\b/.test(text) ||
              (directive.test(text) && (!explained.test(text) || /require-disable-reason/.test(text)))
            )
          })

          Array.forEach(invalid, (comment) =>
            context.report({
              loc: comment.loc,
              message: "Use disable-next-line for one rule followed by -- and a reason."
            })
          )
        }

        return { Program }
      }
    }
  }
})
