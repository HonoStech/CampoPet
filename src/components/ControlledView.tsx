import React, { useEffect, useState } from 'react';
import { collection, doc, query, serverTimestamp, where } from 'firebase/firestore';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileCheck2,
  ShieldAlert,
} from 'lucide-react';
import { invalidateStoreCatalogCache } from '../lib/catalogCache.ts';
import { needsRecipe, recipeLots } from '../lib/controlledSale.ts';
import { refreshProblem } from '../lib/afterSave.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { db } from '../lib/firebase.ts';
import { formatDocument } from '../lib/fiscalIdentifiers.ts';
import { trackedGetDocs, trackedRunTransaction } from '../lib/queryMetrics.ts';
import { CUSTOMER_SEARCH, SearchPicker } from './SearchPicker.tsx';
import { LIST_STEP, ShowMore } from './ShowMore.tsx';
import {
  calculateRecipeExpiry,
  describeBatchExpiry,
  formatDateBR,
  isBatchExpired,
  makeSafeId,
  sanitizeCsvCell,
  todayIsoDate,
} from '../lib/utils.ts';
import {
  RESTRICTION_LABELS,
  type ControlledDispensing,
  type Customer,
  type Product,
  type ProductBatch,
  type ProductVariant,
} from '../types/domain.ts';

interface ControlledViewProps {
  storeId: string;
  products: Product[];
  batches: ProductBatch[];
  customers: Customer[];
  records: ControlledDispensing[];
  actorUid: string;
  actorName: string;
  /** Baixar do lote por aqui é ajuste de estoque, só do dono. Sem isso, o registro é de uma venda do caixa. */
  canAdjustStock?: boolean;
  readOnly?: boolean;
  onRefresh: () => Promise<void>;
}

