import React from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Boxes,
  CalendarClock,
  FileSpreadsheet,
  PackagePlus,
  ShoppingBag,
  Users,
} from 'lucide-react';
import {
  daysUntil,
  formatBRL,
  formatDateBR,
  formatKg,
  isBatchExpired,
} from '../lib/utils.ts';
import type {
  Customer,
  Product,
  ProductBatch,
  ProductVariant,
  StockMovement,
} from '../types/domain.ts';

export type AdminSection =
  | 'dashboard'
  | 'orders'
  | 'customers'
  | 'catalog'
  | 'stock'
  | 'controlled'
  | 'settings';

interface DashboardHomeProps {
  customers: Customer[];
  products: Product[];
  variants: ProductVariant[];
  batches: ProductBatch[];
  movements: StockMovement[];
  pendingOrdersCount?: number;
  onNavigate: (section: AdminSection, subTab?: string) => void;
}

export const DashboardHome: React.FC<DashboardHomeProps> = ({
  customers,
  products,
  variants,
  batches,
  movements,
  pendingOrdersCount = 0,
  onNavigate,
}) => {
  const activeCustomers = customers.filter((c) => !c.anonymized);
  const activeProducts = products.filter((p) => p.active);

  const totalInventoryCostValue = variants.reduce(
    (sum, v) => sum + Math.max(0, v.stockQty * v.costPrice),
    0,
  );

  const lowStockVariants = variants.filter(
    (v) => v.active && v.stockQty <= v.minStock,
  );

  const expiredBatches = batches.filter(
    (b) => b.quantity > 0 && isBatchExpired(b.expiresAt),
  );

  const expiringSoonBatches = batches
    .filter((b) => {
      if (b.quantity <= 0) return false;
      const d = daysUntil(b.expiresAt);
      return d >= 0 && d <= 30;
    })
    .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));

  const totalReceivable = activeCustomers.reduce(
    (sum, c) => sum + (c.creditBalance || 0),
    0,
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[#2C3618]">Painel da Loja</h1>
          <p className="mt-1 text-sm text-[#4E5C2E]">
            Acompanhamento de clientes, estoque por lote FEFO, reposição e alertas operacionais.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => onNavigate('orders')}
            className="inline-flex items-center gap-2 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-4 py-2 text-sm font-medium text-[#2C3618] hover:bg-[#F1EBDB] transition-colors whitespace-nowrap shrink-0 cursor-pointer tabular-nums"
          >
            <ShoppingBag className="h-4 w-4 text-[#964427]" />
            Pedidos ({pendingOrdersCount} novos)
          </button>
          <button
            type="button"
            onClick={() => onNavigate('stock', 'xml')}
            className="inline-flex items-center gap-2 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-4 py-2 text-sm font-medium text-[#2C3618] hover:bg-[#F1EBDB] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileSpreadsheet className="h-4 w-4 text-[#3D4C20]" />
            Importar XML NF-e
          </button>
          <button
            type="button"
            onClick={() => onNavigate('catalog')}
            className="inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-4 py-2 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <PackagePlus className="h-4 w-4" />
            Novo produto
          </button>
        </div>
      </div>

      {/* KPIs principais */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Valor em estoque (custo)</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] tabular-nums">
            {formatBRL(totalInventoryCostValue)}
          </p>
          <p className="mt-1.5 text-xs text-[#4E5C2E] tabular-nums">
            {activeProducts.length} produtos · {variants.length} variações
          </p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Estoque abaixo do mínimo</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] tabular-nums">
            {lowStockVariants.length}
          </p>
          <button
            type="button"
            onClick={() => onNavigate('stock', 'abc')}
            className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-[#3D4C20] hover:underline cursor-pointer"
          >
            Ver sugestão de compra
            <ArrowUpRight className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Lotes vencidos ou até 30 dias</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] tabular-nums">
            {expiredBatches.length + expiringSoonBatches.length}
          </p>
          <p className="mt-1.5 text-xs text-[#4E5C2E] tabular-nums">
            {expiredBatches.length} vencidos · {expiringSoonBatches.length} a vencer
          </p>
        </div>

        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <p className="text-xs font-medium text-[#4E5C2E]">Clientes &amp; saldo a prazo</p>
          <p className="mt-2 text-2xl font-bold text-[#2C3618] tabular-nums">
            {activeCustomers.length}
          </p>
          <p className="mt-1.5 text-xs text-[#4E5C2E] tabular-nums">
            Fiado em aberto: {formatBRL(totalReceivable)}
          </p>
        </div>
      </div>

      {/* Blocos operacionais */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Alerta de estoque minimo */}
        <section className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <div className="flex items-center justify-between gap-4 border-b border-[#DFD6BE] pb-3.5">
            <div className="flex items-center gap-2">
              <Boxes className="h-4 w-4 text-[#3D4C20]" />
              <h2 className="text-base font-semibold text-[#2C3618]">
                Alerta de estoque mínimo
              </h2>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('stock', 'balances')}
              className="text-xs font-medium text-[#3D4C20] hover:underline cursor-pointer whitespace-nowrap"
            >
              Gerenciar estoque
            </button>
          </div>

          {lowStockVariants.length === 0 ? (
            <p className="py-6 text-sm text-[#4E5C2E]">
              Todas as variações estão acima do estoque mínimo configurado.
            </p>
          ) : (
            <div className="divide-y divide-[#DFD6BE]">
              {lowStockVariants.slice(0, 6).map((v) => (
                <div
                  key={v.id}
                  className="flex items-center justify-between gap-4 py-3 text-sm"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-[#2C3618]">
                      {v.productName}
                    </p>
                    <p className="text-xs text-[#4E5C2E]">
                      {v.label} · SKU {v.sku}
                    </p>
                  </div>
                  <div className="text-right shrink-0 tabular-nums">
                    <p className="font-semibold text-[#964427]">
                      {v.isBulk ? formatKg(v.stockQty) : `${v.stockQty} un`}
                    </p>
                    <p className="text-xs text-[#4E5C2E]">
                      Mínimo: {v.isBulk ? formatKg(v.minStock) : `${v.minStock} un`}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Alerta de validade FEFO */}
        <section className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <div className="flex items-center justify-between gap-4 border-b border-[#DFD6BE] pb-3.5">
            <div className="flex items-center gap-2">
              <CalendarClock className="h-4 w-4 text-[#B55835]" />
              <h2 className="text-base font-semibold text-[#2C3618]">
                Lotes próximos do vencimento (FEFO)
              </h2>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('stock', 'batches')}
              className="text-xs font-medium text-[#3D4C20] hover:underline cursor-pointer whitespace-nowrap"
            >
              Ver todos os lotes
            </button>
          </div>

          {expiredBatches.length === 0 && expiringSoonBatches.length === 0 ? (
            <p className="py-6 text-sm text-[#4E5C2E]">
              Nenhum lote vencido ou com vencimento nos próximos 30 dias.
            </p>
          ) : (
            <div className="divide-y divide-[#DFD6BE]">
              {[...expiredBatches, ...expiringSoonBatches].slice(0, 6).map((b) => {
                const days = daysUntil(b.expiresAt);
                const expired = days < 0;
                return (
                  <div
                    key={b.id}
                    className="flex items-center justify-between gap-4 py-3 text-sm"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-[#2C3618]">
                        {b.productName}
                      </p>
                      <p className="text-xs text-[#4E5C2E]">
                        Lote {b.batchCode} · {b.variantLabel} · Saldo: {b.quantity}
                      </p>
                    </div>
                    <div className="text-right shrink-0 tabular-nums">
                      <p
                        className={`inline-flex items-center gap-1 text-xs font-semibold ${
                          expired ? 'text-[#964427]' : 'text-[#8C5310]'
                        }`}
                      >
                        <AlertTriangle className="h-3.5 w-3.5" />
                        {expired
                          ? 'Vencido (bloqueado)'
                          : `Vence em ${days} dias`}
                      </p>
                      <p className="text-xs text-[#4E5C2E]">
                        {formatDateBR(b.expiresAt)}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Ultimas movimentacoes e atalho de clientes */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <section className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 lg:col-span-2">
          <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3.5">
            <h2 className="text-base font-semibold text-[#2C3618]">
              Movimentações recentes de estoque
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('stock', 'movements')}
              className="text-xs font-medium text-[#3D4C20] hover:underline cursor-pointer"
            >
              Histórico completo
            </button>
          </div>

          {movements.length === 0 ? (
            <p className="py-6 text-sm text-[#4E5C2E]">
              Nenhuma movimentação registrada ainda. Experimente abrir um saco para granel ou importar um XML.
            </p>
          ) : (
            <div className="divide-y divide-[#DFD6BE]">
              {movements.slice(0, 5).map((m) => (
                <div
                  key={m.id}
                  className="flex items-center justify-between gap-4 py-3 text-sm"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-[#2C3618]">
                      {m.productName} ({m.variantLabel})
                    </p>
                    <p className="truncate text-xs text-[#4E5C2E]">
                      {m.reason} · por {m.actorName}
                    </p>
                  </div>
                  <span
                    className={`shrink-0 font-mono text-xs font-semibold tabular-nums ${
                      m.quantityDelta >= 0 ? 'text-[#556B2F]' : 'text-[#964427]'
                    }`}
                  >
                    {m.quantityDelta >= 0 ? `+${m.quantityDelta}` : m.quantityDelta}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-[#3D4C20]" />
              <h2 className="text-base font-semibold text-[#2C3618]">
                Atendimento &amp; Cadastro
              </h2>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-[#4E5C2E]">
              Cadastre tutores e produtores rurais com busca automática por CEP, ficha de animais (vacinas e consumo diário de ração) e consentimento LGPD.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('customers')}
            className="mt-5 w-full rounded-lg bg-[#3D4C20] py-2.5 text-sm font-medium text-[#FFFDF7] hover:bg-[#4B5D28] transition-colors cursor-pointer"
          >
            Abrir cadastro de clientes
          </button>
        </section>
      </div>
    </div>
  );
};
