export type PageWindow<T> = {
  items: T[];
  page: number;
  pageCount: number;
  start: number;
  end: number;
};

/** Return a bounded, clamped slice for client-side collections. */
export function pageWindow<T>(items: T[], requestedPage: number, pageSize: number): PageWindow<T> {
  const size = Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : 1;
  const pageCount = Math.max(1, Math.ceil(items.length / size));
  const requested = Number.isFinite(requestedPage) ? Math.floor(requestedPage) : 1;
  const page = Math.min(pageCount, Math.max(1, requested));
  const start = (page - 1) * size;
  const end = Math.min(items.length, start + size);
  return { items: items.slice(start, end), page, pageCount, start, end };
}
