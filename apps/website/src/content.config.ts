/// <reference types="astro/client" />
import { docsLoader, i18nLoader } from "@astrojs/starlight/loaders"
import { docsSchema, i18nSchema } from "@astrojs/starlight/schema"
import { defineCollection } from "astro:content"
import * as String from "effect/String"

export const collections = {
  i18n: defineCollection({ loader: i18nLoader(), schema: i18nSchema() }),
  docs: defineCollection({
    loader: docsLoader({
      generateId: (options) => "docs/" + String.replace(options.entry, /\.(md|mdx)$/, "")
    }),
    schema: docsSchema()
  })
}
