"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import { useFieldArray, useFormContext } from "react-hook-form";
import { Trash2, Plus, X } from "lucide-react";
import type { ProductInput, VariantInput } from "@/lib/validators/product";
import { VARIANT_TYPE_PRESETS, OTHER_VARIANT_TYPE } from "@/lib/constants/variant-types";
import { getProductCategoryKind } from "@/lib/constants/product-category-kind";
import type { StagedImage } from "./staged-image-picker";
import { VariantImageSlot } from "./variant-image-slot";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";

type CategoryOption = { id: string; name: string; slug: string; parentId: string | null };

/**
 * "Has variants?" toggle -> a variant configurator whose SHAPE depends on
 * the product's category (see lib/constants/product-category-kind.ts):
 *
 *   BAG              -> color only (ColorOnlyVariants)
 *   SHOE_OR_SLIPPER  -> color and/or size, combinations auto-generated
 *                       (ColorSizeVariantBuilder)
 *   GENERIC          -> the original free-text variant-type picker, for
 *                       anything outside the three launch categories
 *
 * All three modes write into the same `variants` field array and the same
 * `variantType` string field. As of Phase 9, `ProductVariant` also has
 * structured `color`/`size` columns (prisma/schema.prisma) alongside the
 * display string `value` — ColorSizeVariantBuilder below sets `color`/
 * `size` directly on each row when it builds a combination, rather than
 * the server having to re-derive them by parsing "Yellow / 7" back apart.
 * ColorOnlyVariants and GenericVariantBuilder don't set color/size
 * themselves — for those, the server infers color-only/size-only from
 * the product's variantType ("Colour" / "Size") being a direct mapping of
 * the single `value`, not string parsing (see lib/actions/products.ts's
 * deriveVariantColorSize). Still deliberately NOT a generalized
 * variant-option engine — just these two extra columns.
 *
 * UI correction: ColorSizeVariantBuilder's generated-combinations list
 * renders each row through ColorSizeCombinationRow (below ChipInput in
 * this file), which shows Color/Size/SKU/Stock as their own labeled
 * fields — `value` ("Yellow / 16") is no longer the admin-facing
 * representation there, just the server-derived string still saved
 * alongside color/size for display/back-compat elsewhere (order history,
 * reports, the public API's `value` field).
 */
