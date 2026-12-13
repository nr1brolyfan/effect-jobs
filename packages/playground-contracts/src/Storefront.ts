import { Schema } from "effect"

// Public, fictional order directory. Keep the references stable: jobs, documents
// and redrives all point at the same purchase, even after a traffic rotation.
const purchase = <const A extends string, const T extends string, const O extends string>(
  actor: A,
  tenant: T,
  order: O,
  item: string,
  total: string
) => ({ identity: { actor, tenant, order }, item, total }) as const

export const purchases = [
  purchase("cus_8DR2K6", "northline-supply", "ORD-10482", "Trail Pack 24L", "€89.00"),
  purchase("cus_F7N4V9", "folio-press", "ORD-10513", "Linen Sketchbook", "£24.50"),
  purchase("cus_3HT6P2", "juniper-home", "ORD-10547", "Stoneware Set", "$68.00"),
  purchase("cus_G2D8Y4", "ember-roasters", "ORD-10576", "Sierra Blend · 1 kg", "$36.00"),
  purchase("cus_5BA3W7", "rivet-cycles", "ORD-10601", "Commuter Lights", "€54.90"),
  purchase("cus_T9L4X6", "northline-supply", "ORD-10625", "Rain Shell", "€129.00"),
  purchase("cus_2WM5H8", "juniper-home", "ORD-10658", "Oak Wall Shelf", "$119.00"),
  purchase("cus_C6K8F3", "folio-press", "ORD-10684", "Studio Planner", "£32.00"),
  purchase("cus_7PN5J2", "ember-roasters", "ORD-10719", "Glass Dripper", "$28.50"),
  purchase("cus_M4R9B7", "rivet-cycles", "ORD-10732", "Frame Bag", "€46.00"),
  purchase("cus_9AX2S5", "folio-press", "ORD-10764", "Pocket Journal Duo", "£18.00"),
  purchase("cus_3HT6P2", "juniper-home", "ORD-10793", "Linen Table Runner", "$42.00"),
  purchase("cus_Q5V9G3", "northline-supply", "ORD-10817", "Summit Poles", "€72.00"),
  purchase("cus_R3C6Z8", "rivet-cycles", "ORD-10846", "City Helmet", "€84.95"),
  purchase("cus_K8H3T4", "ember-roasters", "ORD-10868", "Hand Grinder", "$98.00"),
  purchase("cus_V6Q7D2", "juniper-home", "ORD-10891", "Amber Desk Lamp", "$145.00"),
  purchase("cus_F7N4V9", "folio-press", "ORD-10924", "Brass Bookmark", "£12.50"),
  purchase("cus_L5Y2N7", "northline-supply", "ORD-10936", "Flask 750 ml", "€32.90"),
  purchase("cus_X4S7M9", "ember-roasters", "ORD-10952", "Espresso Trio", "$45.00"),
  purchase("cus_8DR2K6", "northline-supply", "ORD-10983", "Merino Trail Socks", "€22.00"),
  purchase("cus_D9J6W3", "folio-press", "ORD-11004", "Field Notes Set", "£21.00"),
  purchase("cus_6ZR3F5", "juniper-home", "ORD-11038", "Walnut Serving Board", "$59.00"),
  purchase("cus_4HT8K6", "rivet-cycles", "ORD-11065", "Floor Pump", "€49.90")
] as const

// Original v1 artifacts remain valid, but the planner only selects current purchases.
export const Customer = Schema.Literals(["demo-customer", ...new Set(purchases.map((p) => p.identity.actor))])
export const Store = Schema.Literals([
  "demo-tenant-a",
  "demo-tenant-b",
  ...new Set(purchases.map((p) => p.identity.tenant))
])
export type Order = typeof Order.Type
export const Order = Schema.Literals([
  "demo-order-a",
  "demo-order-b",
  ...purchases.map((p) => p.identity.order)
])
