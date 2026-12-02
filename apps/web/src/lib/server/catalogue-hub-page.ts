import { type HubOrder } from "../hub-order";
import { type CatalogueHubNumberedPage } from "./labels";

export type CatalogueHubPageData<Entry> =
  | {
      hub: CatalogueHubNumberedPage<Entry>;
      order: HubOrder;
      page: number;
      q: string | undefined;
      recentReady: boolean;
      requestedOrder: HubOrder;
      status: "found";
      thisMonth: Entry[];
    }
  | { status: "missing" };

type CatalogueHubReaders<Entry> = {
  hasRecentActivity: () => Promise<boolean>;
  listPage: (
    page: number,
    q: string | undefined,
    order: HubOrder,
  ) => Promise<CatalogueHubNumberedPage<Entry>>;
  listThisMonth: () => Promise<Entry[]>;
};

export async function loadCatalogueHubPage<Entry>(
  data: { order?: HubOrder; page?: number; q?: string },
  readers: CatalogueHubReaders<Entry>,
): Promise<CatalogueHubPageData<Entry>> {
  const page = data.page ?? 1;
  const requestedOrder = data.order ?? "most";
  const { q } = data;
  const recentReady = await readers.hasRecentActivity();
  const order = requestedOrder === "recent" && !recentReady ? "most" : requestedOrder;
  const withStrip = page === 1 && q === undefined && order === "most";
  const [hub, thisMonth] = await Promise.all([
    readers.listPage(page, q, order),
    withStrip ? readers.listThisMonth() : Promise.resolve([]),
  ]);

  if (page > hub.pageCount) {
    return { status: "missing" };
  }

  return { hub, order, page, q, recentReady, requestedOrder, status: "found", thisMonth };
}
