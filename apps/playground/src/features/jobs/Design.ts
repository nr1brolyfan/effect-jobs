import * as Catalogs from "@effect-jobs/playground-contracts/ScenarioCatalogs"
import type { IconName } from "../../ui/Primitives.js"

const icons = new Map<string, IconName>([
  [Catalogs.WelcomeEmail.catalog.name, "mail"],
  [Catalogs.ImageProcessing.catalog.name, "image"],
  [Catalogs.WebhookDelivery.catalog.name, "webhook"],
  [Catalogs.PrivateDataExport.catalog.name, "upload"],
  [Catalogs.SyntheticDocumentExport.catalog.name, "upload"],
  [Catalogs.CatalogSync.catalog.name, "layers"],
  [Catalogs.SimulatedPayment.catalog.name, "shield"]
])

export const jobIcon = (name: string) => icons.get(name) ?? "terminal"

const names = new Map<string, string>([
  [Catalogs.SyntheticDocumentExport.catalog.name, "Invoice Export"],
  [Catalogs.SimulatedPayment.catalog.name, "Payment Processing"]
])

const queues = new Map<string, string>([
  [Catalogs.WelcomeEmail.catalog.queue, "Communications"],
  [Catalogs.ImageProcessing.catalog.queue, "Media"],
  [Catalogs.CatalogSync.catalog.queue, "Commerce"],
  [Catalogs.PrivateDataExport.catalog.queue, "Documents"]
])

export const queueName = (queue: string) => queues.get(queue) ?? queue
export const jobName = (name: string) =>
  names.get(name) ??
  name
    .split(".")
    .at(-1)
    ?.replaceAll(/[-_]/g, " ")
    .replaceAll(/\b[a-z]/g, (letter) => letter.toUpperCase()) ??
  name
