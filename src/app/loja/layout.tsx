import { requireFoodDemo } from "@/backend/food";

export const metadata = { title: "Painel do vendedor · Orbi Food", robots: { index: false, follow: false } };

/** /loja só existe para levar a /parceiro. Sem PRUMO_FOOD_DEMO=true continua dando 404. */
export default async function Layout({ children }: { children: React.ReactNode }) {
  await requireFoodDemo();
  return <>{children}</>;
}
