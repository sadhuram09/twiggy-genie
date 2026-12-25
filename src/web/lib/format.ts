const INR = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 2,
});

export const inr = (n: number | null | undefined): string =>
  n === null || n === undefined ? '—' : INR.format(n).replace(/\.00$/, '');

export function relTime(iso: string): string {
  const d = new Date(iso).getTime();
  const s = Math.round((Date.now() - d) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

export const clock = (iso: string): string =>
  new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });

export const ALLERGEN_LABEL: Record<string, string> = {
  peanut: 'Peanut',
  tree_nut: 'Tree nut',
  dairy: 'Dairy',
  egg: 'Egg',
  gluten: 'Gluten',
  soy: 'Soy',
  shellfish: 'Shellfish',
};
export const allergenLabel = (a: string) => ALLERGEN_LABEL[a] ?? a;

export const STATUS_LABEL: Record<string, string> = {
  PLACED: 'Placed',
  ACCEPTED: 'Accepted',
  PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

export const DIET_LABEL: Record<string, string> = {
  veg: 'Vegetarian',
  jain: 'Jain',
  eggetarian: 'Eggetarian',
  nonveg: 'Non-veg',
};

/** Short order reference for display; the complete id stays available (title, copy). */
export function orderRef(id: string): string {
  return `#${id.replace(/^ord_/, '').slice(-6)}`;
}
