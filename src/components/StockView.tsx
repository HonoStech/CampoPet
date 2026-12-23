import React, { useEffect, useState } from 'react';
import {
  doc,
  serverTimestamp,
} from 'firebase/firestore';
import {
  AlertTriangle,
  ArrowRightLeft,
  CalendarClock,
  CheckCircle2,
  ClipboardList,
  FileSpreadsheet,
  PackageCheck,
  Plus,
  Scale,
  TrendingUp,
  Upload,
  X,
} from 'lucide-react';
import { invalidateStoreCatalogCache } from '../lib/catalogCache.ts';
import { db, handleFirestoreError, OperationType } from '../lib/firebase.ts';
import { trackedRunTransaction } from '../lib/queryMetrics.ts';
import {
  parseNfeSupplierXml,
  SAMPLE_SUPPLIER_NFE_XML,
  type ParsedNfeDocument,
} from '../lib/nfeXmlParser.ts';
import {
  addDaysIsoDate,
  calculateAbcCurve,
  daysUntil,
  formatBRL,
  formatDateBR,
  formatKg,
  isBatchExpired,
  makeSafeId,
  sortBatchesFefo,
  todayIsoDate,
} from '../lib/utils.ts';
import type {
  ProductBatch,
  ProductVariant,
  StockMovement,
} from '../types/domain.ts';

export type StockTab = 'balances' | 'batches' | 'xml' | 'abc' | 'movements';

interface StockViewProps {
  storeId: string;
  variants: ProductVariant[];
  batches: ProductBatch[];
  movements: StockMovement[];
  actorUid: string;
  actorName: string;
  initialTab?: StockTab;
  readOnly?: boolean;
  onRefresh: () => Promise<void>;
}

