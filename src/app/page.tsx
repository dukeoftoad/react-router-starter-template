import { HomeContent } from "@/components/tv/HomeContent";
import { getHomeData } from "@/lib/catalog";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const data = await getHomeData();
  return <HomeContent data={data} />;
}
