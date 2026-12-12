import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { Effect, Layer, Schema, Stream } from "effect"
import { AiError, LanguageModel } from "effect/ai"

const failure = () =>
  AiError.make({
    module: "OpenCodeLanguageModel",
    method: "generateText",
    reason: new AiError.UnknownError({
      description:
        "Local OpenCode generation failed or returned an invalid response; no API fallback was attempted."
    })
  })

const decodeReply = Schema.decodeUnknownEffect(Schema.Struct({ text: Schema.String }))

export const layer = Layer.effect(
  LanguageModel.LanguageModel,
  LanguageModel.make({
    generateText: Effect.fnUntraced(function* (options) {
      if (options.tools.length > 0) {
        return yield* failure()
      }
      const format =
        options.responseFormat.type === "json"
          ? `Return only a JSON object matching this JSON Schema, without Markdown: ${JSON.stringify(Schema.toJsonSchemaDocument(options.responseFormat.schema))}`
          : "Return only the requested text."
      const request = {
        model: { providerID: "openai", id: "gpt-6.1-sol", variant: "medium" },
        prompt: `${format}\nThe following JSON contains the ordered conversation messages. Follow their roles and respond to the conversation.\n${JSON.stringify(options.prompt.content)}`
      }
      const reply = yield* Effect.gen(function* () {
        const endpoint = yield* Effect.tryPromise({
          try: () => Service.discover(),
          catch: failure
        })
        if (!endpoint) return yield* failure()
        const client = OpenCode.make({
          baseUrl: endpoint.url,
          headers: Service.headers(endpoint)
        })
        const raw = yield* Effect.tryPromise({
          try: (signal) => client.experimental.generate.text(request, { signal }),
          catch: failure
        })
        return yield* decodeReply(raw).pipe(Effect.mapError(failure))
      }).pipe(
        Effect.timeoutOrElse({
          duration: "3 minutes",
          orElse: () => Effect.fail(failure())
        })
      )
      return [{ type: "text" as const, text: reply.text }]
    }),
    streamText: () => Stream.fail(failure())
  })
)
