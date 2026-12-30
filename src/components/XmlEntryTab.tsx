import { FileText, Plus, Upload } from 'lucide-react';
import React, { useRef, useState } from 'react';
import type { PurchaseSource } from '../lib/apiClient.ts';
import { MAX_NFE_XML_BYTES } from '../lib/nfeXmlParser.ts';
import type { ProductVariant, PurchasePreview } from '../types/domain.ts';
import { CARD, PRIMARY, SECONDARY, TEXT, TITLE } from './fiscal/panel.ts';
import { PurchaseEntryForm, PurchaseEntryPanel } from './PurchaseEntryPanel.tsx';

/** Compra inventada, para a demonstração mostrar a conferência sem consultar nem lançar nada. */
const SAMPLE_PURCHASE: PurchasePreview = {
  accessKey: '',
  number: '48210',
  supplierName: 'Distribuidora Rural Exemplo Ltda',
  issuedAt: '2026-12-10',
  totalBrl: 2140.5,
  alreadyInStock: false,
  taxProblem: '',
  warnings: [],
  items: [
    {
      index: 0,
      name: 'RACAO SECA CAES ADULTOS FRANGO 15KG',
      supplierCode: 'RC-1501',
      gtin: '',
      ncm: '23091000',
      unit: 'SC',
      quantity: 10,
      variantId: '',
      productName: 'RACAO SECA CAES ADULTOS FRANGO 15KG',
      unitsPerPackage: 1,
      costBrl: 1349,
      taxes: 'CSOSN 102 · CFOP 5102 · PIS/COFINS tributado',
      notices: [],
    },
    {
      index: 1,
      name: 'XAMPU NEUTRO PET 500ML',
      supplierCode: 'XN-500',
      gtin: '',
      ncm: '33051000',
      unit: 'CX',
      quantity: 2,
      variantId: '',
      productName: 'XAMPU NEUTRO PET 500ML',
      unitsPerPackage: 12,
      costBrl: 791.5,
      taxes: 'CSOSN 102 · CFOP 5102 · PIS/COFINS já pago na indústria (monofásico)',
      question: '1 CX de "XAMPU NEUTRO PET 500ML" são quantas unidades na sua loja?',
      notices: [],
    },
  ],
};

interface XmlEntryTabProps {
  storeId: string;
  variants: ProductVariant[];
  readOnly: boolean;
  /** Recebe a frase que a tela mostra depois do lançamento. */
  onEntered: (message: string) => void;
  /** Falta para quem só recebe com nota. */
  onManualEntry?: () => void;
}

/** Entrada de estoque pelo arquivo da nota do fornecedor, com a mesma conferência das notas que chegam da SEFAZ. */
export const XmlEntryTab: React.FC<XmlEntryTabProps> = ({ storeId, variants, readOnly, onEntered, onManualEntry }) => {
  const [source, setSource] = useState<PurchaseSource | null>(null);
  const [isSample, setIsSample] = useState(false);
  const [fileProblem, setFileProblem] = useState('');
  const lastFile = useRef<File | null>(null);

  const openFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    lastFile.current = file;
    setSource(null);
    const isTooBig = file.size > MAX_NFE_XML_BYTES;
    setFileProblem(isTooBig ? 'Este arquivo é grande demais para uma NF-e. Escolha o XML de uma nota só.' : '');
    if (!isTooBig) {
      const xml = await file.text();
      // Um arquivo grande pode terminar de abrir depois do que foi escolhido em seguida.
      if (lastFile.current === file) setSource({ xml });
    }
    // Permite escolher de novo o mesmo arquivo.
    input.value = '';
  };

  return (
    <div className="space-y-4">
      <div className={`${CARD} flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between`}>
        <div className="max-w-xl space-y-1">
          <h2 className={TITLE}>Entrada de estoque pelo XML do fornecedor</h2>
          <p className={TEXT}>
            Escolha o arquivo XML da nota. O sistema acha os produtos, calcula o custo por unidade, cria os lotes com a validade e pergunta só o que a nota não prova. O que você responder vale para as próximas notas do mesmo fornecedor.
          </p>
          <p className={TEXT}>No plano com notas fiscais e o certificado A1 instalado, as notas chegam sozinhas em Hub Fiscal &gt; Notas de compra.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {readOnly ? (
            <button type="button" onClick={() => setIsSample(true)} className={SECONDARY}>
              <FileText className="h-4 w-4" aria-hidden="true" />
              Ver uma nota de exemplo
            </button>
          ) : (
            <>
              <label className={`${PRIMARY} focus-within:ring-2 focus-within:ring-[#3D4C20] focus-within:ring-offset-2`}>
                <Upload className="h-4 w-4" aria-hidden="true" />
                Escolher o arquivo XML
                <input type="file" accept=".xml,text/xml,application/xml" onChange={(e) => void openFile(e)} className="sr-only" />
              </label>
              {onManualEntry && (
                <button type="button" onClick={onManualEntry} className={SECONDARY}>
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Lançar sem nota
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {fileProblem && (
        <p role="alert" className="text-xs font-medium text-rose-700 dark:text-rose-300">
          {fileProblem}
        </p>
      )}
      {source && (
        <div className={CARD}>
          <PurchaseEntryPanel
            storeId={storeId}
            source={source}
            variants={variants}
            onEntered={(message) => {
              setSource(null);
              onEntered(message);
            }}
            onClose={() => setSource(null)}
          />
        </div>
      )}
      {isSample && (
        <div className={CARD}>
          <PurchaseEntryForm purchase={SAMPLE_PURCHASE} variants={variants} isReadOnly onSubmit={() => undefined} onClose={() => setIsSample(false)} />
        </div>
      )}
    </div>
  );
};
