import test from "node:test";
import assert from "node:assert/strict";
import { registerOfflineTsTestLoader } from "./helpers/offline-ts-loader.mjs";

registerOfflineTsTestLoader();

const packaging = await import("../../app/lib/packaging.ts");
const products = await import("../../app/lib/products.ts");

function makeSampleProduct(overrides = {}) {
  return {
    id: "prod-1",
    businessId: "biz-1",
    name: "Inyange Water 500ml",
    barcode: "6001234567890",
    category: "Beverages",
    quantity: 30,
    unit: "Piece",
    packageUnit: "Box",
    unitsPerPackage: 12,
    buyingPrice: 300,
    sellingPrice: 500,
    createdAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

test("packaging: createDefaultPackagingConfig sets base unit to 1 and includes valid package factor", () => {
  const product = makeSampleProduct({ unit: "Piece", packageUnit: "Box", unitsPerPackage: 24 });
  const cfg = packaging.createDefaultPackagingConfig(product);

  assert.equal(cfg.productId, "prod-1");
  assert.equal(cfg.baseUnit, "Piece");
  assert.equal(cfg.factors.Piece, 1);
  assert.equal(cfg.factors.Box, 24);

  // Invalid or zero unitsPerPackage must not register a broken factor
  const invalidPkg = packaging.createDefaultPackagingConfig(
    makeSampleProduct({ unit: "Piece", packageUnit: "Box", unitsPerPackage: 0 }),
  );
  assert.equal(invalidPkg.factors.Piece, 1);
  assert.equal(invalidPkg.factors.Box, undefined);
});

test("packaging: getUnitFactor, isUnitConfigured, toBaseQuantity, and fromBaseQuantity handle standard and sub-unit factors", () => {
  const cfg = {
    productId: "prod-1",
    baseUnit: "Piece",
    factors: { Piece: 1, Pack: 6, Box: 24 },
    updatedAt: "2026-12-01T00:00:00Z",
  };

  assert.equal(packaging.getUnitFactor(cfg, "Piece"), 1);
  assert.equal(packaging.getUnitFactor(cfg, "Pack"), 6);
  assert.equal(packaging.getUnitFactor(cfg, "Box"), 24);
  assert.equal(packaging.getUnitFactor(cfg, "Kg"), undefined);
  assert.equal(packaging.isUnitConfigured(cfg, "Box"), true);
  assert.equal(packaging.isUnitConfigured(cfg, "Litre"), false);

  assert.equal(packaging.toBaseQuantity(cfg, 2, "Box"), 48);
  assert.equal(packaging.toBaseQuantity(cfg, 3, "Pack"), 18);
  assert.equal(packaging.fromBaseQuantity(cfg, 48, "Box"), 2);
  assert.equal(packaging.fromBaseQuantity(cfg, 18, "Pack"), 3);

  // Unconfigured units and non-finite inputs safely return 0
  assert.equal(packaging.toBaseQuantity(cfg, 5, "Kg"), 0);
  assert.equal(packaging.fromBaseQuantity(cfg, 5, "Kg"), 0);
  assert.equal(packaging.toBaseQuantity(cfg, Number.NaN, "Box"), 0);
  assert.equal(packaging.fromBaseQuantity(cfg, Number.POSITIVE_INFINITY, "Box"), 0);

  // Sub-unit package factor (e.g., 1 Pack = 0.5 Kg)
  const kgCfg = {
    productId: "prod-kg",
    baseUnit: "Kg",
    factors: { Kg: 1, Pack: 0.5 },
    updatedAt: "2026-12-01T00:00:00Z",
  };
  assert.equal(packaging.toBaseQuantity(kgCfg, 3, "Pack"), 1.5);
  assert.equal(packaging.fromBaseQuantity(kgCfg, 1.5, "Pack"), 3);
});

test("packaging: convertQuantity and canConvertQuantity convert across configured package tiers", () => {
  const cfg = {
    productId: "prod-1",
    baseUnit: "Piece",
    factors: { Piece: 1, Pack: 6, Box: 24 },
    updatedAt: "2026-12-01T00:00:00Z",
  };

  assert.equal(packaging.canConvertQuantity(cfg, "Box", "Pack"), true);
  assert.equal(packaging.canConvertQuantity(cfg, "Box", "Litre"), false);

  assert.equal(packaging.convertQuantity(cfg, 2, "Box", "Pack"), 8);
  assert.equal(packaging.convertQuantity(cfg, 4, "Pack", "Box"), 1);
  assert.equal(packaging.convertQuantity(cfg, 7, "Piece", "Piece"), 7);
  assert.equal(packaging.convertQuantity(cfg, 2, "Box", "Kg"), 0);
  assert.equal(packaging.convertQuantity(cfg, Number.NaN, "Box", "Pack"), 0);
});

test("packaging: unitAllowsFraction and validateQuantityForUnit enforce integer vs fractional unit rules", () => {
  assert.equal(packaging.unitAllowsFraction("Kg"), true);
  assert.equal(packaging.unitAllowsFraction("Litre"), true);
  assert.equal(packaging.unitAllowsFraction("Piece"), false);
  assert.equal(packaging.unitAllowsFraction("Box"), false);
  assert.equal(packaging.unitAllowsFraction("Pack"), false);

  // Positive fractional values accepted ONLY for Kg and Litre
  assert.equal(packaging.validateQuantityForUnit(0.25, "Kg"), true);
  assert.equal(packaging.validateQuantityForUnit(1.5, "Litre"), true);
  assert.equal(packaging.validateQuantityForUnit(0.5, "Piece"), false);
  assert.equal(packaging.validateQuantityForUnit(1.5, "Box"), false);
  assert.equal(packaging.validateQuantityForUnit(2.2, "Pack"), false);

  // Positive whole numbers accepted for indivisible units
  assert.equal(packaging.validateQuantityForUnit(1, "Piece"), true);
  assert.equal(packaging.validateQuantityForUnit(3, "Box"), true);

  // Zero, negative, NaN, and Infinity always rejected
  assert.equal(packaging.validateQuantityForUnit(0, "Kg"), false);
  assert.equal(packaging.validateQuantityForUnit(-1, "Piece"), false);
  assert.equal(packaging.validateQuantityForUnit(Number.NaN, "Litre"), false);
  assert.equal(packaging.validateQuantityForUnit(Number.POSITIVE_INFINITY, "Kg"), false);
});

test("products helpers: unit normalization, base conversions, and stock formatting", () => {
  assert.equal(products.isProductUnit("Piece"), true);
  assert.equal(products.isProductUnit("Litre"), true);
  assert.equal(products.isProductUnit("Carton"), false);
  assert.equal(products.isProductUnit(null), false);

  const prod = makeSampleProduct({ quantity: 30, unit: "Piece", packageUnit: "Box", unitsPerPackage: 12 });
  assert.equal(products.getBaseUnit(prod), "Piece");
  assert.equal(products.getPackageUnit(prod), "Box");
  assert.equal(products.getUnitsPerPackage(prod), 12);

  // Fallback for legacy products lacking packageUnit / unitsPerPackage
  const legacy = makeSampleProduct({ packageUnit: undefined, unitsPerPackage: undefined });
  assert.equal(products.getPackageUnit(legacy), "Piece");
  assert.equal(products.getUnitsPerPackage(legacy), 1);
  assert.equal(products.getUnitsPerPackage({ unitsPerPackage: -5 }), 1);

  assert.equal(products.convertToBaseUnits(prod, 2, "Box"), 24);
  assert.equal(products.convertToBaseUnits(prod, 5, "Piece"), 5);
  assert.equal(products.convertFromBaseUnits(prod, 24, "Box"), 2);
  assert.equal(products.getPackageQuantity(prod), 2.5);

  assert.throws(() => products.convertToBaseUnits(prod, -1, "Piece"));
  assert.throws(() => products.convertToBaseUnits(prod, 1, "Kg"));
  assert.throws(() => products.convertFromBaseUnits(prod, -1, "Box"));
  assert.throws(() => products.convertFromBaseUnits(prod, 12, "Litre"));

  // Stock formatting for simple unit, exact packages, and packages + remainder
  assert.equal(
    products.formatProductStock({ quantity: 5, unit: "Kg", packageUnit: "Kg", unitsPerPackage: 1 }),
    "5 Kg",
  );
  assert.equal(
    products.formatProductStock({ quantity: 12, unit: "Piece", packageUnit: "Box", unitsPerPackage: 12 }),
    "12 Piece (1 Box)",
  );
  assert.equal(
    products.formatProductStock({ quantity: 7, unit: "Piece", packageUnit: "Box", unitsPerPackage: 12 }),
    "7 Piece",
  );
});