export const ControlledView: React.FC<ControlledViewProps> = ({
  storeId,
  products,
  batches,
  customers,
  records,
  actorUid,
  actorName,
  canAdjustStock = false,
  readOnly = false,
  onRefresh,
}) => {
  const restrictedProducts = products.filter((p) => needsRecipe(p.restrictionType));

  const [productId, setProductId] = useState('');
  const [batchId, setBatchId] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [sipeagroNumber, setSipeagroNumber] = useState('');
  const [recipeNumber, setRecipeNumber] = useState('');
  const [continuousUse, setContinuousUse] = useState(false);
  const [recipeIssuedAt, setRecipeIssuedAt] = useState(todayIsoDate());
  const [professionalName, setProfessionalName] = useState('');
  const [professionalRegistry, setProfessionalRegistry] = useState('');

  /** A venda no caixa já baixa o estoque: sem esta resposta, a receita baixaria de novo. */
  const unansweredSale = canAdjustStock ? null : true;
  const [soldAtCounter, setSoldAtCounter] = useState<boolean | null>(unansweredSale);
  const isSold = soldAtCounter === true;
  /** Lotes do produto vendido, inclusive os zerados: as listas da loja só trazem lote com saldo. */
  const [soldLots, setSoldLots] = useState<ProductBatch[]>([]);

  useEffect(() => {
    if (!isSold || !productId) return;
    let isCurrent = true;
    setSoldLots([]);
    trackedGetDocs(query(collection(db, 'stores', storeId, 'batches'), where('productId', '==', productId)), {
      module: 'ControlledView',
      logicalPath: 'stores/{storeId}/batches',
    }).then(
      (snap) => isCurrent && setSoldLots(snap.docs.map((d) => ({ ...(d.data() as ProductBatch), id: d.id }))),
      (err) => isCurrent && setErrorMsg(classifyError(err).userMessage),
    );
    return () => {
      isCurrent = false;
    };
  }, [storeId, productId, isSold]);

  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [shownCount, setShownCount] = useState(LIST_STEP);

  const selectedProduct = restrictedProducts.find((p) => p.id === productId);
  const availableBatches = recipeLots(isSold ? soldLots : batches, productId, isSold);
  const recipeExpiresAt = calculateRecipeExpiry(recipeIssuedAt, continuousUse);

  const handleRegisterDispensing = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    setErrorMsg(null);
    setFeedback(null);

    const prod = selectedProduct;
    const customer = customers.find((c) => c.id === customerId);
    const chosenBatch =
      availableBatches.find((b) => b.id === batchId) || (isSold ? undefined : availableBatches[0]);

    if (!prod || !customer) {
      setErrorMsg('Selecione o produto controlado e o comprador.');
      return;
    }
    if (soldAtCounter === null) {
      setErrorMsg('Diga se esta venda já passou pelo caixa.');
      return;
    }
    if (!chosenBatch) {
      setErrorMsg(
        isSold ? 'Escolha o lote que saiu na venda.' : 'Não há lote válido (não vencido) com saldo para este item.',
      );
      return;
    }
    if (isBatchExpired(recipeExpiresAt)) {
      setErrorMsg(
        `Receita vencida em ${formatDateBR(recipeExpiresAt)} (validade MAPA 837/2025: 30d ou 180d uso contínuo).`,
      );
      return;
    }
    if (
      prod.restrictionType === 'controle_especial' &&
      !sipeagroNumber.trim()
    ) {
      setErrorMsg(
        'Para controle especial (Portaria SDA/MAPA 837/2025), informe o número da notificação SIPEAGRO.',
      );
      return;
    }
    if (!recipeNumber.trim() || !professionalName.trim() || !professionalRegistry.trim()) {
      setErrorMsg('Preencha número da receita, nome e CRMV/CREA do profissional.');
      return;
    }

    const qty = Math.max(1, Number(quantity) || 1);
    if (!isSold && chosenBatch.quantity < qty) {
      setErrorMsg(`Saldo insuficiente no lote ${chosenBatch.batchCode}.`);
      return;
    }

    setSaving(true);
    try {
      const result = await trackedRunTransaction(
        db,
        async (tx) => {
          const batchRef = doc(db, 'stores', storeId, 'batches', chosenBatch.id);
          const freshBatchSnap = await tx.get(batchRef);
          if (!freshBatchSnap.exists()) {
            throw new Error(`Lote ${chosenBatch.batchCode} não encontrado.`);
          }
          const freshBatch = freshBatchSnap.data() as ProductBatch;
          if (!isSold && isBatchExpired(freshBatch.expiresAt)) {
            throw new Error(`Bloqueado: o lote ${freshBatch.batchCode} está vencido.`);
          }
          if (!isSold && (Number(freshBatch.quantity) || 0) < qty) {
            throw new Error(
              `Saldo insuficiente no lote ${freshBatch.batchCode}. Disponível: ${freshBatch.quantity}.`,
            );
          }

          const variantRef = doc(db, 'stores', storeId, 'productVariants', freshBatch.variantId);
          const freshVarSnap = await tx.get(variantRef);
          const freshVar = freshVarSnap.exists()
            ? (freshVarSnap.data() as ProductVariant)
            : null;

          const nextBatchQty = Number((Number(freshBatch.quantity) - qty).toFixed(3));
          tx.set(doc(db, 'stores', storeId, 'controlledDispensing', makeSafeId('ctrl')), {
            productId: prod.id,
            productName: prod.name,
            batchCode: freshBatch.batchCode,
            quantity: qty,
            restrictionType: prod.restrictionType,
            sipeagroNumber: sipeagroNumber.trim().slice(0, 60),
            recipeNumber: recipeNumber.trim().slice(0, 60),
            continuousUse,
            recipeIssuedAt,
            recipeExpiresAt,
            professionalName: professionalName.trim().slice(0, 120),
            professionalRegistry: professionalRegistry.trim().slice(0, 40),
            customerId: customer.id,
            customerName: customer.name,
            customerDocument: customer.document,
            actorUid,
            createdAt: serverTimestamp(),
          });
          if (isSold) return { batchCode: freshBatch.batchCode };

          tx.update(batchRef, {
            quantity: nextBatchQty,
            status: nextBatchQty <= 0 ? 'esgotado' : 'ativo',
            updatedAt: serverTimestamp(),
          });

          if (freshVar) {
            const prevVarQty = Number(freshVar.stockQty) || 0;
            const nextVarQty = Math.max(0, Number((prevVarQty - qty).toFixed(3)));
            tx.update(variantRef, {
              stockQty: nextVarQty,
              updatedAt: serverTimestamp(),
            });
            tx.set(doc(db, 'stores', storeId, 'stockMovements', makeSafeId('mov')), {
              variantId: freshBatch.variantId,
              productId: prod.id,
              productName: prod.name,
              variantLabel: freshVar.label,
              batchId: chosenBatch.id,
              batchCode: freshBatch.batchCode,
              movementType: 'venda_pdv',
              quantityDelta: -qty,
              previousQty: prevVarQty,
              newQty: nextVarQty,
              reason: `Dispensação controlada · Receita ${recipeNumber.trim()} (${professionalRegistry.trim()})`,
              nfeKey: sipeagroNumber.trim(),
              actorUid,
              actorName,
              createdAt: serverTimestamp(),
            });
          }

          return { batchCode: freshBatch.batchCode };
        },
        {
          module: 'ControlledView',
          logicalPath: 'stores/{storeId}/controlledDispensing',
          docsEstimate: 2,
        },
      );

      invalidateStoreCatalogCache(storeId);
      // A próxima retenção é de outra receita: o comprador e o profissional desta não podem ir junto.
      setProductId('');
      setBatchId('');
      setCustomerId('');
      setQuantity(1);
      setSipeagroNumber('');
      setRecipeNumber('');
      setContinuousUse(false);
      setSoldAtCounter(unansweredSale);
      setRecipeIssuedAt(todayIsoDate());
      setProfessionalName('');
      setProfessionalRegistry('');
      const refreshNotice = await refreshProblem(onRefresh);
      setFeedback(
        (isSold
          ? `Receita registrada no lote ${result.batchCode}. O estoque não mudou: a venda no caixa já deu a baixa.`
          : `Retenção registrada e saldo do lote ${result.batchCode} atualizado.`) + refreshNotice,
      );
    } catch (err) {
      if (err instanceof Error && (err.message.includes('Saldo insuficiente') || err.message.includes('vencido') || err.message.includes('não encontrado'))) {
        setErrorMsg(err.message);
      } else {
        setErrorMsg(classifyError(err).userMessage);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleExportCsv = () => {
    const headers = [
      'Produto',
      'Lote',
      'Quantidade',
      'Tipo',
      'SIPEAGRO',
      'Receita',
      'Emissao',
      'ValidadeReceita',
      'Profissional',
      'CRMV_CREA',
      'Comprador',
      'CPF_CNPJ',
    ];
    const rows = records.map((r) => [
      r.productName,
      r.batchCode,
      String(r.quantity),
      r.restrictionType,
      r.sipeagroNumber,
      r.recipeNumber,
      r.recipeIssuedAt,
      r.recipeExpiresAt,
      r.professionalName,
      r.professionalRegistry,
      r.customerName,
      r.customerDocument,
    ]);
    const csv = [headers, ...rows]
      .map((line) => line.map((cell) => sanitizeCsvCell(cell)).join(';'))
      .join('\n');
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `relatorio-controle-especial-${todayIsoDate()}.csv`;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="light-only space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[#2C3618]">
            Controle Especial &amp; Receituários (MAPA 837/2025)
          </h1>
          <p className="mt-1 text-sm text-[#4E5C2E]">
            Escrituração de medicamentos sob controle especial (SIPEAGRO), prescrição veterinária e receituário agronômico.
          </p>
        </div>
        <button
          type="button"
          onClick={handleExportCsv}
          disabled={records.length === 0}
          className="inline-flex items-center gap-2 rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-4 py-2 text-xs font-semibold text-[#2C3618] hover:bg-[#F1EBDB] disabled:opacity-50 cursor-pointer whitespace-nowrap"
        >
          <Download className="h-4 w-4 text-[#3D4C20]" />
          Exportar relatório MAPA (CSV)
        </button>
      </div>

      <div className="rounded-xl border border-[#DFD6BE] bg-[#F8E9DF]/60 p-4 text-xs text-[#2C3618] flex items-start gap-2.5">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#964427]" />
        <p className="leading-relaxed">
          <strong>Conformidade regulatória:</strong> produtos marcados como prescrição veterinária, controle especial ou agrotóxico ficam bloqueados para pagamento on-line (exibem &quot;Consultar na loja&quot;). A retenção da notificação de receita SIPEAGRO vale 30 dias (ou 180 dias para uso contínuo), com guarda mínima de 2 anos. As regras devem ser validadas pelo responsável técnico da loja.
        </p>
      </div>

      {feedback && (
        <div className="flex items-center gap-2 rounded-lg border border-[#556B2F]/30 bg-[#EBF0DB] px-4 py-3 text-sm text-[#3D4C20]">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          {feedback}
        </div>
      )}

      {errorMsg && (
        <div className="flex items-center gap-2 rounded-lg border border-[#B55835]/30 bg-[#F8E9DF] px-4 py-3 text-sm text-[#964427]">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {errorMsg}
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Formulario de retencao */}
        <form
          onSubmit={handleRegisterDispensing}
          className="lg:col-span-5 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5 space-y-3.5"
        >
          <h2 className="flex items-center gap-2 text-base font-semibold text-[#2C3618]">
            <FileCheck2 className="h-4 w-4 text-[#3D4C20]" />
            Registrar retenção de receita
          </h2>

          <div>
            <SearchPicker
              label="Produto restrito *"
              placeholder="Nome do produto"
              items={restrictedProducts}
              textOf={(p) => p.name}
              value={productId}
              onChange={(id) => {
                setProductId(id);
                setBatchId('');
              }}
            />
            {selectedProduct && (
              <p className="mt-1 text-xs text-[#964427]">
                {RESTRICTION_LABELS[selectedProduct.restrictionType]}
              </p>
            )}
          </div>

          {canAdjustStock ? (
            <fieldset>
              <legend className="text-xs font-medium text-[#4E5C2E]">Esta venda já passou pelo caixa? *</legend>
              <div className="mt-1 grid grid-cols-1 gap-2 sm:grid-cols-2">
                {[
                  { value: true, label: 'Sim', detail: 'O estoque já foi baixado na venda.' },
                  { value: false, label: 'Não', detail: 'Baixar do lote agora.' },
                ].map(({ value, label, detail }) => (
                  <label
                    key={label}
                    className="flex cursor-pointer items-start gap-2 rounded-lg border border-[#DFD6BE] px-3 py-2 text-xs text-[#2C3618]"
                  >
                    <input
                      type="radio"
                      name="sold-at-counter"
                      required
                      checked={soldAtCounter === value}
                      onChange={() => {
                        setSoldAtCounter(value);
                        setBatchId('');
                      }}
                      className="mt-0.5 h-4 w-4 accent-[#3D4C20]"
                    />
                    <span>
                      <span className="block font-semibold">{label}</span>
                      <span className="text-[#4E5C2E]">{detail}</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          ) : (
            <p className="text-xs text-[#4E5C2E]">Registre a receita de uma venda que já passou pelo caixa: o estoque foi baixado lá.</p>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="recipe-lot" className="block text-xs font-medium text-[#4E5C2E]">
                {isSold ? 'Lote que saiu na venda *' : 'Lote, o que vence antes primeiro *'}
              </label>
              <select
                id="recipe-lot"
                value={batchId || (isSold ? '' : availableBatches[0]?.id) || ''}
                onChange={(e) => setBatchId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-2 text-xs text-[#2C3618]"
              >
                {availableBatches.length === 0 ? (
                  <option value="">Sem lote disponível</option>
                ) : (
                  <>
                    {isSold && <option value="">Escolha o lote</option>}
                    {availableBatches.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.batchCode} (Saldo {b.quantity} · {describeBatchExpiry(b.expiresAt)})
                      </option>
                    ))}
                  </>
                )}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-[#4E5C2E]">
                Quantidade *
              </label>
              <input
                type="number"
                min={1}
                value={quantity}
                onChange={(e) => setQuantity(Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm text-[#2C3618] tabular-nums"
              />
            </div>
          </div>

          <SearchPicker {...CUSTOMER_SEARCH} label="Comprador *" items={customers} value={customerId} onChange={setCustomerId} />

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-[#4E5C2E]">
                Nº Notificação SIPEAGRO
              </label>
              <input
                type="text"
                placeholder="Ex: SIPEAGRO-2026-00412"
                value={sipeagroNumber}
                onChange={(e) => setSipeagroNumber(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-xs font-mono text-[#2C3618]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#4E5C2E]">
                Nº da receita / seriada *
              </label>
              <input
                type="text"
                required
                placeholder="Ex: 01010-001-26"
                value={recipeNumber}
                onChange={(e) => setRecipeNumber(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-xs font-mono text-[#2C3618]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#4E5C2E]">
                Veterinário / Agrônomo *
              </label>
              <input
                type="text"
                required
                value={professionalName}
                onChange={(e) => setProfessionalName(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm text-[#2C3618]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#4E5C2E]">
                CRMV / CREA *
              </label>
              <input
                type="text"
                required
                placeholder="CRMV-SP 12345"
                value={professionalRegistry}
                onChange={(e) => setProfessionalRegistry(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm font-mono text-[#2C3618]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#4E5C2E]">
                Emissão da receita
              </label>
              <input
                type="date"
                value={recipeIssuedAt}
                onChange={(e) => setRecipeIssuedAt(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-xs text-[#2C3618]"
              />
            </div>
            <div className="flex flex-col justify-end">
              <label className="flex items-center gap-2 text-xs text-[#2C3618] cursor-pointer pb-2">
                <input
                  type="checkbox"
                  checked={continuousUse}
                  onChange={(e) => setContinuousUse(e.target.checked)}
                  className="h-4 w-4 accent-[#3D4C20]"
                />
                Uso contínuo (180d)
              </label>
            </div>
          </div>

          <p className="text-xs text-[#4E5C2E] tabular-nums">
            Validade legal calculada:{' '}
            <strong className="text-[#2C3618]">
              {formatDateBR(recipeExpiresAt)}
            </strong>
          </p>

          <button
            type="submit"
            disabled={saving || readOnly}
            className="w-full rounded-lg bg-[#3D4C20] py-2.5 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] disabled:opacity-60 cursor-pointer"
          >
            {readOnly
              ? 'Disponível apenas para equipe autenticada'
              : saving
                ? 'Registrando...'
                : isSold
                  ? 'Registrar receita'
                  : 'Registrar receita e baixar lote'}
          </button>
        </form>

        {/* Livro de movimentacao */}
        <div className="lg:col-span-7 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
          <h2 className="text-base font-semibold text-[#2C3618]">
            Livro de movimentação de controle especial ({records.length})
          </h2>
          {records.length === 0 ? (
            <p className="py-8 text-sm text-[#4E5C2E]">
              Nenhuma dispensação controlada registrada até o momento.
            </p>
          ) : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#DFD6BE] text-[#4E5C2E]">
                  <tr>
                    <th className="py-2 pr-3">Produto / Lote</th>
                    <th className="py-2 pr-3">Receita / SIPEAGRO</th>
                    <th className="py-2 pr-3">Profissional</th>
                    <th className="py-2">Comprador</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DFD6BE]">
                  {records.slice(0, shownCount).map((r) => (
                    <tr key={r.id}>
                      <td className="py-3 pr-3">
                        <p className="font-medium text-[#2C3618]">
                          {r.productName}
                        </p>
                        <p className="font-mono text-[#4E5C2E]">
                          Lote {r.batchCode} · Qtde {r.quantity}
                        </p>
                      </td>
                      <td className="py-3 pr-3 font-mono">
                        <p className="text-[#2C3618]">{r.recipeNumber}</p>
                        <p className="text-[#4E5C2E]">
                          {r.sipeagroNumber || 'Prescrição comum'} · Vál.{' '}
                          {formatDateBR(r.recipeExpiresAt)}
                        </p>
                      </td>
                      <td className="py-3 pr-3">
                        <p className="text-[#2C3618]">{r.professionalName}</p>
                        <p className="font-mono text-[#4E5C2E]">
                          {r.professionalRegistry}
                        </p>
                      </td>
                      <td className="py-3">
                        <p className="text-[#2C3618]">{r.customerName}</p>
                        <p className="font-mono text-[#4E5C2E]">
                          {formatDocument(r.customerDocument)}
                        </p>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <ShowMore total={records.length} shown={shownCount} onMore={setShownCount} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