export const StockView: React.FC<StockViewProps> = ({
  storeId,
  variants,
  batches,
  movements,
  actorUid,
  actorName,
  initialTab = 'balances',
  readOnly = false,
  onRefresh,
}) => {
  const [activeTab, setActiveTab] = useState<StockTab>(initialTab);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Modal Conversao Saco Fechado -> Granel
  const [bulkModalVariant, setBulkModalVariant] = useState<ProductVariant | null>(
    null,
  );
  const [bagsToConvert, setBagsToConvert] = useState(1);
  const [selectedSourceBatchId, setSelectedSourceBatchId] = useState('');

  // Modal Ajuste de Inventario
  const [adjustVariant, setAdjustVariant] = useState<ProductVariant | null>(null);
  const [adjustNewQty, setAdjustNewQty] = useState(0);
  const [adjustReason, setAdjustReason] = useState('');

  // Modal Novo Lote Manual
  const [showNewBatchModal, setShowNewBatchModal] = useState(false);
  const [newBatchForm, setNewBatchForm] = useState({
    variantId: variants[0]?.id || '',
    batchCode: '',
    expiresAt: addDaysIsoDate(todayIsoDate(), 180),
    quantity: 10,
    supplierName: '',
    nfeNumber: '',
  });

  // Importacao XML NF-e Fornecedor
  const [parsedXml, setParsedXml] = useState<ParsedNfeDocument | null>(null);
  const [xmlMappings, setXmlMappings] = useState<Record<number, string>>({});

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  const bulkVariants = variants.filter(
    (v) => v.isBulk && v.bulkSourceVariantId,
  );
  const sortedBatches = sortBatchesFefo(batches);
  const abcRows = calculateAbcCurve(variants);
  const purchaseSuggestions = variants.filter(
    (v) => v.active && v.stockQty <= v.minStock,
  );

  const openBulkConversionModal = (bulkVar: ProductVariant) => {
    setErrorMsg(null);
    setFeedback(null);
    setBulkModalVariant(bulkVar);
    setBagsToConvert(1);
    const validFefoBatches = sortBatchesFefo(
      batches.filter(
        (b) =>
          b.variantId === bulkVar.bulkSourceVariantId &&
          b.quantity > 0 &&
          !isBatchExpired(b.expiresAt),
      ),
    );
    setSelectedSourceBatchId(validFefoBatches[0]?.id || '');
  };

  const handleConfirmBulkConversion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bulkModalVariant) return;
    const sourceVar = variants.find(
      (v) => v.id === bulkModalVariant.bulkSourceVariantId,
    );
    if (!sourceVar) {
      setErrorMsg('Saco fechado de origem não encontrado.');
      return;
    }

    const qtyBags = Math.max(1, Math.floor(bagsToConvert));
    if (sourceVar.stockQty < qtyBags) {
      setErrorMsg(
        `Saldo insuficiente de ${sourceVar.label}. Disponível: ${sourceVar.stockQty}.`,
      );
      return;
    }

    const batchDoc = batches.find((b) => b.id === selectedSourceBatchId);
    if (batchDoc && isBatchExpired(batchDoc.expiresAt)) {
      setErrorMsg('Bloqueado: o lote selecionado já está vencido.');
      return;
    }
    if (batchDoc && batchDoc.quantity < qtyBags) {
      setErrorMsg(
        `O lote ${batchDoc.batchCode} possui apenas ${batchDoc.quantity} unidades.`,
      );
      return;
    }

    const kgAdded = Number((qtyBags * sourceVar.packWeightKg).toFixed(3));
    setSaving(true);
    setErrorMsg(null);

    try {
      await trackedRunTransaction(
        db,
        async (tx) => {
          const sourceRef = doc(db, 'stores', storeId, 'productVariants', sourceVar.id);
          const bulkRef = doc(db, 'stores', storeId, 'productVariants', bulkModalVariant.id);
          const batchRef = selectedSourceBatchId
            ? doc(db, 'stores', storeId, 'batches', selectedSourceBatchId)
            : null;

          const [freshSourceSnap, freshBulkSnap, freshBatchSnap] = await Promise.all([
            tx.get(sourceRef),
            tx.get(bulkRef),
            batchRef ? tx.get(batchRef) : Promise.resolve(null),
          ]);

          if (!freshSourceSnap.exists()) {
            throw new Error('Saco fechado de origem não encontrado.');
          }
          if (!freshBulkSnap.exists()) {
            throw new Error('Variação a granel não encontrada.');
          }

          const freshSource = freshSourceSnap.data() as ProductVariant;
          const freshBulk = freshBulkSnap.data() as ProductVariant;
          const prevSourceQty = Number(freshSource.stockQty) || 0;
          const prevBulkQty = Number(freshBulk.stockQty) || 0;

          if (prevSourceQty < qtyBags) {
            throw new Error(
              `Saldo insuficiente de ${freshSource.label}. Disponível: ${prevSourceQty}.`,
            );
          }

          let freshBatch: ProductBatch | null = null;
          if (batchRef && freshBatchSnap) {
            if (!freshBatchSnap.exists()) {
              throw new Error('O lote selecionado não existe mais.');
            }
            freshBatch = freshBatchSnap.data() as ProductBatch;
            if (isBatchExpired(freshBatch.expiresAt)) {
              throw new Error('Bloqueado: o lote selecionado já está vencido.');
            }
            if ((Number(freshBatch.quantity) || 0) < qtyBags) {
              throw new Error(
                `O lote ${freshBatch.batchCode} possui apenas ${freshBatch.quantity} unidades.`,
              );
            }
          }

          const newSourceQty = Number((prevSourceQty - qtyBags).toFixed(3));
          const newBulkQty = Number((prevBulkQty + kgAdded).toFixed(3));

          tx.update(sourceRef, {
            stockQty: newSourceQty,
            updatedAt: serverTimestamp(),
          });

          tx.update(bulkRef, {
            stockQty: newBulkQty,
            updatedAt: serverTimestamp(),
          });

          if (batchRef && freshBatch) {
            const nextBatchQty = Number(((Number(freshBatch.quantity) || 0) - qtyBags).toFixed(3));
            tx.update(batchRef, {
              quantity: nextBatchQty,
              status: nextBatchQty <= 0 ? 'esgotado' : 'ativo',
              updatedAt: serverTimestamp(),
            });
          }

          tx.set(doc(db, 'stores', storeId, 'stockMovements', makeSafeId('mov')), {
            variantId: sourceVar.id,
            productId: freshSource.productId,
            productName: freshSource.productName,
            variantLabel: freshSource.label,
            batchId: batchRef ? selectedSourceBatchId : '',
            batchCode: freshBatch?.batchCode || '',
            movementType: 'conversao_granel_saida',
            quantityDelta: -qtyBags,
            previousQty: prevSourceQty,
            newQty: newSourceQty,
            reason: `Abertura de ${qtyBags}x ${freshSource.label} para granel (+${kgAdded} kg)`,
            nfeKey: '',
            actorUid,
            actorName,
            createdAt: serverTimestamp(),
          });

          tx.set(doc(db, 'stores', storeId, 'stockMovements', makeSafeId('mov')), {
            variantId: bulkModalVariant.id,
            productId: freshBulk.productId,
            productName: freshBulk.productName,
            variantLabel: freshBulk.label,
            batchId: batchRef ? selectedSourceBatchId : '',
            batchCode: freshBatch?.batchCode || '',
            movementType: 'conversao_granel_entrada',
            quantityDelta: kgAdded,
            previousQty: prevBulkQty,
            newQty: newBulkQty,
            reason: `Entrada a granel via conversão de ${qtyBags}x ${freshSource.label}`,
            nfeKey: '',
            actorUid,
            actorName,
            createdAt: serverTimestamp(),
          });
        },
        {
          module: 'StockView',
          logicalPath: 'stores/{storeId}/bulkConversion',
          docsEstimate: selectedSourceBatchId ? 3 : 2,
        },
      );

      invalidateStoreCatalogCache(storeId);
      setBulkModalVariant(null);
      setFeedback(
        `Conversão concluída: -${qtyBags}x ${sourceVar.label} e +${formatKg(kgAdded)} no granel.`,
      );
      await onRefresh();
    } catch (err) {
      if (
        err instanceof Error &&
        /(insuficiente|vencido|apenas|não encontrad|não existe)/i.test(err.message)
      ) {
        setErrorMsg(err.message);
      } else {
        handleFirestoreError(err, OperationType.WRITE, 'bulkConversion');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmAdjustment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustVariant || adjustReason.trim().length < 3) {
      setErrorMsg('Informe o motivo do ajuste de inventário.');
      return;
    }

    const nextQty = Math.max(0, Number(adjustNewQty) || 0);
    setSaving(true);
    setErrorMsg(null);
    try {
      await trackedRunTransaction(
        db,
        async (tx) => {
          const variantRef = doc(db, 'stores', storeId, 'productVariants', adjustVariant.id);
          const freshSnap = await tx.get(variantRef);
          if (!freshSnap.exists()) {
            throw new Error('Variação não encontrada para ajuste.');
          }
          const freshVar = freshSnap.data() as ProductVariant;
          const prevQty = Number(freshVar.stockQty) || 0;
          const delta = Number((nextQty - prevQty).toFixed(3));

          tx.update(variantRef, {
            stockQty: nextQty,
            updatedAt: serverTimestamp(),
          });
          tx.set(doc(db, 'stores', storeId, 'stockMovements', makeSafeId('mov')), {
            variantId: adjustVariant.id,
            productId: freshVar.productId,
            productName: freshVar.productName,
            variantLabel: freshVar.label,
            batchId: '',
            batchCode: '',
            movementType: 'ajuste_inventario',
            quantityDelta: delta,
            previousQty: prevQty,
            newQty: nextQty,
            reason: adjustReason.trim().slice(0, 240),
            nfeKey: '',
            actorUid,
            actorName,
            createdAt: serverTimestamp(),
          });
        },
        {
          module: 'StockView',
          logicalPath: 'stores/{storeId}/stockAdjustment',
          docsEstimate: 1,
        },
      );
      invalidateStoreCatalogCache(storeId);
      setAdjustVariant(null);
      setFeedback('Inventário ajustado e registrado no histórico.');
      await onRefresh();
    } catch (err) {
      if (err instanceof Error && /não encontrada/i.test(err.message)) {
        setErrorMsg(err.message);
      } else {
        handleFirestoreError(err, OperationType.WRITE, 'stockAdjustment');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleCreateBatch = async (e: React.FormEvent) => {
    e.preventDefault();
    const variant = variants.find((v) => v.id === newBatchForm.variantId);
    if (!variant || !newBatchForm.batchCode.trim()) return;
    const qty = Math.max(0.1, Number(newBatchForm.quantity) || 0);

    setSaving(true);
    setErrorMsg(null);
    try {
      await trackedRunTransaction(
        db,
        async (tx) => {
          const variantRef = doc(db, 'stores', storeId, 'productVariants', variant.id);
          const freshSnap = await tx.get(variantRef);
          if (!freshSnap.exists()) {
            throw new Error('Variação não encontrada.');
          }
          const freshVar = freshSnap.data() as ProductVariant;
          const prevQty = Number(freshVar.stockQty) || 0;
          const newQty = Number((prevQty + qty).toFixed(3));
          const batchId = makeSafeId('lot');
          const expired = isBatchExpired(newBatchForm.expiresAt);

          tx.set(doc(db, 'stores', storeId, 'batches', batchId), {
            variantId: variant.id,
            productId: freshVar.productId,
            productName: freshVar.productName,
            variantLabel: freshVar.label,
            batchCode: newBatchForm.batchCode.trim().slice(0, 60),
            expiresAt: newBatchForm.expiresAt,
            quantity: qty,
            initialQty: qty,
            costPrice: freshVar.costPrice,
            supplierName: newBatchForm.supplierName.trim().slice(0, 120),
            nfeNumber: newBatchForm.nfeNumber.trim().slice(0, 30),
            status: expired ? 'vencido' : 'ativo',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });

          tx.update(variantRef, {
            stockQty: newQty,
            updatedAt: serverTimestamp(),
          });

          tx.set(doc(db, 'stores', storeId, 'stockMovements', makeSafeId('mov')), {
            variantId: variant.id,
            productId: freshVar.productId,
            productName: freshVar.productName,
            variantLabel: freshVar.label,
            batchId,
            batchCode: newBatchForm.batchCode.trim().slice(0, 60),
            movementType: 'entrada_manual',
            quantityDelta: qty,
            previousQty: prevQty,
            newQty,
            reason: `Entrada manual do lote ${newBatchForm.batchCode.trim()}`,
            nfeKey: '',
            actorUid,
            actorName,
            createdAt: serverTimestamp(),
          });
        },
        {
          module: 'StockView',
          logicalPath: 'stores/{storeId}/batches',
          docsEstimate: 1,
        },
      );
      invalidateStoreCatalogCache(storeId);
      setShowNewBatchModal(false);
      setFeedback(`Lote ${newBatchForm.batchCode} cadastrado com sucesso.`);
      await onRefresh();
    } catch (err) {
      if (err instanceof Error && /não encontrada/i.test(err.message)) {
        setErrorMsg(err.message);
      } else {
        handleFirestoreError(err, OperationType.WRITE, 'batches');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleWriteOffExpiredBatch = async (b: ProductBatch) => {
    const variant = variants.find((v) => v.id === b.variantId);
    if (!variant || b.quantity <= 0) return;

    setSaving(true);
    setErrorMsg(null);
    try {
      await trackedRunTransaction(
        db,
        async (tx) => {
          const batchRef = doc(db, 'stores', storeId, 'batches', b.id);
          const variantRef = doc(db, 'stores', storeId, 'productVariants', variant.id);
          const [freshBatchSnap, freshVarSnap] = await Promise.all([
            tx.get(batchRef),
            tx.get(variantRef),
          ]);
          if (!freshBatchSnap.exists()) {
            throw new Error(`Lote ${b.batchCode} não encontrado.`);
          }
          const freshBatch = freshBatchSnap.data() as ProductBatch;
          const writeOffQty = Number(freshBatch.quantity) || 0;
          if (writeOffQty <= 0) {
            throw new Error(`O lote ${b.batchCode} já foi baixado.`);
          }
          if (!freshVarSnap.exists()) {
            throw new Error('Variação associada ao lote não encontrada.');
          }
          const freshVar = freshVarSnap.data() as ProductVariant;
          const prevVarQty = Number(freshVar.stockQty) || 0;
          const newVariantQty = Math.max(
            0,
            Number((prevVarQty - writeOffQty).toFixed(3)),
          );

          tx.update(batchRef, {
            quantity: 0,
            status: 'vencido',
            updatedAt: serverTimestamp(),
          });

          tx.update(variantRef, {
            stockQty: newVariantQty,
            updatedAt: serverTimestamp(),
          });

          tx.set(doc(db, 'stores', storeId, 'stockMovements', makeSafeId('mov')), {
            variantId: variant.id,
            productId: freshVar.productId,
            productName: freshVar.productName,
            variantLabel: freshVar.label,
            batchId: b.id,
            batchCode: freshBatch.batchCode,
            movementType: 'perda_vencimento',
            quantityDelta: -writeOffQty,
            previousQty: prevVarQty,
            newQty: newVariantQty,
            reason: `Baixa de lote vencido (${freshBatch.batchCode} · venc. ${formatDateBR(freshBatch.expiresAt)})`,
            nfeKey: '',
            actorUid,
            actorName,
            createdAt: serverTimestamp(),
          });
        },
        {
          module: 'StockView',
          logicalPath: 'stores/{storeId}/writeOffBatch',
          docsEstimate: 2,
        },
      );
      invalidateStoreCatalogCache(storeId);
      setFeedback(`Lote vencido ${b.batchCode} baixado do estoque.`);
      await onRefresh();
    } catch (err) {
      if (
        err instanceof Error &&
        /(já foi baixado|não encontrad)/i.test(err.message)
      ) {
        setErrorMsg(err.message);
      } else {
        handleFirestoreError(err, OperationType.WRITE, 'writeOffBatch');
      }
    } finally {
      setSaving(false);
    }
  };

  const processXmlText = (xmlText: string) => {
    setErrorMsg(null);
    setFeedback(null);
    try {
      const parsed = parseNfeSupplierXml(xmlText);
      setParsedXml(parsed);
      const autoMap: Record<number, string> = {};
      parsed.items.forEach((item, idx) => {
        const match = variants.find(
          (v) =>
            (item.gtin && v.barcode === item.gtin) ||
            (item.supplierCode && v.sku === item.supplierCode),
        );
        if (match) {
          autoMap[idx] = match.id;
        }
      });
      setXmlMappings(autoMap);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Erro ao interpretar XML.',
      );
    }
  };

  const handleXmlFileUpload = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    processXmlText(text);
  };

  const handleConfirmXmlEntry = async () => {
    if (!parsedXml) return;
    const mappedEntries = parsedXml.items
      .map((item, idx) => ({
        item,
        variant: variants.find((v) => v.id === xmlMappings[idx]),
      }))
      .filter(
        (pair): pair is { item: typeof pair.item; variant: ProductVariant } =>
          !!pair.variant && pair.item.quantity > 0,
      );

    if (mappedEntries.length === 0) {
      setErrorMsg('Vincule ao menos 1 item do XML a uma variação cadastrada.');
      return;
    }

    const uniqueVariantIds = Array.from(
      new Set(mappedEntries.map((entry) => entry.variant.id)),
    );

    setSaving(true);
    setErrorMsg(null);
    try {
      await trackedRunTransaction(
        db,
        async (tx) => {
          // Read every unique mapped variant fresh inside the transaction so multiple
          // XML lines pointing to the same variant accumulate cleanly instead of overwriting.
          const freshVariants = new Map<string, ProductVariant>();
          const runningQty = new Map<string, number>();

          for (const vid of uniqueVariantIds) {
            const vRef = doc(db, 'stores', storeId, 'productVariants', vid);
            const snap = await tx.get(vRef);
            if (!snap.exists()) {
              throw new Error(`Variação vinculada (${vid}) não encontrada.`);
            }
            const data = snap.data() as ProductVariant;
            freshVariants.set(vid, data);
            runningQty.set(vid, Number(data.stockQty) || 0);
          }

          for (const { item, variant } of mappedEntries) {
            const freshVar = freshVariants.get(variant.id)!;
            const prevQty = runningQty.get(variant.id) ?? 0;
            const nextQty = Number((prevQty + item.quantity).toFixed(3));
            runningQty.set(variant.id, nextQty);

            const batchId = makeSafeId('lot');
            const expiresAt =
              item.expiresAt || addDaysIsoDate(todayIsoDate(), 365);

            tx.set(doc(db, 'stores', storeId, 'batches', batchId), {
              variantId: variant.id,
              productId: freshVar.productId,
              productName: freshVar.productName,
              variantLabel: freshVar.label,
              batchCode: item.batchCode || `NF-${parsedXml.nfeNumber}`,
              expiresAt,
              quantity: item.quantity,
              initialQty: item.quantity,
              costPrice: item.unitCost || freshVar.costPrice,
              supplierName: parsedXml.supplierName.slice(0, 120),
              nfeNumber: parsedXml.nfeNumber.slice(0, 30),
              status: isBatchExpired(expiresAt) ? 'vencido' : 'ativo',
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });

            tx.set(doc(db, 'stores', storeId, 'stockMovements', makeSafeId('mov')), {
              variantId: variant.id,
              productId: freshVar.productId,
              productName: freshVar.productName,
              variantLabel: freshVar.label,
              batchId,
              batchCode: item.batchCode || `NF-${parsedXml.nfeNumber}`,
              movementType: 'entrada_xml',
              quantityDelta: item.quantity,
              previousQty: prevQty,
              newQty: nextQty,
              reason: `Importação NF-e #${parsedXml.nfeNumber} (${parsedXml.supplierName.slice(0, 40)})`,
              nfeKey: parsedXml.nfeKey.slice(0, 60),
              actorUid,
              actorName,
              createdAt: serverTimestamp(),
            });
          }

          for (const vid of uniqueVariantIds) {
            tx.update(doc(db, 'stores', storeId, 'productVariants', vid), {
              stockQty: runningQty.get(vid) ?? 0,
              updatedAt: serverTimestamp(),
            });
          }
        },
        {
          module: 'StockView',
          logicalPath: 'stores/{storeId}/xmlImport',
          docsEstimate: uniqueVariantIds.length,
        },
      );

      invalidateStoreCatalogCache(storeId);
      setParsedXml(null);
      setFeedback(
        `NF-e #${parsedXml.nfeNumber} importada: ${mappedEntries.length} item(ns) lançados em estoque e lote.`,
      );
      await onRefresh();
    } catch (err) {
      if (err instanceof Error && /não encontrada/i.test(err.message)) {
        setErrorMsg(err.message);
      } else {
        handleFirestoreError(err, OperationType.WRITE, 'xmlImport');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-[#2C3618]">
            Estoque, Granel, Lotes FEFO e XML
          </h1>
          <p className="mt-1 text-sm text-[#4E5C2E]">
            Conversão de saco fechado para granel, saída FEFO (primeiro que vence), entrada por XML e Curva ABC.
          </p>
        </div>
        {!readOnly && (
          <button
            type="button"
            onClick={() => {
              setNewBatchForm({
                ...newBatchForm,
                variantId: variants[0]?.id || '',
              });
              setShowNewBatchModal(true);
            }}
            className="inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-4 py-2 text-sm font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] whitespace-nowrap cursor-pointer"
          >
            <Plus className="h-4 w-4" />
            Novo lote manual
          </button>
        )}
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

      {/* Abas de estoque */}
      <div className="flex flex-wrap items-center gap-1 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-1.5">
        {[
          { id: 'balances', label: 'Saldos & Granel', icon: Scale },
          { id: 'batches', label: 'Lotes e Validade (FEFO)', icon: CalendarClock },
          { id: 'xml', label: 'Importar XML Fornecedor', icon: FileSpreadsheet },
          { id: 'abc', label: 'Curva ABC & Compras', icon: TrendingUp },
          { id: 'movements', label: 'Movimentações', icon: ClipboardList },
        ].map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id as StockTab)}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                active
                  ? 'bg-[#3D4C20] text-[#FFFDF7]'
                  : 'text-[#4E5C2E] hover:bg-[#F1EBDB] hover:text-[#2C3618]'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* ABA 1: Saldos e Granel */}
      {activeTab === 'balances' && (
        <div className="space-y-4">
          {!readOnly && bulkVariants.length > 0 && (
            <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h2 className="text-base font-semibold text-[#2C3618]">
                    Conversão rápida para venda a granel (kg)
                  </h2>
                  <p className="text-xs text-[#4E5C2E]">
                    Abra um saco fechado do lote FEFO para abastecer o estoque fracionado por quilo.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {bulkVariants.map((bv) => (
                    <button
                      key={bv.id}
                      type="button"
                      onClick={() => openBulkConversionModal(bv)}
                      className="inline-flex items-center gap-2 rounded-lg bg-[#B55835] px-3.5 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#964427] whitespace-nowrap cursor-pointer"
                    >
                      <ArrowRightLeft className="h-3.5 w-3.5" />
                      Abrir saco → {bv.productName.split(' ').slice(0, 3).join(' ')}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[#DFD6BE] bg-[#FAF6EC] text-xs font-medium text-[#4E5C2E]">
                <tr>
                  <th className="px-4 py-3">Produto / Embalagem</th>
                  <th className="px-4 py-3">SKU / EAN</th>
                  <th className="px-4 py-3 text-right">Saldo atual</th>
                  <th className="px-4 py-3 text-right">Mínimo</th>
                  <th className="px-4 py-3 text-right">Preço venda</th>
                  <th className="px-4 py-3 text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DFD6BE]">
                {variants.map((v) => {
                  const isLow = v.stockQty <= v.minStock;
                  return (
                    <tr key={v.id} className="hover:bg-[#FAF6EC]">
                      <td className="px-4 py-3">
                        <p className="font-medium text-[#2C3618]">
                          {v.productName}
                        </p>
                        <p className="text-xs text-[#4E5C2E]">
                          {v.label} {v.isBulk ? '· Fracionado (kg)' : ''}
                        </p>
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-[#4E5C2E]">
                        <p>{v.sku}</p>
                        <p>{v.barcode || '—'}</p>
                      </td>
                      <td
                        className={`px-4 py-3 text-right font-semibold tabular-nums ${
                          isLow ? 'text-[#964427]' : 'text-[#2C3618]'
                        }`}
                      >
                        {v.isBulk ? formatKg(v.stockQty) : `${v.stockQty} un`}
                        {isLow && (
                          <span className="block text-[11px] font-normal">
                            Abaixo do mínimo
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right text-xs text-[#4E5C2E] tabular-nums">
                        {v.isBulk ? formatKg(v.minStock) : `${v.minStock} un`}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-[#2C3618]">
                        {formatBRL(v.salePrice)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {readOnly ? (
                          <span className="text-xs text-[#687745]">Somente leitura</span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setAdjustVariant(v);
                              setAdjustNewQty(v.stockQty);
                              setAdjustReason('');
                              setErrorMsg(null);
                            }}
                            className="rounded-md border border-[#DFD6BE] px-2.5 py-1 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer whitespace-nowrap"
                          >
                            Ajustar inventário
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ABA 2: Lotes e Validade FEFO */}
      {activeTab === 'batches' && (
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-[#DFD6BE] bg-[#FAF6EC] text-xs font-medium text-[#4E5C2E]">
              <tr>
                <th className="px-4 py-3">Ordem FEFO / Lote</th>
                <th className="px-4 py-3">Produto / Embalagem</th>
                <th className="px-4 py-3">Validade</th>
                <th className="px-4 py-3 text-right">Saldo do lote</th>
                <th className="px-4 py-3">Situação</th>
                <th className="px-4 py-3 text-right">Ação</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#DFD6BE]">
              {sortedBatches.map((b, idx) => {
                const days = daysUntil(b.expiresAt);
                const expired = days < 0;
                const expiringSoon = !expired && days <= 30;
                return (
                  <tr key={b.id} className="hover:bg-[#FAF6EC]">
                    <td className="px-4 py-3 font-mono text-xs">
                      <span className="font-semibold text-[#2C3618]">
                        #{idx + 1} · {b.batchCode}
                      </span>
                      {b.nfeNumber && (
                        <p className="text-[#4E5C2E]">NF-e {b.nfeNumber}</p>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-medium text-[#2C3618]">
                        {b.productName}
                      </p>
                      <p className="text-xs text-[#4E5C2E]">
                        {b.variantLabel} · {b.supplierName || 'Fornecedor não inf.'}
                      </p>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs tabular-nums text-[#2C3618]">
                      {formatDateBR(b.expiresAt)}
                    </td>
                    <td className="px-4 py-3 text-right font-semibold tabular-nums text-[#2C3618]">
                      {b.quantity}
                    </td>
                    <td className="px-4 py-3 text-xs">
                      {b.quantity <= 0 ? (
                        <span className="text-[#687745]">Esgotado</span>
                      ) : expired ? (
                        <span className="font-semibold text-[#964427]">
                          Vencido — venda bloqueada
                        </span>
                      ) : expiringSoon ? (
                        <span className="font-semibold text-[#8C5310]">
                          Prioridade FEFO ({days}d)
                        </span>
                      ) : (
                        <span className="text-[#556B2F]">
                          Válido ({days}d)
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {expired && b.quantity > 0 && (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => handleWriteOffExpiredBatch(b)}
                          className="rounded-md border border-[#B55835]/40 px-2.5 py-1 text-xs font-medium text-[#964427] hover:bg-[#F8E9DF] cursor-pointer whitespace-nowrap"
                        >
                          Baixar vencido
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ABA 3: Importar XML NF-e Fornecedor */}
      {activeTab === 'xml' && (
        <div className="space-y-4 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-base font-semibold text-[#2C3618]">
                Entrada de estoque por XML da NF-e do fornecedor
              </h2>
              <p className="mt-1 text-xs text-[#4E5C2E]">
                Lê produtos, quantidades, custos, NCM, lote (&lt;nLote&gt;) e validade (&lt;dVal&gt;) automaticamente.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <label className="inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#4B5D28] cursor-pointer whitespace-nowrap">
                <Upload className="h-4 w-4" />
                Selecionar arquivo .XML
                <input
                  type="file"
                  accept=".xml,text/xml"
                  onChange={handleXmlFileUpload}
                  className="hidden"
                />
              </label>
              <button
                type="button"
                onClick={() => processXmlText(SAMPLE_SUPPLIER_NFE_XML)}
                className="rounded-lg border border-[#DFD6BE] px-3.5 py-2 text-xs font-medium text-[#2C3618] hover:bg-[#F1EBDB] cursor-pointer whitespace-nowrap"
              >
                Carregar XML de exemplo
              </button>
            </div>
          </div>

          {parsedXml && (
            <div className="space-y-4 border-t border-[#DFD6BE] pt-4">
              <div className="grid grid-cols-1 gap-3 rounded-lg bg-[#FAF6EC] p-4 text-xs sm:grid-cols-3">
                <div>
                  <span className="text-[#4E5C2E]">Fornecedor</span>
                  <p className="font-semibold text-[#2C3618]">
                    {parsedXml.supplierName}
                  </p>
                </div>
                <div>
                  <span className="text-[#4E5C2E]">NF-e / Emissão</span>
                  <p className="font-mono font-semibold text-[#2C3618]">
                    Nº {parsedXml.nfeNumber} · {formatDateBR(parsedXml.issuedAt)}
                  </p>
                </div>
                <div>
                  <span className="text-[#4E5C2E]">Chave de acesso</span>
                  <p className="truncate font-mono text-[#2C3618]">
                    {parsedXml.nfeKey || '—'}
                  </p>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#DFD6BE] text-[#4E5C2E]">
                    <tr>
                      <th className="py-2 pr-3">Item do XML</th>
                      <th className="py-2 pr-3">Lote / Validade</th>
                      <th className="py-2 pr-3 text-right">Qtde / Custo</th>
                      <th className="py-2">Vincular à variação da loja</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DFD6BE]">
                    {parsedXml.items.map((item, idx) => (
                      <tr key={item.itemNumber}>
                        <td className="py-3 pr-3">
                          <p className="font-medium text-[#2C3618]">
                            {item.name}
                          </p>
                          <p className="font-mono text-[#4E5C2E]">
                            EAN {item.gtin || '—'} · NCM {item.ncm}
                          </p>
                        </td>
                        <td className="py-3 pr-3 font-mono tabular-nums">
                          <p>{item.batchCode}</p>
                          <p className="text-[#4E5C2E]">
                            {item.expiresAt
                              ? formatDateBR(item.expiresAt)
                              : 'Sem validade no XML'}
                          </p>
                        </td>
                        <td className="py-3 pr-3 text-right font-mono tabular-nums">
                          <p className="font-semibold text-[#2C3618]">
                            +{item.quantity} {item.unit}
                          </p>
                          <p className="text-[#4E5C2E]">
                            {formatBRL(item.unitCost)}
                          </p>
                        </td>
                        <td className="py-3">
                          <select
                            value={xmlMappings[idx] || ''}
                            onChange={(e) =>
                              setXmlMappings({
                                ...xmlMappings,
                                [idx]: e.target.value,
                              })
                            }
                            className="w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs"
                          >
                            <option value="">Ignorar este item</option>
                            {variants.map((v) => (
                              <option key={v.id} value={v.id}>
                                {v.productName} — {v.label} ({v.sku})
                              </option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setParsedXml(null)}
                  className="rounded-lg border border-[#DFD6BE] px-4 py-2 text-xs font-medium text-[#4E5C2E]"
                >
                  Descartar
                </button>
                <button
                  type="button"
                  disabled={saving || readOnly}
                  onClick={handleConfirmXmlEntry}
                  className="inline-flex items-center gap-2 rounded-lg bg-[#B55835] px-5 py-2 text-xs font-semibold text-[#FFFDF7] hover:bg-[#964427] disabled:opacity-50 cursor-pointer"
                >
                  <PackageCheck className="h-4 w-4" />
                  {readOnly
                    ? 'Simulação visual (somente leitura)'
                    : saving
                      ? 'Lançando...'
                      : 'Confirmar entrada no estoque'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ABA 4: Curva ABC e Sugestao de Compra */}
      {activeTab === 'abc' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="lg:col-span-7 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
            <h2 className="text-base font-semibold text-[#2C3618]">
              Curva ABC do estoque (por valor imobilizado)
            </h2>
            <p className="mt-1 text-xs text-[#4E5C2E]">
              Classe A concentra até 80% do capital em estoque; Classe B até 95%; Classe C os demais itens.
            </p>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#DFD6BE] text-[#4E5C2E]">
                  <tr>
                    <th className="py-2 pr-2">Classe</th>
                    <th className="py-2 pr-2">Item</th>
                    <th className="py-2 pr-2 text-right">Valor em estoque</th>
                    <th className="py-2 text-right">Participação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DFD6BE]">
                  {abcRows.map((row) => (
                    <tr key={row.variantId}>
                      <td className="py-2.5 pr-2 font-mono font-bold text-[#3D4C20]">
                        Classe {row.abcClass}
                      </td>
                      <td className="py-2.5 pr-2">
                        <span className="font-medium text-[#2C3618]">
                          {row.productName}
                        </span>{' '}
                        <span className="text-[#4E5C2E]">({row.label})</span>
                      </td>
                      <td className="py-2.5 pr-2 text-right font-mono tabular-nums text-[#2C3618]">
                        {formatBRL(row.stockValue)}
                      </td>
                      <td className="py-2.5 text-right font-mono tabular-nums text-[#4E5C2E]">
                        {row.sharePercent}% (acum. {row.cumulativePercent}%)
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="lg:col-span-5 rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-5">
            <h2 className="text-base font-semibold text-[#2C3618]">
              Sugestão de compra ({purchaseSuggestions.length})
            </h2>
            <p className="mt-1 text-xs text-[#4E5C2E]">
              Itens abaixo do estoque mínimo com sugestão de reposição para 2x o mínimo.
            </p>
            {purchaseSuggestions.length === 0 ? (
              <p className="py-8 text-xs text-[#4E5C2E]">
                Nenhuma reposição urgente no momento.
              </p>
            ) : (
              <div className="mt-4 divide-y divide-[#DFD6BE]">
                {purchaseSuggestions.map((v) => {
                  const suggestedQty = Math.max(1, Math.ceil(v.minStock * 2 - v.stockQty));
                  return (
                    <div
                      key={v.id}
                      className="flex items-center justify-between gap-3 py-3 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-medium text-[#2C3618]">
                          {v.productName}
                        </p>
                        <p className="text-[#4E5C2E]">
                          {v.label} · Atual: {v.stockQty} / Mín: {v.minStock}
                        </p>
                      </div>
                      <div className="text-right shrink-0 font-mono tabular-nums">
                        <p className="font-semibold text-[#B55835]">
                          Comprar +{suggestedQty}
                        </p>
                        <p className="text-[#4E5C2E]">
                          Est. {formatBRL(suggestedQty * v.costPrice)}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ABA 5: Historico de Movimentacoes */}
      {activeTab === 'movements' && (
        <div className="rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[#DFD6BE] bg-[#FAF6EC] font-medium text-[#4E5C2E]">
              <tr>
                <th className="px-4 py-3">Produto / Embalagem</th>
                <th className="px-4 py-3">Motivo / Lote</th>
                <th className="px-4 py-3">Responsável</th>
                <th className="px-4 py-3 text-right">Movimento</th>
                <th className="px-4 py-3 text-right">Saldo final</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#DFD6BE]">
              {movements.map((m) => (
                <tr key={m.id}>
                  <td className="px-4 py-3">
                    <p className="font-medium text-[#2C3618]">
                      {m.productName}
                    </p>
                    <p className="text-[#4E5C2E]">{m.variantLabel}</p>
                  </td>
                  <td className="px-4 py-3">
                    <p className="text-[#2C3618]">{m.reason}</p>
                    {m.batchCode && (
                      <p className="font-mono text-[#4E5C2E]">
                        Lote {m.batchCode}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-3 text-[#4E5C2E]">{m.actorName}</td>
                  <td
                    className={`px-4 py-3 text-right font-mono font-semibold tabular-nums ${
                      m.quantityDelta >= 0 ? 'text-[#556B2F]' : 'text-[#964427]'
                    }`}
                  >
                    {m.quantityDelta >= 0 ? `+${m.quantityDelta}` : m.quantityDelta}
                  </td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums text-[#2C3618]">
                    {m.newQty}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Modal Conversao para Granel */}
      {bulkModalVariant && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3">
              <h2 className="text-base font-bold text-[#2C3618]">
                Converter saco fechado em granel (kg)
              </h2>
              <button
                type="button"
                onClick={() => setBulkModalVariant(null)}
                className="p-1 text-[#4E5C2E]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleConfirmBulkConversion} className="mt-4 space-y-4">
              {(() => {
                const source = variants.find(
                  (v) => v.id === bulkModalVariant.bulkSourceVariantId,
                );
                const fefoBatches = sortBatchesFefo(
                  batches.filter(
                    (b) =>
                      b.variantId === bulkModalVariant.bulkSourceVariantId &&
                      b.quantity > 0 &&
                      !isBatchExpired(b.expiresAt),
                  ),
                );
                return (
                  <>
                    <div className="rounded-lg bg-[#FAF6EC] p-3 text-xs space-y-1">
                      <p className="font-semibold text-[#2C3618]">
                        {bulkModalVariant.productName}
                      </p>
                      <p className="text-[#4E5C2E]">
                        Origem: {source?.label} (disponível: {source?.stockQty ?? 0}) → Destino: {bulkModalVariant.label} (atual: {formatKg(bulkModalVariant.stockQty)})
                      </p>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-[#4E5C2E]">
                        Lote a abrir (ordem FEFO — vence antes)
                      </label>
                      <select
                        value={selectedSourceBatchId}
                        onChange={(e) =>
                          setSelectedSourceBatchId(e.target.value)
                        }
                        className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm"
                      >
                        <option value="">Sem vínculo de lote específico</option>
                        {fefoBatches.map((b) => (
                          <option key={b.id} value={b.id}>
                            Lote {b.batchCode} · Vence {formatDateBR(b.expiresAt)} · Saldo {b.quantity}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-[#4E5C2E]">
                        Quantidade de sacos a abrir
                      </label>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        value={bagsToConvert}
                        onChange={(e) =>
                          setBagsToConvert(Number(e.target.value))
                        }
                        className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm tabular-nums"
                      />
                      <p className="mt-1 text-xs font-medium text-[#556B2F] tabular-nums">
                        Creditará +{formatKg(bagsToConvert * (source?.packWeightKg || 0))} no estoque a granel.
                      </p>
                    </div>
                  </>
                );
              })()}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setBulkModalVariant(null)}
                  className="rounded-lg border border-[#DFD6BE] px-4 py-2 text-sm text-[#4E5C2E]"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-[#B55835] px-4 py-2 text-sm font-semibold text-[#FFFDF7] cursor-pointer"
                >
                  {saving ? 'Convertendo...' : 'Confirmar conversão'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Ajuste Inventario */}
      {adjustVariant && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3">
              <h2 className="text-base font-bold text-[#2C3618]">
                Ajuste de inventário
              </h2>
              <button
                type="button"
                onClick={() => setAdjustVariant(null)}
                className="p-1 text-[#4E5C2E]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleConfirmAdjustment} className="mt-4 space-y-3.5">
              <p className="text-xs text-[#4E5C2E]">
                {adjustVariant.productName} · {adjustVariant.label}
              </p>
              <div>
                <label className="block text-xs font-medium text-[#4E5C2E]">
                  Novo saldo contado
                </label>
                <input
                  type="number"
                  step="0.1"
                  min={0}
                  value={adjustNewQty}
                  onChange={(e) => setAdjustNewQty(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4E5C2E]">
                  Motivo obrigatório *
                </label>
                <input
                  type="text"
                  required
                  placeholder="Ex: Contagem física semanal / Avaria de embalagem"
                  value={adjustReason}
                  onChange={(e) => setAdjustReason(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setAdjustVariant(null)}
                  className="rounded-lg border border-[#DFD6BE] px-4 py-2 text-sm text-[#4E5C2E]"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-[#3D4C20] px-4 py-2 text-sm font-semibold text-[#FFFDF7] cursor-pointer"
                >
                  Salvar ajuste
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Novo Lote */}
      {showNewBatchModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6">
            <div className="flex items-center justify-between border-b border-[#DFD6BE] pb-3">
              <h2 className="text-base font-bold text-[#2C3618]">
                Entrada manual de lote
              </h2>
              <button
                type="button"
                onClick={() => setShowNewBatchModal(false)}
                className="p-1 text-[#4E5C2E]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleCreateBatch} className="mt-4 space-y-3">
              <div>
                <label className="block text-xs font-medium text-[#4E5C2E]">
                  Produto / Embalagem
                </label>
                <select
                  value={newBatchForm.variantId}
                  onChange={(e) =>
                    setNewBatchForm({
                      ...newBatchForm,
                      variantId: e.target.value,
                    })
                  }
                  className="mt-1 w-full rounded-lg border border-[#DFD6BE] bg-[#FFFDF7] px-3 py-2 text-sm"
                >
                  {variants.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.productName} — {v.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Código do lote *
                  </label>
                  <input
                    type="text"
                    required
                    value={newBatchForm.batchCode}
                    onChange={(e) =>
                      setNewBatchForm({
                        ...newBatchForm,
                        batchCode: e.target.value,
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Validade *
                  </label>
                  <input
                    type="date"
                    required
                    value={newBatchForm.expiresAt}
                    onChange={(e) =>
                      setNewBatchForm({
                        ...newBatchForm,
                        expiresAt: e.target.value,
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Quantidade *
                  </label>
                  <input
                    type="number"
                    min={0.1}
                    step="0.1"
                    value={newBatchForm.quantity}
                    onChange={(e) =>
                      setNewBatchForm({
                        ...newBatchForm,
                        quantity: Number(e.target.value),
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4E5C2E]">
                    Nº NF-e (opcional)
                  </label>
                  <input
                    type="text"
                    value={newBatchForm.nfeNumber}
                    onChange={(e) =>
                      setNewBatchForm({
                        ...newBatchForm,
                        nfeNumber: e.target.value,
                      })
                    }
                    className="mt-1 w-full rounded-lg border border-[#DFD6BE] px-3 py-2 text-sm font-mono"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowNewBatchModal(false)}
                  className="rounded-lg border border-[#DFD6BE] px-4 py-2 text-sm text-[#4E5C2E]"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-[#3D4C20] px-4 py-2 text-sm font-semibold text-[#FFFDF7] cursor-pointer"
                >
                  Salvar lote
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
