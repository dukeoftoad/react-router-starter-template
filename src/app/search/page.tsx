import { SearchClient } from "@/components/tv/SearchClient";
import { getHomeData } from "@/lib/catalog";

export const dynamic = "force-dynamic";

export default async function SearchPage() {
  const data = await getHomeData();
  return <SearchClient genres={data.genres} />;
}
