import { requireFoodDemo } from "@/backend/food";
import { DemoBanner } from "@/frontend/components/food/parts";

export const metadata = { title: "Painel do vendedor · Orbi Food", robots: { index: false, follow: false } };

/**
 * Painel do vendedor do Orbi Food (demonstração), no host do app, com layout próprio (sem a barra do passageiro).
 * Sem PRUMO_FOOD_DEMO=true dá 404 (antes de qualquer login). A faixa de demonstração fica sempre à vista.
 */
export default async function Layout({ children }: { children: React.ReactNode }) {
  await requireFoodDemo();
  return (
    <div className="min-h-svh bg-bg">
      <div className="mx-auto w-full max-w-6xl px-4 pt-4 print:hidden">
        <DemoBanner>Na demonstração, qualquer pessoa logada abre este painel. Pedidos, vendas e dinheiro são inventados e ficam só neste aparelho.</DemoBanner>
      </div>
      {children}
    </div>
  );
}
