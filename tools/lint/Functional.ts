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
            ((parent.source.value === "effect" || parent.source.value === "effect/http") &&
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

const effectNamespace = (context: Context, node: ESTree.Node, modules: RegExp) =>
  effectImport(context, node, modules) ||
  (node.type === "MemberExpression" && modules.test(memberName(node)) && effectImport(context, node.object))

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

const unwrap = (node: ESTree.Node): ESTree.Node =>
  Match.value(node).pipe(
    Match.when(
      {
        type: Match.is(
          "TSAsExpression",
          "TSSatisfiesExpression",
          "TSNonNullExpression",
          "TSTypeAssertion",
          "ChainExpression",
          "ParenthesizedExpression"
        )
      },
      ({ expression }) => unwrap(expression)
    ),
    Match.orElse((value) => value)
  )

const tagAccess = (node: ESTree.Node) => {
  const value = unwrap(node)

  return value.type === "MemberExpression" && memberName(value) === "_tag"
}

const noManualTagComparison = defineRule({
  create(context) {
    const compare = (node: ESTree.BinaryExpression) =>
      Boolean.match(tagAccess(node.left) || tagAccess(node.right), {
        onTrue: () =>
          context.report({
            node,
            message: "Use Match.tag, a variant predicate such as $is, or catchTags for typed failures."
          }),
        onFalse: () => undefined
      })

    return { "BinaryExpression[operator=/^(===|!==|==|!=)$/]": compare }
  }
})

const tagKey = ({ key, computed }: ESTree.ObjectProperty | ESTree.TSPropertySignature) =>
  (!computed && key.type === "Identifier" && key.name === "_tag") ||
  (key.type === "Literal" && key.value === "_tag")

// A callback returning data inside a matcher still constructs a value. Follow only
// containers and one local binding whose reads are all patterns.
const pattern = (context: Context, node: ESTree.Node, followBinding = true): boolean => {
  const parent = node.parent

  return Match.value(parent).pipe(
    Match.when(
      {
        type: Match.is(
          "ObjectExpression",
          "Property",
          "ArrayExpression",
          "TSAsExpression",
          "TSSatisfiesExpression",
          "ParenthesizedExpression"
        )
      },
      (container) => pattern(context, container, followBinding)
    ),
    Match.when({ type: "VariableDeclarator", id: { type: "Identifier" } }, (declaration) => {
      const reads = Array.filter(
        context.sourceCode.getDeclaredVariables(declaration)[0]?.references ?? [],
        (ref) => ref.isRead()
      )

      return (
        followBinding &&
        declaration.parent.type === "VariableDeclaration" &&
        declaration.parent.kind === "const" &&
        declaration.parent.parent.type !== "ExportNamedDeclaration" &&
        reads.length > 0 &&
        Array.every(reads, (ref) => pattern(context, ref.identifier, false))
      )
    }),
    Match.when(
      { type: "CallExpression" },
      ({ callee, arguments: args }) =>
        callee.type === "MemberExpression" &&
        (/^(toMatchObject|toEqual|toStrictEqual|toContainEqual|objectContaining)$/.test(memberName(callee)) ||
          (/^(when|whenOr|whenAnd|not)$/.test(memberName(callee)) &&
            args[args.length - 1] !== node &&
            effectNamespace(context, callee.object, /^Match$/)))
    ),
    Match.orElse(() => false)
  )
}

const noManualTagConstruction = defineRule({
  create(context) {
    const property = (node: ESTree.ObjectProperty) => {
      const value = tagKey(node) && unwrap(node.value)

      return Boolean.match(
        value &&
          ((value.type === "Literal" && typeof value.value === "string") ||
            value.type === "TemplateLiteral") &&
          !pattern(context, node.parent),
        {
          onTrue: () =>
            context.report({
              node: node.key,
              message: "Construct the variant with Data.taggedEnum, a tagged error or a schema constructor."
            }),
          onFalse: () => undefined
        }
      )
    }

    return { 'ObjectExpression > Property[kind="init"][method=false]': property }
  }
})

const noManualTaggedUnion = defineRule({
  create(context) {
    const TSUnionType = (node: ESTree.TSUnionType) => {
      const variants = Array.filter(node.types, (variant) => variant.type === "TSTypeLiteral")

      const tags = Array.map(variants, (variant) =>
        Array.findFirst(
          variant.members,
          (field): field is ESTree.TSPropertySignature =>
            field.type === "TSPropertySignature" && !field.optional && tagKey(field)
        ).pipe(
          Option.flatMap((field) => {
            const type = field.typeAnnotation?.typeAnnotation

            return Option.liftPredicate(
              type?.type === "TSLiteralType" && type.literal.type === "Literal" && type.literal.value,
              Predicate.isString
            )
          })
        )
      )

      return Boolean.match(new Set(Array.getSomes(tags)).size > 1, {
        onTrue: () =>
          context.report({ node, message: "Define this union with Data.TaggedEnum or Schema.TaggedUnion." }),
        onFalse: () => undefined
      })
    }

    return { TSUnionType }
  }
})

const restrictedEffectMember = (modules: string, names: string, message: string) => {
  const moduleName = new RegExp(`^(${modules})$`)

  return defineRule({
    create(context) {
      const check = (node: ESTree.Node, receiver: ESTree.Expression) =>
        Boolean.match(effectNamespace(context, unwrap(receiver), moduleName), {
          onTrue: () => context.report({ node, message }),
          onFalse: () => undefined
        })

      const member = (node: ESTree.MemberExpression) => check(node, node.object)

      const binding = (node: ESTree.BindingProperty) =>
        Match.value(node.parent.parent).pipe(
          Match.when({ type: "VariableDeclarator", init: Predicate.isNotNullish }, ({ init }) =>
            check(node, init)
          ),
          Match.orElse(() => undefined)
        )

      const imported = (node: Node) => context.report({ node, message })

      return {
        [memberSelector(names)]: member,
        [`VariableDeclarator > ObjectPattern > Property[computed=false][key.name=/^(${names})$/], VariableDeclarator > ObjectPattern > Property[key.value=/^(${names})$/]`]:
          binding,
        [`ImportDeclaration[source.value=/^effect\\/(${String.replaceAll(modules, "/", "\\/")})$/] > ImportSpecifier[imported.name=/^(${names})$/]`]:
          imported
      }
    }
  })
}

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
    "no-manual-tag-comparison": noManualTagComparison,
    "no-manual-tag-construction": noManualTagConstruction,
    "no-manual-tagged-union": noManualTaggedUnion,
    "no-catch-tag": restrictedEffectMember(
      "Effect|Stream|http/HttpClient|HttpClient",
      "catchTag",
      "Use catchTags with a handler per tag. Reuse a named handler across tags."
    ),
    "no-unsafe-get": restrictedEffectMember(
      "Option|Result|Array|HashMap",
      "getOrThrow|getOrThrowWith|getUnsafe",
      "Handle missing values explicitly with Option or Result."
    ),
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
