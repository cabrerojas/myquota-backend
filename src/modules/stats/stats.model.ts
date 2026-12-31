export interface ExpenseStats {
  month: string; // Mes en formato YYYY-MM
  totalAmount: number; // Total gastado en el mes
  currency: string; // CLP o USD
  categoryBreakdown: { [category: string]: number }; // Gastos por categoría
}

export interface ActiveBillingCycleSpending {
  period: {
    id: string;
    startDate: string;
    endDate: string;
    daysToClose: number;
    spentCLP: number;
    spentUSD: number;
  } | null;
}
