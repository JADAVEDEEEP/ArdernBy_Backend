// The rest of the shop's everyday changes: sizes, categories, banners, Featured Drops, returns and store
// settings. Same rules as tools.js (which adds these to its list): each one plans a before / after
// from live data, waits for the admin's Yes, and saves through the existing admin API.

const reasons = require("../../utils/reasons");
const { sizeKey } = require("./spoken");
const { photoOf } = require("./cards");

const SETTINGS = {
  store: { storeName: "Store name", contactEmail: "Contact email", contactPhone: "Contact phone", description: "Store description", supportEmail: "Support email", supportPhone: "Support phone", supportHours: "Support hours" },
  brand: { displayName: "Brand name", metaTitle: "Meta title", metaDescription: "Meta description" },
  returns: { enabled: "Accept return requests", windowDays: "Return window (days)" },
  notifications: { newOrders: "New order alerts", lowStock: "Low stock alerts", failedPayments: "Failed payment alerts", cancellations: "Cancellation alerts", lowStockThreshold: "Low stock limit" },
};
const yesNo = (v) => (typeof v === "boolean" ? (v ? "On" : "Off") : v === "" || v === undefined || v === null ? "-" : String(v));
const dateText = (v) => (v ? String(v).slice(0, 10) : "None");

module.exports = ({ enc, list, rupees, same, bad, S, N, B, schema, getProduct, getById, getCategory, productBody, variantsWith }) => {
  const getBanner = (api, id) => getById(api, "/api/admin/banners", "banners", id, "Banner");
  const getDrop = (api, id) => getById(api, "/api/admin/drops", "drops", id, "Drop");
  const getReturn = async (api, id) => (await api.get(`/api/admin/returns/${enc(id)}`)).return;
  const returnTitle = (r) => `return for order ${r.orderNumber || "-"}`;
  const returnRows = (r) => [{ label: "Items", from: list(r.items).map((i) => `${i.name || i.productName || "Item"} x${i.quantity ?? 1}`).join(", ") || "-" }, { label: "Customer's reason", from: r.reasonLabel || "-" }];
  const current = (product) => list(product.variants).map((v) => ({ id: v.id, size: v.size, color: v.color, inventory: Number(v.inventory), sku: v.sku || null }));
  const colours = (product) => [...new Set(list(product.variants).map((v) => v.color))];

  const addSizes = (product, sizes) => {
    const next = current(product);
    const rows = [];
    if (!list(sizes).length) throw bad("No sizes were given.");
    for (const s of sizes) {
      const stock = Number(s.stock);
      if (!Number.isInteger(stock) || stock < 0) throw bad("Stock must be a whole number of 0 or more.");
      const color = s.color || (colours(product).length === 1 ? colours(product)[0] : null);
      if (!color) throw bad(`Which colour? ${product.name} comes in ${colours(product).join(", ") || "no colour yet"}.`);
      if (next.some((v) => sizeKey(v.size) === sizeKey(s.size) && same(v.color, color))) throw bad(`${product.name} already has size ${s.size} in ${color}. Change its stock instead.`);
      next.push({ size: String(s.size).toUpperCase(), color, inventory: stock, sku: null });
      rows.push({ label: `New size ${String(s.size).toUpperCase()} / ${color}`, to: `Stock ${stock}` });
    }
    return { next, rows };
  };
  const removeSizes = (product, sizes) => {
    const all = current(product);
    const gone = [];
    for (const s of list(sizes)) {
      const hits = all.filter((v) => sizeKey(v.size) === sizeKey(s.size) && (!s.color || same(v.color, s.color)));
      if (!hits.length) throw bad(`${product.name} has no size ${s.size}${s.color ? ` in ${s.color}` : ""}.`);
      if (hits.length > 1) throw bad(`Size ${s.size} comes in several colours. Say which colour.`);
      gone.push(hits[0]);
    }
    if (!gone.length) throw bad("No sizes were given.");
    if (gone.length === all.length) throw bad("A product needs at least one size.");
    return { next: all.filter((v) => !gone.includes(v)), gone };
  };
  const sizeList = { type: "array", items: schema({ size: S("Size"), color: S("Colour, needed if the product has several"), stock: N("Stock") }, ["size", "stock"]) };

  const settingOf = (i) => {
    const label = SETTINGS[i.section]?.[i.key];
    if (!label) throw bad("That setting is not available here. Use the Settings page.");
    return label;
  };

  // The result of one inspection, used for every item of the return.
  const inspections = (r, i) =>
    list(r.items).map((item) => ({
      orderItemId: String(item.orderItemId ?? item.order_item_id), result: i.result, refundable: Boolean(i.refundable), restock: i.result === "unused_original",
      ...(i.result === "unused_original" ? {} : { note: i.note || `Checked: ${reasons.label(reasons.INSPECTION_RESULTS, i.result)}` }),
    }));

  return [
    {
      name: "add_sizes", risk: "confirm", description: "Add new sizes (or a new colour) with opening stock to a product.",
      input_schema: schema({ slug: S("Product slug"), sizes: sizeList }, ["slug", "sizes"]),
      plan: async (api, i) => {
        const p = await getProduct(api, i.slug);
        return { title: `Change ${p.name}`, image: photoOf(p), rows: addSizes(p, i.sizes).rows };
      },
      run: async (api, i) => {
        const p = await getProduct(api, i.slug);
        await api.put(`/api/products/${enc(p.id)}`, { ...productBody(p, {}), variants: addSizes(p, i.sizes).next });
        return { added: i.sizes.map((s) => s.size) };
      },
    },
    {
      name: "remove_sizes", risk: "confirm", description: "Remove sizes from a product. A size that was already ordered stays, with stock 0.",
      input_schema: schema({ slug: S("Product slug"), sizes: { type: "array", items: schema({ size: S("Size"), color: S("Colour, needed if the size has several") }, ["size"]) } }, ["slug", "sizes"]),
      plan: async (api, i) => {
        const p = await getProduct(api, i.slug);
        return {
          title: `Change ${p.name}`, image: photoOf(p), note: "A size customers already ordered cannot be removed; its stock becomes 0.",
          rows: removeSizes(p, i.sizes).gone.map((v) => ({ label: `Size ${v.size} / ${v.color}`, from: `Stock ${v.inventory}`, to: "Removed" })),
        };
      },
      run: async (api, i) => {
        const p = await getProduct(api, i.slug);
        const { next, gone } = removeSizes(p, i.sizes);
        const body = productBody(p, {});
        const saved = (await api.put(`/api/products/${enc(p.id)}`, { ...body, variants: next })).product;
        // The shop keeps an ordered size without saying so: take it off sale instead.
        const kept = list(saved?.variants).filter((v) => gone.some((g) => String(g.id) === String(v.id)));
        if (kept.length) {
          await api.put(`/api/products/${enc(p.id)}`, { ...body, variants: current(saved).map((v) => (kept.some((k) => String(k.id) === String(v.id)) ? { ...v, inventory: 0 } : v)) });
        }
        return { removed: gone.length - kept.length, kept_with_no_stock: kept.map((v) => v.size) };
      },
    },
    {
      name: "delete_category", risk: "confirm", description: "Delete an empty category for good.",
      input_schema: schema({ slug: S("Category slug") }, ["slug"]),
      plan: async (api, i) => {
        const c = await getCategory(api, i.slug);
        return { title: `Delete category ${c.name}`, danger: true, confirm: { verb: "delete", name: c.name }, note: "This cannot be undone.", rows: [{ label: "Description", from: c.description || "-" }] };
      },
      run: async (api, i) => {
        const c = await getCategory(api, i.slug);
        await api.del(`/api/categories/${enc(c.slug)}`);
        return { deleted: c.name };
      },
    },
    {
      name: "update_banner", risk: "confirm", description: "Change a homepage banner's title, link, place or dates. New photos are added on the Banners page.",
      input_schema: schema({ id: S("Banner id"), name: S("Title"), link: S("Link, a path such as /shop"), order: N("Place, 0 is first"), start: S("First day, YYYY-MM-DD, or empty"), end: S("Last day, YYYY-MM-DD, or empty") }, ["id"]),
      plan: async (api, i) => {
        const b = await getBanner(api, i.id);
        const rows = [
          i.name !== undefined && { label: "Title", from: b.name || "-", to: i.name }, i.link !== undefined && { label: "Link", from: b.linkUrl || "-", to: i.link || "None" },
          i.order !== undefined && { label: "Place", from: String(b.sortOrder), to: String(i.order) }, i.start !== undefined && { label: "First day", from: dateText(b.startAt), to: dateText(i.start) },
          i.end !== undefined && { label: "Last day", from: dateText(b.endAt), to: dateText(i.end) },
        ].filter(Boolean);
        if (!rows.length) throw bad("Nothing to change was given.");
        return { title: `Change banner ${b.name || b.id}`, image: b.imageUrl, rows };
      },
      run: async (api, i) => {
        const b = await getBanner(api, i.id);
        await api.put(`/api/admin/banners/${enc(b.id)}`, {
          ...(i.name !== undefined ? { name: i.name } : {}), ...(i.link !== undefined ? { linkUrl: i.link } : {}), ...(i.order !== undefined ? { sortOrder: i.order } : {}),
          ...(i.start !== undefined ? { startAt: i.start ? `${i.start}T00:00:00+05:30` : "" } : {}), ...(i.end !== undefined ? { endAt: i.end ? `${i.end}T23:59:59+05:30` : "" } : {}),
        });
        return { changed: b.name };
      },
    },
    {
      name: "delete_banner", risk: "confirm", description: "Delete a homepage banner for good.",
      input_schema: schema({ id: S("Banner id") }, ["id"]),
      plan: async (api, i) => {
        const b = await getBanner(api, i.id);
        return { title: `Delete banner ${b.name || b.id}`, image: b.imageUrl, danger: true, confirm: { verb: "delete", name: b.name || "banner" }, note: "This cannot be undone.", rows: [{ label: "On the homepage", from: b.active ? "Yes" : "No" }] };
      },
      run: async (api, i) => {
        await api.del(`/api/admin/banners/${enc(i.id)}`);
        return { deleted: true };
      },
    },
    {
      name: "update_drop", risk: "confirm", description: "Change a Featured Drop's title, price, MRP or stock per size.",
      input_schema: schema({ id: S("Drop id"), title: S("Drop title"), price: N("Price in rupees"), mrp: N("MRP in rupees"), sizes: sizeList }, ["id"]),
      plan: async (api, i) => {
        const d = await getDrop(api, i.id);
        const mrp = i.mrp ?? (Number(d.mrp) > Number(d.price) ? Number(d.mrp) : i.price);
        if (i.price !== undefined && Number(i.price) > Number(mrp)) throw bad(`Price ${rupees(i.price)} would be higher than MRP ${rupees(mrp)}. Change the MRP too.`);
        const rows = [
          i.title !== undefined && { label: "Title", from: d.drop_title || "-", to: i.title }, i.price !== undefined && { label: "Price", from: rupees(d.price), to: rupees(i.price) },
          i.mrp !== undefined && { label: "MRP", from: rupees(d.mrp), to: rupees(i.mrp) }, ...(i.sizes ? variantsWith(d, i.sizes).rows : []),
        ].filter(Boolean);
        if (!rows.length) throw bad("Nothing to change was given.");
        return { title: `Change drop ${d.drop_title || d.name}`, image: photoOf(d), rows };
      },
      run: async (api, i) => {
        const d = await getDrop(api, i.id);
        await api.put(`/api/admin/drops/${enc(d.id)}`, {
          ...(i.title !== undefined ? { dropTitle: i.title } : {}), ...(i.price !== undefined ? { price: i.price } : {}), ...(i.mrp !== undefined ? { mrp: i.mrp } : {}),
          ...(i.sizes ? { variants: variantsWith(d, i.sizes).next } : {}),
        });
        return { changed: d.drop_title || d.name };
      },
    },
    {
      name: "move_drop", risk: "confirm", description: "Move a Featured Drop to another place in the row. 1 is first.",
      input_schema: schema({ id: S("Drop id"), position: N("New place, 1 is first") }, ["id", "position"]),
      plan: async (api, i) => {
        const drops = list((await api.get("/api/admin/drops")).drops);
        const at = drops.findIndex((d) => same(d.id, i.id));
        if (at < 0) throw bad("Drop was not found.");
        if (!(i.position >= 1 && i.position <= drops.length)) throw bad(`Choose a place from 1 to ${drops.length}.`);
        return { title: `Move drop ${drops[at].drop_title || drops[at].name}`, image: photoOf(drops[at]), rows: [{ label: "Place", from: String(at + 1), to: String(i.position) }] };
      },
      run: async (api, i) => {
        const ids = list((await api.get("/api/admin/drops")).drops).map((d) => d.id);
        const rest = ids.filter((id) => !same(id, i.id));
        rest.splice(i.position - 1, 0, i.id);
        await api.put("/api/admin/drops/order", { ids: rest });
        return { position: i.position };
      },
    },
    {
      name: "delete_drop", risk: "confirm", description: "Delete a Featured Drop for good.",
      input_schema: schema({ id: S("Drop id") }, ["id"]),
      plan: async (api, i) => {
        const d = await getDrop(api, i.id);
        const name = d.drop_title || d.name;
        return { title: `Delete drop ${name}`, image: photoOf(d), danger: true, confirm: { verb: "delete", name }, note: "This cannot be undone.", rows: [{ label: "Price", from: rupees(d.price) }, { label: "Status", from: String(d.drop_status || "-") }] };
      },
      run: async (api, i) => {
        await api.del(`/api/admin/drops/${enc(i.id)}`);
        return { deleted: true };
      },
    },
    {
      name: "receive_return", risk: "confirm", description: "Mark that a returned parcel has arrived. Nothing is restocked or refunded yet.",
      input_schema: schema({ id: S("Return id") }, ["id"]),
      plan: async (api, i) => {
        const r = await getReturn(api, i.id);
        return { title: `Received: ${returnTitle(r)}`, rows: [...returnRows(r), { label: "Status", from: r.status, to: "Received" }] };
      },
      run: async (api, i) => {
        await api.patch(`/api/admin/returns/${enc(i.id)}/receive`, {});
        return { status: "Received" };
      },
    },
    {
      name: "ship_return", risk: "confirm", description: "Record that the customer sent the return, with its tracking number.",
      input_schema: schema({ id: S("Return id"), tracking: S("Tracking number") }, ["id", "tracking"]),
      plan: async (api, i) => {
        const r = await getReturn(api, i.id);
        return { title: `On the way: ${returnTitle(r)}`, rows: [...returnRows(r), { label: "Tracking", from: r.trackingReference || "-", to: i.tracking }] };
      },
      run: async (api, i) => {
        await api.patch(`/api/admin/returns/${enc(i.id)}/shipped`, { trackingReference: i.tracking });
        return { tracking: i.tracking };
      },
    },
    {
      name: "inspect_return", risk: "confirm", description: "Record the inspection of a received return, the same result for every item. Unused items go back in stock. The refund itself is done on the Returns page.",
      input_schema: schema({ id: S("Return id"), result: S("Result", { enum: reasons.codes(reasons.INSPECTION_RESULTS) }), refundable: B("Does the customer get the money back"), note: S("What was found") }, ["id", "result", "refundable"]),
      plan: async (api, i) => {
        const r = await getReturn(api, i.id);
        if (!list(r.items).length) throw bad("This return has no items to inspect.");
        return {
          title: `Inspected: ${returnTitle(r)}`, note: "No refund is sent now. That is done on the Returns page.",
          rows: [...returnRows(r), { label: "Condition", to: reasons.label(reasons.INSPECTION_RESULTS, i.result) }, { label: "Refundable", to: i.refundable ? "Yes" : "No" }, { label: "Back in stock", to: i.result === "unused_original" ? "Yes" : "No" }],
        };
      },
      run: async (api, i) => {
        const r = await getReturn(api, i.id);
        await api.patch(`/api/admin/returns/${enc(i.id)}/inspect`, { inspections: inspections(r, i) });
        return { status: "Inspected" };
      },
    },
    {
      name: "update_setting", risk: "confirm", description: `Change one store setting. Sections and keys: ${Object.entries(SETTINGS).map(([s, keys]) => `${s}: ${Object.keys(keys).join(", ")}`).join("; ")}. Return settings need a Super Admin.`,
      input_schema: schema({ section: S("Section", { enum: Object.keys(SETTINGS) }), key: S("Key"), value: { description: "New value: text, number or true / false" } }, ["section", "key", "value"]),
      plan: async (api, i) => {
        const label = settingOf(i);
        const now = (await api.get("/api/admin/settings")).data?.settings?.[i.section] || {};
        return { title: "Change store settings", rows: [{ label, from: yesNo(now[i.key]), to: yesNo(i.value) }] };
      },
      run: async (api, i) => {
        settingOf(i);
        await api.put(`/api/admin/settings/${enc(i.section)}`, { [i.key]: i.value });
        return { changed: i.key };
      },
    },
  ];
};
module.exports.SETTINGS = SETTINGS;
