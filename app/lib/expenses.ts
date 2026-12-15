import { supabase } from "./supabase";
import { createClientIdempotencyKey } from "./secure-queries";

export type ExpenseCategory =
  | "Rent"
  | "Electricity"
  | "Transport"
  | "Salaries"
  | "Internet"
  | "Other";

export type Expense = {
  id: string;
  businessId: string;
  category: ExpenseCategory;
  amount: number;
  description: string;
  createdAt: string;
};

type ExpenseRow = {
  id: string;
  business_id: string;
  category: string;
  amount: number | string;
  description: string | null;
  created_at: string;
};

const EXPENSES_STORAGE_KEY = "rwanda-inventory-expenses";
const EXPENSES_CHANGED_EVENT =
  "rwanda-inventory-expenses-changed";

function isExpenseCategory(
  value: string,
): value is ExpenseCategory {
  return (
    value === "Rent" ||
    value === "Electricity" ||
    value === "Transport" ||
    value === "Salaries" ||
    value === "Internet" ||
    value === "Other"
  );
}

function mapExpenseRow(
  row: ExpenseRow,
): Expense {
  const category = isExpenseCategory(row.category)
    ? row.category
    : "Other";

  return {
    id: row.id,
    businessId: row.business_id,
    category,
    amount: Number(row.amount),
    description: row.description ?? "",
    createdAt: row.created_at,
  };
}

/*
 * Legacy localStorage support
 *
 * We keep these functions for offline compatibility and
 * for any older screens that may still use them.
 *
 * New Supabase-backed expense operations below do NOT use
 * localStorage as the source of truth.
 */

function getLegacyExpenses(): Expense[] {
  if (typeof window === "undefined") {
    return [];
  }

  try {
    const storedExpenses =
      localStorage.getItem(EXPENSES_STORAGE_KEY);

    if (!storedExpenses) {
      return [];
    }

    const expenses = JSON.parse(storedExpenses);

    if (!Array.isArray(expenses)) {
      return [];
    }

    return expenses;
  } catch {
    return [];
  }
}

function saveLegacyExpenses(
  expenses: Expense[],
): void {
  if (typeof window === "undefined") {
    return;
  }

  localStorage.setItem(
    EXPENSES_STORAGE_KEY,
    JSON.stringify(expenses),
  );

  window.dispatchEvent(
    new Event(EXPENSES_CHANGED_EVENT),
  );
}

/*
 * Gets expenses for the current business from Supabase.
 *
 * Supabase is now the online source of truth.
 */
export async function getExpenses(
  businessId?: string,
): Promise<Expense[]> {
  if (!businessId) {
    return [];
  }

  const {
    data,
    error,
  } = await supabase
    .from("expenses")
    .select(
      "id,business_id,category,amount,description,created_at",
    )
    .eq("business_id", businessId)
    .order("created_at", {
      ascending: false,
    });

  if (error) {
    console.error(
      "Failed to load expenses:",
      error,
    );

    return [];
  }

  return ((data ?? []) as ExpenseRow[]).map(
    mapExpenseRow,
  );
}

/*
 * Creates an expense through the secured
 * record_expense RPC.
 *
 * Authorization, business membership,
 * permission checks, subscription status,
 * and the database insert are handled by Supabase.
 */
export async function createExpense({
  businessId,
  category,
  amount,
  description,
}: {
  businessId: string;
  category: ExpenseCategory;
  amount: number;
  description: string;
}): Promise<Expense | null> {
  if (!businessId) {
    return null;
  }

  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }

  const cleanDescription =
    description.trim();

  const {
    data,
    error,
  } = await supabase.rpc(
    "record_expense",
    {
      p_business_id: businessId,
      p_category: category,
      p_amount: amount,
      p_description: cleanDescription,
      p_idempotency_key: createClientIdempotencyKey("expense"),
    },
  );

  if (error) {
    console.error(
      "Failed to create expense:",
      error,
    );

    throw new Error(
      error.message ||
        "Unable to create expense.",
    );
  }

  if (!data) {
    throw new Error(
      "Expense was not returned by the server.",
    );
  }

  const row =
    data as ExpenseRow;

  return mapExpenseRow(row);
}

/*
 * Gets expenses belonging to one business.
 *
 * This is kept as an async Supabase-backed
 * replacement for the old synchronous function.
 */
export async function getExpensesByBusinessId(
  businessId: string,
): Promise<Expense[]> {
  return getExpenses(businessId);
}

/*
 * Deletes an expense through the secured
 * delete_expense RPC.
 *
 * The RPC checks whether the current user has
 * expenses.delete permission or is the owner.
 */
export async function deleteExpense(
  businessId: string,
  expenseId: string,
): Promise<boolean> {
  if (!businessId || !expenseId) {
    return false;
  }

  const {
    error,
  } = await supabase.rpc(
    "delete_expense",
    {
      p_business_id: businessId,
      p_expense_id: expenseId,
    },
  );

  if (error) {
    console.error(
      "Failed to delete expense:",
      error,
    );

    throw new Error(
      error.message ||
        "Unable to delete expense.",
    );
  }

  /*
   * The current RPC returns the deleted expense
   * or a successful result. We treat any successful
   * RPC response as a successful deletion.
   */
  return true;
}

/*
 * Legacy localStorage helpers.
 *
 * These are intentionally kept so older/offline
 * code does not immediately break while we finish
 * the Supabase migration.
 */

export function getLegacyExpensesForBusinessId(
  businessId: string,
): Expense[] {
  if (!businessId) {
    return [];
  }

  return getLegacyExpenses().filter(
    (expense) =>
      expense.businessId === businessId,
  );
}

export function createLegacyExpense({
  businessId,
  category,
  amount,
  description,
}: {
  businessId: string;
  category: ExpenseCategory;
  amount: number;
  description: string;
}): Expense | null {
  if (typeof window === "undefined") {
    return null;
  }

  if (!businessId) {
    return null;
  }

  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }

  const expense: Expense = {
    id: `expense-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 9)}`,
    businessId,
    category,
    amount,
    description: description.trim(),
    createdAt: new Date().toISOString(),
  };

  const expenses =
    getLegacyExpenses();

  saveLegacyExpenses([
    ...expenses,
    expense,
  ]);

  return expense;
}

export function deleteLegacyExpense(
  expenseId: string,
): boolean {
  if (typeof window === "undefined") {
    return false;
  }

  const expenses =
    getLegacyExpenses();

  const exists = expenses.some(
    (expense) =>
      expense.id === expenseId,
  );

  if (!exists) {
    return false;
  }

  saveLegacyExpenses(
    expenses.filter(
      (expense) =>
        expense.id !== expenseId,
    ),
  );

  return true;
}

export function subscribeToExpenses(
  callback: () => void,
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  window.addEventListener(
    EXPENSES_CHANGED_EVENT,
    callback,
  );

  return () => {
    window.removeEventListener(
      EXPENSES_CHANGED_EVENT,
      callback,
    );
  };
}