export function VariantsSection({
  productId,
  categories,
  stagedVariantImages,
  onStageVariantImage,
}: {
  productId?: string;
  categories: CategoryOption[];
  // Keyed by COLOUR (never by the full "Colour / Size" combination — see
  // the top comment on VariantImageSlot for why). Only meaningful for a
  // brand-new product; lifted up to product-form.tsx since it needs this
  // map after creation succeeds to upload each staged photo to every
  // real variant ID sharing that colour.
  stagedVariantImages: Record<string, StagedImage>;
  onStageVariantImage: (color: string, file: File) => void;
}) {
  const {
    control,
    watch,
    setValue,
    register,
    formState: { errors },
  } = useFormContext<ProductInput>();

  const hasVariants = watch("hasVariants");
  const categoryIds = watch("categoryIds") ?? [];
  const variants = watch("variants");
  const { fields, append, remove, replace } = useFieldArray({ control, name: "variants" });

  const [confirmDisable, setConfirmDisable] = useState(false);

  const kind = useMemo(
    () => getProductCategoryKind(categories, categoryIds),
    [categories, categoryIds]
  );

  function applyToggle(next: boolean) {
    setValue("hasVariants", next);
    if (!next) {
      setValue("variantType", null);
      setValue("variants", []);
    }
  }

  // Removing rows one at a time (not via the toggle) down to zero should
  // automatically fall back to "no variants." Tracked via a ref of the
  // PREVIOUS fields.length rather than just "is it 0 right now" — the
  // naive version of this effect fired the instant the checkbox was
  // first checked (fields.length is always 0 before any variant row has
  // been added yet), immediately flipping hasVariants back to false and
  // making the checkbox appear unresponsive/unclickable. Only reverts
  // when the count actually transitions from >0 down to 0 — i.e. the
  // admin had at least one variant and removed the last one — never on
  // the initial "just turned variants on" state.
  const prevFieldsLengthRef = useRef(fields.length);
  useEffect(() => {
    const prevLength = prevFieldsLengthRef.current;
    if (hasVariants && prevLength > 0 && fields.length === 0) {
      setValue("hasVariants", false);
      setValue("variantType", null);
    }
    prevFieldsLengthRef.current = fields.length;
  }, [hasVariants, fields.length, setValue]);

  function handleToggleVariants(next: boolean) {
    if (!next) {
      // Only prompt when at least one variant here is a REAL, already-
      // saved row (has a database id from defaultValues) — brand-new,
      // never-saved variant rows can just be cleared silently, there's
      // nothing in the database to lose yet.
      const hasPersistedVariants = (variants ?? []).some((v) => !!v.id);
      if (hasPersistedVariants) {
        setConfirmDisable(true);
        return; // leave the checkbox as-is until the admin decides
      }
    }
    applyToggle(next);
  }

  const persistedVariantCount = (variants ?? []).filter((v) => !!v.id).length;

  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <h3 className="font-body text-sm font-medium text-ink">Variants</h3>
        <label className="flex items-center gap-2 font-body text-sm text-ink/70">
          <input
            type="checkbox"
            checked={!!hasVariants}
            onChange={(e) => handleToggleVariants(e.target.checked)}
          />
          This product has variants
        </label>
      </div>

      {!hasVariants && (
        <div className="space-y-3">
          <p className="text-xs text-ink/40 font-body">
            Off — this product uses one stock count and one set of product images for the
            whole item.
          </p>
          {!productId ? (
            <div>
              <label className="font-body text-sm text-ink/70">Initial Stock</label>
              <input
                type="number"
                {...register("initialStock")}
                className="w-full mt-1 rounded-xl border border-cream px-3 py-2 font-body max-w-[200px]"
              />
            </div>
          ) : (
            <p className="text-xs text-ink/50 font-body">
              Stock is managed from the{" "}
              <a href={`/admin/inventory#product-${productId}`} className="text-gold underline">
                Inventory page
              </a>
              , not here.
            </p>
          )}
        </div>
      )}

      {hasVariants && errors.hasVariants && (
        <p className="text-xs text-red-600 mb-2">{errors.hasVariants.message as string}</p>
      )}
      {hasVariants && errors.variants && typeof errors.variants.message === "string" && (
        <p className="text-xs text-red-600 mb-2">{errors.variants.message}</p>
      )}
      {hasVariants && errors.variants && Array.isArray(errors.variants) && errors.variants.some((e) => e) && (
        <p className="text-xs text-red-600 mb-2">
          Every variant needs a name — check the ones outlined in red below.
        </p>
      )}

      {hasVariants && kind === "BAG" && (
        <ColorOnlyVariants
          productId={productId}
          fields={fields}
          variants={variants}
          append={append}
          remove={remove}
          setVariantType={(t) => setValue("variantType", t)}
          stagedVariantImages={stagedVariantImages}
          onStageVariantImage={onStageVariantImage}
        />
      )}

      {hasVariants && kind === "SHOE_OR_SLIPPER" && (
        <ColorSizeVariantBuilder
          productId={productId}
          variants={variants}
          replace={replace}
          setVariantType={(t) => setValue("variantType", t)}
          stagedVariantImages={stagedVariantImages}
          onStageVariantImage={onStageVariantImage}
        />
      )}

      {hasVariants && kind === "GENERIC" && (
        <GenericVariantBuilder
          productId={productId}
          fields={fields}
          variants={variants}
          append={append}
          remove={remove}
          stagedVariantImages={stagedVariantImages}
          onStageVariantImage={onStageVariantImage}
        />
      )}

      <ConfirmDialog
        open={confirmDisable}
        title="Archive all variants?"
        description={`This product has ${persistedVariantCount} saved variant${persistedVariantCount === 1 ? "" : "s"}. Turning off "Has Variants" will archive ${persistedVariantCount === 1 ? "it" : "all of them"} — they'll disappear from this product and the storefront, but their stock history is kept for reporting. The product will start at 0 stock afterward — adjust it from the Inventory page once saved.`}
        confirmLabel="Archive Variants"
        danger
        onConfirm={() => {
          setConfirmDisable(false);
          applyToggle(false);
        }}
        onCancel={() => setConfirmDisable(false)}
      />
    </div>
  );
}

// ============================================================
// BAG MODE — color only
// ============================================================

