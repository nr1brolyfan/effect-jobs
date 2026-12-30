import { definePlugin, defineRule, type Context, type ESTree, type Node } from "@oxlint/plugins"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as String from "effect/String"

const syntax = (selector: string, message: string) =>
  defineRule({
    create: (context) => ({
      [String.replace(selector, /\s+/g, " ")]: (node: Node) => context.report({ node, message })
    })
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

    return {
      [memberSelector(getterNames)](node: ESTree.MemberExpression) {
        check(node, node.object)
      },
      [`VariableDeclarator > ObjectPattern > Property[key.name=/^(${getterNames})$/], VariableDeclarator > ObjectPattern > Property[key.value=/^(${getterNames})$/]`](
        node: ESTree.BindingProperty
      ) {
        Match.value(node.parent.parent).pipe(
          Match.when({ type: "VariableDeclarator", init: Predicate.isNotNullish }, ({ init }) =>
            check(node, init)
          ),
          Match.orElse(() => undefined)
        )
      },
      [`ImportDeclaration[source.value=/^effect\\/(Option|Result|Array|HashMap)$/] > ImportSpecifier[imported.name=/^(${getterNames})$/]`](
        node: Node
      ) {
        context.report({ node, message: getterMessage })
      }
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
    create: (context) => ({
      [memberSelector(names, "CallExpression > ")](node: ESTree.MemberExpression) {
        Boolean.match(
          node.parent.type === "CallExpression" &&
            node.parent.callee === node &&
            !effectImport(context, node.object),
          {
            onTrue: () => context.report({ node, message }),
            onFalse: () => undefined
          }
        )
      }
    })
  })

const directive = /^(?:oxlint|eslint)-(?:disable|enable)\b/
const explained = /^(?:oxlint|eslint)-disable-next-line\s+[\w@/-]+\s+--\s+\S[^\n]*\p{L}[^\n]*$/u

export default definePlugin({
  meta: { name: "effect-jobs" },
  rules: {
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
      create: (context) => ({
        Program() {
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
      })
    }
  }
})
