import { supabase } from "@/app/lib/supabase";

export type SecureProductRow = {
  id: string;
  business_id: string;
  name: string | null;
  barcode: string | null;
  category: string | null;
  quantity: number | string | null;
  unit: string | null;
  package_unit: string | null;
  units_per_package: number | string | null;
  buying_price: number | string | null;
  selling_price: number | string | null;
  created_at: string | null;
};

export type SecureSaleItemRow = {
  id: string;
  sale_id: string;
  business_id?: string | null;
  product_id: string | null;
  product_name: string;
  quantity: number | string;
  unit: string;
  unit_price: number | string;
  buying_price: number | string | null;
  total_price: number | string;
  created_at: string;
};

function isMissingRpcError(error: { code?: string; message?: string } | null): boolean {
  if (!error) {
    return false;
  }
  const code = error.code ?? "";
  const msg = (error.message ?? "").toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    msg.includes("could not find the function") ||
    msg.includes("does not exist")
  );
}

/**
 * Loads business products through the cost-masked get_business_products RPC.
 * Falls back to safe non-cost columns if the Phase A Part 2 migration has not
 * yet been applied to the target database.
 */
export async function fetchBusinessProducts(
  businessId: string,
): Promise<SecureProductRow[]> {
  const { data, error } = await supabase.rpc("get_business_products", {
    p_business_id: businessId,
  });

  if (!error && Array.isArray(data)) {
    return data as SecureProductRow[];
  }

  if (error && !isMissingRpcError(error)) {
    throw new Error(error.message || "Unable to load products.");
  }

  const { data: fallbackData, error: fallbackError } = await supabase
    .from("products")
    .select(
      "id, business_id, name, barcode, category, quantity, unit, package_unit, units_per_package, selling_price, created_at",
    )
    .eq("business_id", businessId)
    .order("created_at", { ascending: false });

  if (fallbackError) {
    throw new Error(fallbackError.message || "Unable to load products.");
  }

  return ((fallbackData ?? []) as Array<Omit<SecureProductRow, "buying_price">>).map(
    (row) => ({
      ...row,
      buying_price: null,
    }),
  );
}

/**
 * Loads sale items through the cost-masked get_business_sale_items RPC.
 * Falls back to safe non-cost columns if the Phase A Part 2 migration has not
 * yet been applied to the target database.
 */
export async function fetchBusinessSaleItems(
  businessId: string,
  saleIds?: string[],
): Promise<SecureSaleItemRow[]> {
  if (saleIds && saleIds.length === 0) {
    return [];
  }

  const { data, error } = await supabase.rpc("get_business_sale_items", {
    p_business_id: businessId,
    p_sale_ids: saleIds ?? null,
  });

  if (!error && Array.isArray(data)) {
    return data as SecureSaleItemRow[];
  }

  if (error && !isMissingRpcError(error)) {
    throw new Error(error.message || "Unable to load sale items.");
  }

  let query = supabase
    .from("sale_items")
    .select(
      "id, sale_id, business_id, product_id, product_name, quantity, unit, unit_price, total_price, created_at",
    );

  if (saleIds && saleIds.length > 0) {
    query = query.in("sale_id", saleIds);
  } else {
    query = query.eq("business_id", businessId);
  }

  const { data: fallbackData, error: fallbackError } = await query;

  if (fallbackError) {
    throw new Error(fallbackError.message || "Unable to load sale items.");
  }

  return ((fallbackData ?? []) as Array<Omit<SecureSaleItemRow, "buying_price">>).map(
    (row) => ({
      ...row,
      buying_price: null,
    }),
  );
}

export function createClientIdempotencyKey(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}
