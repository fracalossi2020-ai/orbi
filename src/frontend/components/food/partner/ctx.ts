import type { FoodState, ShopState } from "@/frontend/lib/food-storage";
import type { PanelOrder } from "@/shared/food/partner-orders";
import type { PauseOption, StoreConfig, StoreStatus } from "@/shared/food/store-status";
import type { FoodStatus, FoodStore } from "@/shared/food/types";

export type PartnerTab = "inicio" | "pedidos" | "horarios" | "desempenho" | "cardapio" | "dinheiro" | "link" | "mais";

/** Tudo que as telas do painel do vendedor precisam, montado uma vez no PartnerShell. */
export type PartnerCtx = {
  store: FoodStore;
  state: FoodState;
  update: (fn: (s: FoodState) => FoodState) => void;
  /** Relógio em ms (Brasília é tratada nas regras puras). */
  now: number;
  shop: ShopState;
  config: StoreConfig;
  status: StoreStatus;
  orders: PanelOrder[];
  go: (tab: PartnerTab) => void;
  /** Ações que mexem na situação da loja; cada uma grava no histórico "quem fez e quando". */
  act: {
    open: () => void;
    close: () => void;
    setMode: (mode: "auto" | "manual") => void;
    pause: (reason: string, option: PauseOption) => void;
    endPause: () => void;
    saveConfig: (cfg: StoreConfig, text: string) => void;
    advance: (id: string, to: FoodStatus) => void;
    simulateOrder: () => void;
    setBusy: (extra: 0 | 10 | 20) => void;
    setSound: (on: boolean) => void;
  };
};