function ColorOnlyVariants({
  productId,
  fields,
  variants,
  append,
  remove,
  setVariantType,
  stagedVariantImages,
  onStageVariantImage,
}: {
  productId?: string;
  fields: ReturnType<typeof useFieldArray<ProductInput, "variants">>["fields"];
  variants: VariantInput[] | undefined;
  append: ReturnType<typeof useFieldArray<ProductInput, "variants">>["append"];
  remove: ReturnType<typeof useFieldArray<ProductInput, "variants">>["remove"];
  setVariantType: (t: string) => void;
  stagedVariantImages: Record<string, StagedImage>;
  onStageVariantImage: (color: string, file: File) => void;
}) {
  // Bag variants are always "Colour" — set once, no picker shown, so the
  // admin never has to think about variant TYPE, only the color values.
  useEffect(() => {
    setVariantType("Colour");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="space-y-3">
      <p className="text-xs text-ink/50 font-body bg-champagne/20 border border-gold/20 rounded-xl px-3 py-2">
        Stock will be managed per color below — the product no longer has one combined stock
        count.
      </p>

      <div className="flex items-center justify-between mb-2">
        <label className="font-body text-sm text-ink/70">Colors</label>
        <button
          type="button"
          onClick={() => append({ value: "", sku: "", stock: 0, status: "ACTIVE" })}
          className="text-xs text-gold flex items-center gap-1"
        >
          <Plus size={14} /> Add Color
        </button>
      </div>

      {fields.length === 0 && (
        <p className="text-xs text-ink/40 font-body mb-2">
          No colors yet — add at least one (e.g. &quot;Yellow&quot;, &quot;Black&quot;, &quot;Brown&quot;).
        </p>
      )}

      <div className="space-y-3">
        {fields.map((field, index) => {
          const color = variants?.[index]?.value ?? "";
          return (
            <VariantRow
              key={field.id}
              index={index}
              valuePlaceholder="Color (e.g. Black)"
              onRemove={() => remove(index)}
              imageSlot={
                <VariantImageSlot
                  label="Photo"
                  productId={productId}
                  variantIds={variants?.[index]?.id ? [variants[index].id!] : []}
                  existingImageUrl={variants?.[index]?.imageUrl}
                  stagedImage={color ? stagedVariantImages[color] : undefined}
                  onStage={(file) => color && onStageVariantImage(color, file)}
                />
              }
            />
          );
        })}
      </div>
    </div>
  );
}

// ============================================================
// SHOE / SLIPPER MODE — color and/or size, combinations generated
// ============================================================

function ColorSizeVariantBuilder({
  productId,
  variants,
  replace,
  setVariantType,
  stagedVariantImages,
  onStageVariantImage,
}: {
  productId?: string;
  variants: VariantInput[] | undefined;
  replace: ReturnType<typeof useFieldArray<ProductInput, "variants">>["replace"];
  setVariantType: (t: string) => void;
  stagedVariantImages: Record<string, StagedImage>;
  onStageVariantImage: (color: string, file: File) => void;
}) {
  const [useColor, setUseColor] = useState(true);
  const [useSize, setUseSize] = useState(true);
  const [colors, setColors] = useState<string[]>([]);
  const [sizes, setSizes] = useState<string[]>([]);
  const [colorDraft, setColorDraft] = useState("");
  const [sizeDraft, setSizeDraft] = useState("");
  const [seeded, setSeeded] = useState(false);
  // Tracks combinations the admin deliberately removed, so regenerating
  // (e.g. after adding a new colour) never silently resurrects one they
  // took out — the actual fix for "the system should NOT force every
  // theoretical combination if some combinations do not exist" (§4).
  // Without this, generateCombinations() would always rebuild the FULL
  // colour×size cross-product every time it runs, undoing any earlier
  // removal the moment the admin touched the colour/size lists again.
  // Keyed by `value` (still a fine UI-only key); stores that removed
  // combo's structured color/size so "Add back" (below) can restore it
  // without re-deriving anything.
  const [excludedCombos, setExcludedCombos] = useState<Map<string, { color: string | null; size: string | null }>>(
    new Map()
  );

  // On first load of an existing product, reconstruct the color/size chip
  // lists. Phase 9: prefer each row's structured `color`/`size` columns
  // directly — no parsing needed, since that's exactly what they're for.
  // Legacy fallback (pre-Phase-9 data that hasn't been through the
  // backfill yet) parses the combined `value` string as a best-effort UI
  // seed only — it never determines transactional identity, and the save
  // path always persists via `color`/`size` going forward regardless of
  // which branch seeded the chips.
  useEffect(() => {
    if (seeded) return;
    const existing = (variants ?? []).filter((v) => v.value);
    if (existing.length === 0) {
      setSeeded(true);
      return;
    }
    const colorSet = new Set<string>();
    const sizeSet = new Set<string>();
    const hasStructuredData = existing.some((v) => v.color || v.size);

    if (hasStructuredData) {
      for (const v of existing) {
        if (v.color) colorSet.add(v.color);
        if (v.size) sizeSet.add(v.size);
      }
      setUseColor(existing.some((v) => v.color));
      setUseSize(existing.some((v) => v.size));
      setColors(Array.from(colorSet));
      setSizes(Array.from(sizeSet));
    } else {
      let anyCombo = false;
      for (const v of existing) {
        if (v.value.includes(" / ")) {
          anyCombo = true;
          const [c, s] = v.value.split(" / ").map((p) => p.trim());
          if (c) colorSet.add(c);
          if (s) sizeSet.add(s);
        }
      }
      if (anyCombo) {
        setUseColor(true);
        setUseSize(true);
        setColors(Array.from(colorSet));
        setSizes(Array.from(sizeSet));
      } else {
        // Single-axis existing data — treat every existing value as a
        // color by default (the common case); the admin can switch to
        // Size if that's what these actually were.
        setUseColor(true);
        setUseSize(false);
        setColors(existing.map((v) => v.value));
      }
    }
    setSeeded(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seeded]);

  function addChip(list: "color" | "size", raw: string) {
    const value = raw.trim();
    if (!value) return;
    if (list === "color") {
      if (!colors.includes(value)) setColors([...colors, value]);
      setColorDraft("");
    } else {
      if (!sizes.includes(value)) setSizes([...sizes, value]);
      setSizeDraft("");
    }
  }

  function removeChip(list: "color" | "size", value: string) {
    if (list === "color") setColors(colors.filter((c) => c !== value));
    else setSizes(sizes.filter((s) => s !== value));
  }

  // Existing (already-saved, has an id) rows are matched back in by
  // value string so regenerating doesn't lose their id/sku/stock/image —
  // only brand-new combinations start at 0 stock, and combinations no
  // longer selected are dropped from the array (which the existing
  // create/update diff logic in lib/actions/products.ts then archives,
  // same as manually removing a row). Each combo carries its own
  // structured color/size straight from the chip lists — never
  // reconstructed later by parsing the joined `value` string.
  function generateCombinations() {
    const existingByValue = new Map((variants ?? []).map((v) => [v.value, v]));
    let combos: { value: string; color: string | null; size: string | null }[] = [];

    if (useColor && useSize && colors.length > 0 && sizes.length > 0) {
      for (const c of colors)
        for (const s of sizes) combos.push({ value: `${c} / ${s}`, color: c, size: s });
    } else if (useColor && colors.length > 0) {
      combos = colors.map((c) => ({ value: c, color: c, size: null }));
    } else if (useSize && sizes.length > 0) {
      combos = sizes.map((s) => ({ value: s, color: null, size: s }));
    }

    // Never re-include a combination the admin explicitly removed — see
    // the excludedCombos state declaration above for why this matters.
    combos = combos.filter((combo) => !excludedCombos.has(combo.value));

    const nextVariants: VariantInput[] = combos.map((combo) => {
      const existing = existingByValue.get(combo.value);
      return existing
        ? { ...existing, color: combo.color, size: combo.size }
        : { value: combo.value, color: combo.color, size: combo.size, sku: "", stock: 0, status: "ACTIVE" as const };
    });

    setVariantType(useColor && useSize ? "Colour + Size" : useColor ? "Colour" : "Size");
    replace(nextVariants);
  }

  const canGenerate = (useColor && colors.length > 0) || (useSize && sizes.length > 0);

  return (
    <div className="space-y-4">
      <p className="text-xs text-ink/50 font-body bg-champagne/20 border border-gold/20 rounded-xl px-3 py-2">
        Stock will be managed per combination below — the product no longer has one combined
        stock count.
      </p>

      <div>
        <label className="font-body text-sm text-ink/70 block mb-2">Variant options</label>
        <div className="flex gap-4">
          <label className="flex items-center gap-2 font-body text-sm">
            <input
              type="checkbox"
              checked={useColor}
              onChange={(e) => setUseColor(e.target.checked)}
            />
            Color
          </label>
          <label className="flex items-center gap-2 font-body text-sm">
            <input
              type="checkbox"
              checked={useSize}
              onChange={(e) => setUseSize(e.target.checked)}
            />
            Size
          </label>
        </div>
        {!useColor && !useSize && (
          <p className="text-xs text-red-600 font-body mt-1">Select Color, Size, or both.</p>
        )}
      </div>

      {useColor && (
        <ChipInput
          label="Colors"
          placeholder="Type a color and press Enter — e.g. Yellow"
          values={colors}
          draft={colorDraft}
          onDraftChange={setColorDraft}
          onAdd={(v) => addChip("color", v)}
          onRemove={(v) => removeChip("color", v)}
        />
      )}

      {useSize && (
        <ChipInput
          label="Sizes"
          placeholder="Type a size and press Enter — e.g. 7"
          values={sizes}
          draft={sizeDraft}
          onDraftChange={setSizeDraft}
          onAdd={(v) => addChip("size", v)}
          onRemove={(v) => removeChip("size", v)}
        />
      )}

      {/* Choose the exact size availability for each color (and see each size's colors by column). */}
      {useColor && useSize && colors.length > 0 && sizes.length > 0 && (
        <div className="space-y-2 rounded-xl border border-cream p-3">
          <div>
            <label className="font-body text-sm text-ink/70">Available sizes by color</label>
            <p className="text-[11px] text-ink/40 font-body mt-1">
              Tick only the combinations you actually stock. Each color can have different sizes.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm font-body">
              <thead>
                <tr>
                  <th className="text-left py-2 pr-3 text-ink/60 font-medium">Color</th>
                  {sizes.map((size) => <th key={size} className="px-2 py-2 text-center text-ink/60 font-medium">{size}</th>)}
                </tr>
              </thead>
              <tbody>
                {colors.map((color) => (
                  <tr key={color} className="border-t border-cream">
                    <td className="py-2 pr-3 text-ink">{color}</td>
                    {sizes.map((size) => {
                      const comboValue = `${color} / ${size}`;
                      return (
                        <td key={size} className="px-2 py-2 text-center">
                          <input
                            type="checkbox"
                            aria-label={`${color}, size ${size}`}
                            checked={!excludedCombos.has(comboValue)}
                            onChange={(e) => setExcludedCombos((prev) => {
                              const next = new Map(prev);
                              if (e.target.checked) next.delete(comboValue);
                              else next.set(comboValue, { color, size });
                              return next;
                            })}
                            className="h-4 w-4 accent-amber-600"
                          />
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* One photo PER COLOUR, not per combination — "Yellow" gets one
          photo shared across every size that colour comes in (Yellow/7,
          Yellow/8, ...), never a separate photo per size. In edit mode,
          selecting a photo here uploads it to every real variant ID
          currently sharing that colour (see VariantImageSlot's top
          comment for how, given the schema's one-image-per-variant
          constraint). */}
      {useColor && colors.length > 0 && (
        <div className="space-y-2 pt-1">
          <label className="font-body text-sm text-ink/70">Color Photos</label>
          <p className="text-[11px] text-ink/40 font-body -mt-1">
            One photo per colour — it's used for every size that colour comes in.
          </p>
          <div className="grid sm:grid-cols-2 gap-3">
            {colors.map((color) => {
              // Structured `color` field is the primary match now; the
              // `value`-based check only still applies to a legacy row
              // that predates the backfill (defensive, not the normal
              // path — every row generated by this builder now carries
              // `color` directly).
              const matchesColor = (v: VariantInput) =>
                v.color === color || (!v.color && (v.value === color || v.value.startsWith(`${color} / `)));
              const variantIdsForColor = (variants ?? [])
                .filter(matchesColor)
                .map((v) => v.id)
                .filter((id): id is string => !!id);
              const existingForColor = (variants ?? []).find(matchesColor);
              return (
                <VariantImageSlot
                  key={color}
                  label={color}
                  productId={productId}
                  variantIds={variantIdsForColor}
                  existingImageUrl={existingForColor?.imageUrl}
                  stagedImage={stagedVariantImages[color]}
                  onStage={(file) => onStageVariantImage(color, file)}
                />
              );
            })}
          </div>
        </div>
      )}

      <button
        type="button"
        onClick={generateCombinations}
        disabled={!canGenerate}
        className="rounded-xl bg-gold text-white font-body text-sm px-4 py-2 disabled:opacity-40"
      >
        {useColor && useSize
          ? "Generate Combinations"
          : "Apply " + (useColor ? "Colors" : "Sizes")}
      </button>

      {(variants ?? []).length > 0 && (
        <div className="space-y-3 pt-2">
          <label className="font-body text-sm text-ink/70">
            {useColor && useSize ? "Color / Size Combinations" : useColor ? "Colors" : "Sizes"}{" "}
            <span className="text-ink/40">— set stock for each</span>
          </label>
          {(variants ?? []).map((v, index) => (
            <ColorSizeCombinationRow
              key={v.id ?? v.value}
              v={v}
              index={index}
              showColor={useColor}
              showSize={useSize}
              onRemove={() => {
                // Marks this exact combination as deliberately excluded
                // (see excludedCombos above) BEFORE dropping it from the
                // array — so clicking "Generate Combinations" again,
                // e.g. after adding one more colour, won't bring it back.
                // Stores its color/size too, so "Add back" can restore it
                // without re-deriving anything.
                setExcludedCombos((prev) =>
                  new Map(prev).set(v.value, { color: v.color ?? null, size: v.size ?? null })
                );
                const next = (variants ?? []).filter((_, i) => i !== index);
                replace(next);
              }}
            />
          ))}
        </div>
      )}

      {excludedCombos.size > 0 && (
        <div className="pt-1">
          <p className="font-body text-xs text-ink/40 mb-1.5">
            Removed — won't be included when you generate combinations again:
          </p>
          <div className="flex flex-wrap gap-2">
            {Array.from(excludedCombos.entries()).map(([value, meta]) => (
              <button
                key={value}
                type="button"
                onClick={() => {
                  // Restore: un-exclude and add it straight back into the
                  // combo list at 0 stock, without requiring a full
                  // regenerate (which could also pull in other, unrelated
                  // new combinations the admin isn't ready for yet).
                  setExcludedCombos((prev) => {
                    const next = new Map(prev);
                    next.delete(value);
                    return next;
                  });
                  replace([
                    ...(variants ?? []),
                    { value, color: meta.color, size: meta.size, sku: "", stock: 0, status: "ACTIVE" as const },
                  ]);
                }}
                className="flex items-center gap-1.5 bg-cream/60 text-ink/60 text-xs font-body px-2.5 py-1 rounded-full hover:bg-cream"
              >
                {value} <span className="text-gold">+ Add back</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// Structured Color x Size combination row (Phase 9 UI correction).
//
// The Colour+Size builder's generated rows already carry structured
// `color`/`size` on each VariantInput (see generateCombinations above) —
// this row displays THOSE fields directly, as their own labeled columns,
// instead of a single combined "Value" text input showing "Yellow / 16".
// `value` is still what actually gets validated/saved (server-derived
// from color/size — see lib/actions/products.ts), so it isn't removed
// from the data, just no longer the primary thing the admin looks at.
//
// Color/Size are shown as plain read-only text, not registered inputs —
// they're generated FROM the Colors/Sizes chip lists above, never typed
// per-row, so there's nothing for the admin to edit here directly (to
// change a color/size, edit the chips and regenerate). Only Stock stays
// an editable, registered field, same as every other variant row in this
// file. SKU is shown read-only once it exists (post-save) and otherwise
// omitted — it remains auto-generated server-side, exactly as before;
// this only makes an already-generated SKU visible, it doesn't add an
// editable SKU field.
// ============================================================

function ColorSizeCombinationRow({
  v,
  index,
  showColor,
  showSize,
  onRemove,
}: {
  v: VariantInput;
  index: number;
  showColor: boolean;
  showSize: boolean;
  onRemove: () => void;
}) {
  const { register } = useFormContext<ProductInput>();

  // Legacy fallback for a pre-Phase-9 row being edited before the backfill
  // has run against it: no structured color/size yet, so fall back to
  // showing the raw combined value in whichever single column applies.
  // Never used to decide what gets saved — display only.
  const colorDisplay = v.color ?? (showColor && !showSize ? v.value : null);
  const sizeDisplay = v.size ?? (showSize && !showColor ? v.value : null);

  return (
    <div className="border border-cream rounded-xl p-3 flex gap-3 items-center">
      <div className="flex-1 grid grid-cols-2 sm:grid-cols-4 gap-3 items-end">
        {showColor && (
          <div>
            <p className="text-[10px] uppercase tracking-wide text-ink/40 font-body mb-1">Color</p>
            <p className="text-sm font-body text-ink truncate">{colorDisplay || "—"}</p>
          </div>
        )}
        {showSize && (
          <div>
            <p className="text-[10px] uppercase tracking-wide text-ink/40 font-body mb-1">Size</p>
            <p className="text-sm font-body text-ink truncate">{sizeDisplay || "—"}</p>
          </div>
        )}
        {v.sku && (
          <div>
            <p className="text-[10px] uppercase tracking-wide text-ink/40 font-body mb-1">SKU</p>
            <p className="text-xs font-body text-ink/60 truncate">{v.sku}</p>
          </div>
        )}
        <div>
          <p className="text-[10px] uppercase tracking-wide text-ink/40 font-body mb-1">Stock</p>
          <input
            type="number"
            {...register(`variants.${index}.stock` as const)}
            className="w-full rounded-lg border border-cream px-2 py-1.5 text-sm font-body"
          />
        </div>
      </div>

      <button type="button" onClick={onRemove} className="text-ink/40 hover:text-red-600 shrink-0">
        <Trash2 size={16} />
      </button>
    </div>
  );
}

function ChipInput({
  label,
  placeholder,
  values,
  draft,
  onDraftChange,
  onAdd,
  onRemove,
}: {
  label: string;
  placeholder: string;
  values: string[];
  draft: string;
  onDraftChange: (v: string) => void;
  onAdd: (v: string) => void;
  onRemove: (v: string) => void;
}) {
  return (
    <div>
      <label className="font-body text-sm text-ink/70">{label}</label>
      <div className="flex flex-wrap gap-2 mt-1 mb-2">
        {values.map((v) => (
          <span
            key={v}
            className="flex items-center gap-1 bg-champagne/30 border border-gold/30 text-ink text-xs font-body px-2.5 py-1 rounded-full"
          >
            {v}
            <button
              type="button"
              onClick={() => onRemove(v)}
              className="text-ink/40 hover:text-ink"
              aria-label={`Remove ${v}`}
            >
              <X size={12} />
            </button>
          </span>
        ))}
      </div>
      <input
        value={draft}
        onChange={(e) => onDraftChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            onAdd(draft);
          }
        }}
        onBlur={() => onAdd(draft)}
        placeholder={placeholder}
        className="w-full rounded-xl border border-cream px-3 py-2 font-body text-sm"
      />
    </div>
  );
}

// ============================================================
// GENERIC MODE — original free-text variant-type picker, for products
// outside Bags/Shoes/Slippers (legacy data, or a future 4th category).
// ============================================================

function GenericVariantBuilder({
  productId,
  fields,
  variants,
  append,
  remove,
  stagedVariantImages,
  onStageVariantImage,
}: {
  productId?: string;
  fields: ReturnType<typeof useFieldArray<ProductInput, "variants">>["fields"];
  variants: VariantInput[] | undefined;
  append: ReturnType<typeof useFieldArray<ProductInput, "variants">>["append"];
  remove: ReturnType<typeof useFieldArray<ProductInput, "variants">>["remove"];
  stagedVariantImages: Record<string, StagedImage>;
  onStageVariantImage: (color: string, file: File) => void;
}) {
  const { watch, setValue } = useFormContext<ProductInput>();
  const variantType = watch("variantType");
  const isCustomType = !!variantType && !(VARIANT_TYPE_PRESETS as readonly string[]).includes(variantType);
  const [showCustomInput, setShowCustomInput] = useState(isCustomType);

  function handleTypeSelect(selected: string) {
    if (selected === OTHER_VARIANT_TYPE) {
      setShowCustomInput(true);
      setValue("variantType", "");
    } else {
      setShowCustomInput(false);
      setValue("variantType", selected);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-xs text-ink/50 font-body bg-champagne/20 border border-gold/20 rounded-xl px-3 py-2">
        Stock will be managed per variant below — the product no longer has one combined stock
        count.
      </p>

      <div>
        <label className="font-body text-sm text-ink/70">Variant Type</label>
        <select
          value={isCustomType ? OTHER_VARIANT_TYPE : variantType ?? ""}
          onChange={(e) => handleTypeSelect(e.target.value)}
          className="w-full mt-1 rounded-xl border border-cream px-3 py-2 font-body bg-white"
        >
          <option value="" disabled>
            Select a variant type...
          </option>
          {VARIANT_TYPE_PRESETS.map((preset) => (
            <option key={preset} value={preset}>
              {preset}
            </option>
          ))}
          <option value={OTHER_VARIANT_TYPE}>Other (custom)</option>
        </select>

        {showCustomInput && (
          <input
            placeholder="e.g. Strap Length"
            value={isCustomType ? variantType ?? "" : ""}
            onChange={(e) => setValue("variantType", e.target.value)}
            className="w-full mt-2 rounded-xl border border-cream px-3 py-2 font-body"
          />
        )}
      </div>

      {!!variantType && (
        <div>
          <div className="flex items-center justify-between mb-2">
            <label className="font-body text-sm text-ink/70">{variantType} Values</label>
            <button
              type="button"
              onClick={() => append({ value: "", sku: "", stock: 0, status: "ACTIVE" })}
              className="text-xs text-gold flex items-center gap-1"
            >
              <Plus size={14} /> Add {variantType}
            </button>
          </div>

          {fields.length === 0 && (
            <p className="text-xs text-ink/40 font-body mb-2">
              No values yet — add at least one (e.g. &quot;Black&quot;, &quot;42&quot;).
            </p>
          )}

          <div className="space-y-3">
            {fields.map((field, index) => {
              const key = variants?.[index]?.value ?? "";
              return (
                <VariantRow
                  key={field.id}
                  index={index}
                  valuePlaceholder="Value (e.g. Black)"
                  onRemove={() => remove(index)}
                  imageSlot={
                    <VariantImageSlot
                      label="Photo"
                      productId={productId}
                      variantIds={variants?.[index]?.id ? [variants[index].id!] : []}
                      existingImageUrl={variants?.[index]?.imageUrl}
                      stagedImage={key ? stagedVariantImages[key] : undefined}
                      onStage={(file) => key && onStageVariantImage(key, file)}
                    />
                  }
                />
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// Shared row — image upload + stock. SKU is never shown/typed here (see
// lib/validators/product.ts — auto-generated server-side on save).
// ============================================================

// ============================================================
// Shared row — value + stock inputs. Image handling was moved out to
// VariantImageSlot (see that file's top comment) so the same slot
// component can represent either one variant (here) or a whole colour
// group shared across several sizes (ColorSizeVariantBuilder's dedicated
// "Colour Photos" section). SKU is never shown/typed here (see
// lib/validators/product.ts — auto-generated server-side on save).
// ============================================================

function VariantRow({
  index,
  valuePlaceholder,
  valueReadOnly,
  onRemove,
  imageSlot,
}: {
  index: number;
  valuePlaceholder: string;
  valueReadOnly?: boolean;
  onRemove: () => void;
  imageSlot?: React.ReactNode;
}) {
  const { register, formState: { errors } } = useFormContext<ProductInput>();
  const valueError = errors.variants?.[index]?.value;

  return (
    <div className="border border-cream rounded-xl p-3 flex gap-3 items-start">
      {imageSlot}

      <div className="flex-1 grid grid-cols-2 gap-2">
        <input
          placeholder={valuePlaceholder}
          readOnly={valueReadOnly}
          {...register(`variants.${index}.value` as const)}
          className={`rounded-lg border px-2 py-1.5 text-sm font-body ${
            valueError ? "border-red-400" : "border-cream"
          } ${valueReadOnly ? "bg-cream/30 text-ink/70" : ""}`}
        />
        <input
          type="number"
          placeholder="Stock"
          {...register(`variants.${index}.stock` as const)}
          className="rounded-lg border border-cream px-2 py-1.5 text-sm font-body"
        />
        {valueError && (
          <p className="col-span-2 text-[11px] text-red-600 font-body">
            {(valueError.message as string) ?? "This needs a name."}
          </p>
        )}
      </div>

      <button type="button" onClick={onRemove} className="text-ink/40 hover:text-red-600 shrink-0">
        <Trash2 size={16} />
      </button>
    </div>
  );
}
