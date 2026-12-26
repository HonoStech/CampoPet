import { Send, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  getFiscalReturnSourceViaServer,
  type FiscalRecipientAddressInput,
} from '../lib/apiClient.ts';
import { useFiscalEmission } from '../hooks/useFiscalEmission.ts';
import { AppOperationalError } from '../lib/errorHandling.ts';
import { describeFiscalOutcome } from '../lib/fiscalAutomation.ts';
import { isValidCpfOrCnpj } from '../lib/fiscalIdentifiers.ts';
import { formatBRL, lookupCep, mergeCepIntoAddress } from '../lib/utils.ts';
import type { FiscalDocument, FiscalReturnSource } from '../types/domain.ts';
import UnresolvedEmissionNotice from './UnresolvedEmissionNotice.tsx';

const INPUT =
  'rounded-lg border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#161A12] px-2.5 py-2 text-xs text-[#2C3618] dark:text-[#F4F1E6]';

const ADDRESS_FIELDS = [
  ['logradouro', 'Logradouro', 'col-span-4'],
  ['numero', 'Número', 'col-span-2'],
  ['bairro', 'Bairro', 'col-span-3'],
  ['cidade', 'Cidade', 'col-span-3'],
  ['uf', 'UF', 'col-span-2'],
  ['codigoMunicipio', 'Código IBGE do município', 'col-span-4'],
] as const;

const toCents = (value: number) => Math.round((value + Number.EPSILON) * 100);

/** Quantidade em kg pode ter três casas: "1.250" aqui é 1,25 kg, não mil duzentos e cinquenta. */
const parseQty = (text: string) => Number(text.trim().replace(',', '.')) || 0;

interface ReturnNoteModalProps {
  storeId: string;
  /** Identificador da nota emitida ou chave da nota de compra. */
  noteId: string;
  onClose: () => void;
  onEmitted: (doc: FiscalDocument) => void;
  /** Uma nota enviada antes foi localizada; os dados que estão na tela ainda não foram enviados. */
  onPreviousFound: () => void;
}

export const ReturnNoteModal: React.FC<ReturnNoteModalProps> = ({ storeId, noteId, onClose, onEmitted, onPreviousFound }) => {
  const [source, setSource] = useState<FiscalReturnSource | null>(null);
  const [quantities, setQuantities] = useState<Record<number, string>>({});
  const [name, setName] = useState('');
  const [document, setDocument] = useState('');
  const [stateRegistration, setStateRegistration] = useState('');
  const [address, setAddress] = useState<FiscalRecipientAddressInput>({
    logradouro: '', numero: '', bairro: '', codigoMunicipio: '', cidade: '', uf: '', cep: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const emission = useFiscalEmission(storeId, 'devolucao');

  useEffect(() => {
    let active = true;
    getFiscalReturnSourceViaServer(storeId, noteId)
      .then(({ source: loaded }) => {
        if (!active) return;
        setSource(loaded);
        setName(loaded.partyName === 'CONSUMIDOR FINAL' ? '' : loaded.partyName);
        setDocument(loaded.partyDocument);
        setStateRegistration(loaded.partyStateRegistration);
        if (loaded.partyAddress) setAddress(loaded.partyAddress);
      })
      .catch((err) => {
        if (active) setError(err instanceof AppOperationalError ? err.userMessage : 'Não foi possível abrir a nota original.');
      });
    return () => {
      active = false;
    };
  }, [storeId, noteId]);

  const lines = (source?.items || [])
    .map((item) => {
      const qty = parseQty(quantities[item.itemNumber] || '');
      // O desconto da nota original volta na mesma proporção.
      const discountCents = item.discountBrl ? Math.round((toCents(item.discountBrl) * qty) / item.qty) : 0;
      return { item, qty, discountCents, totalCents: toCents(item.unitPrice * qty) - discountCents };
    })
    .filter((line) => line.qty > 0);
  const totalCents = lines.reduce((sum, line) => sum + line.totalCents, 0);
  const exceeding = lines.find((line) => line.qty > line.item.availableQty);

  const handleCep = async () => {
    if (address.cep.replace(/\D/g, '').length !== 8) return;
    try {
      const found = await lookupCep(address.cep);
      setAddress((prev) => (prev.cep === address.cep ? mergeCepIntoAddress(prev, found) : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível consultar o CEP.');
    }
  };

  const buildPayload = () => {
    if (!source) return null;
    const problem =
      lines.length === 0
        ? 'Informe a quantidade devolvida de ao menos um item.'
        : exceeding
          ? `${exceeding.item.name}: restam ${exceeding.item.availableQty} ${exceeding.item.unit} para devolver.`
          : !isValidCpfOrCnpj(document)
            ? 'Informe um CPF ou CNPJ válido.'
            : null;
    if (problem) {
      setError(problem);
      return null;
    }
    return {
      customerName: name.trim(),
      customerDocument: document,
      customerStateRegistration: stateRegistration || undefined,
      customerUf: address.uf || undefined,
      customerAddress: address,
      paymentMethod: 'sem_pagamento',
      isReturn: true,
      referenceAccessKey: source.accessKey,
      operationNature: source.kind === 'sale' ? 'DEVOLUCAO DE VENDA' : 'DEVOLUCAO DE COMPRA',
      items: lines.map(({ item, qty, discountCents }) => {
        const { availableQty: _available, itemNumber, ...rest } = item;
        return {
          ...rest,
          cfop: '',
          qty,
          discountBrl: discountCents / 100,
          originalItemNumber: itemNumber,
        };
      }),
    };
  };

  const emitWith = async (action: () => Promise<FiscalDocument | null>, isPrevious = false) => {
    setBusy(true);
    setError(null);
    try {
      const doc = await action();
      if (!doc) return;
      if (isPrevious) {
        setError(`Envio anterior: ${describeFiscalOutcome(doc)} Os dados desta tela não foram enviados. Se ainda falta devolver, confira as quantidades e emita de novo.`);
        onPreviousFound();
        // O que já voltou naquela nota não pode ser devolvido outra vez.
        const refreshed = await getFiscalReturnSourceViaServer(storeId, noteId).catch(() => null);
        if (refreshed) setSource(refreshed.source);
        return;
      }
      if (doc.status === 'rejected') {
        setError(doc.friendlyError || doc.sefazMessage || 'A SEFAZ rejeitou a devolução.');
        return;
      }
      onEmitted(doc);
    } catch (err) {
      setError(err instanceof AppOperationalError ? err.userMessage : 'Não foi possível emitir a devolução.');
    } finally {
      setBusy(false);
    }
  };

  const submitWith = (send: typeof emission.emit) => {
    const payload = buildPayload();
    if (payload) void emitWith(() => send('55', payload));
  };

  const isSale = source?.kind === 'sale';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-labelledby="return-note-title">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submitWith(emission.emit);
        }}
        className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-[#DFD6BE] dark:border-[#323A27] bg-[#FFFDF7] dark:bg-[#1D2218] p-5 space-y-3"
      >
        <div className="flex items-center justify-between">
          <h3 id="return-note-title" className="text-sm font-bold text-[#2C3618] dark:text-[#F4F1E6]">
            {!source ? 'Devolução' : isSale ? `Devolução do cliente — nota ${source.number}` : `Devolução ao fornecedor — nota ${source.number}`}
          </h3>
          <button type="button" aria-label="Fechar" onClick={onClose} className="cursor-pointer text-[#2C3618] dark:text-[#F4F1E6]">
            <X className="h-4 w-4" />
          </button>
        </div>

        {!source && !error && <p className="text-xs text-[#5B673D] dark:text-[#A7B293]">Abrindo a nota original...</p>}

        {source && source.items.length === 0 && (
          <p className="text-xs text-[#5B673D] dark:text-[#A7B293]">
            Esta nota foi emitida sem itens guardados no CampoPet. Emita a devolução no painel do provedor.
          </p>
        )}

        {source && source.items.length > 0 && (
          <>
            <p className="text-xs text-[#5B673D] dark:text-[#A7B293]">
              {isSale
                ? 'A loja emite uma NF-e de entrada para a mercadoria que voltou.'
                : 'A loja emite uma NF-e de saída para o fornecedor.'}{' '}
              A nota não mexe no estoque nem devolve o dinheiro: lance os dois separadamente.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs text-[#2C3618] dark:text-[#F4F1E6]">
                <thead className="border-b border-[#DFD6BE] dark:border-[#323A27] text-[11px] text-[#4E5C2E] dark:text-[#B4BEA3]">
                  <tr>
                    <th className="py-1.5 pr-2">Item</th>
                    <th className="py-1.5 px-2 text-right">Preço</th>
                    <th className="py-1.5 px-2 text-right">Resta devolver</th>
                    <th className="py-1.5 pl-2 text-right">Devolver</th>
                  </tr>
                </thead>
                <tbody>
                  {source.items.map((item) => (
                    <tr key={item.itemNumber} className="border-b border-[#EFE9D8] dark:border-[#252B1E]">
                      <td className="py-1.5 pr-2">{item.name}</td>
                      <td className="py-1.5 px-2 text-right tabular-nums">{formatBRL(item.unitPrice)}</td>
                      <td className="py-1.5 px-2 text-right tabular-nums">
                        {String(item.availableQty).replace('.', ',')} {item.unit}
                      </td>
                      <td className="py-1.5 pl-2 text-right">
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label={`Quantidade devolvida de ${item.name}`}
                          disabled={item.availableQty <= 0}
                          value={quantities[item.itemNumber] || ''}
                          onChange={(e) => setQuantities((prev) => ({ ...prev, [item.itemNumber]: e.target.value }))}
                          placeholder="0"
                          className={`${INPUT} w-20 text-right font-mono disabled:opacity-50`}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <button
                type="button"
                onClick={() =>
                  setQuantities(
                    Object.fromEntries(source.items.map((it) => [it.itemNumber, String(it.availableQty).replace('.', ',')])),
                  )
                }
                className="rounded-md border border-[#DFD6BE] dark:border-[#323A27] px-2.5 py-1.5 text-[11px] font-semibold text-[#2C3618] dark:text-[#F4F1E6] cursor-pointer"
              >
                Devolver tudo
              </button>
              <span className="font-semibold tabular-nums text-[#2C3618] dark:text-[#F4F1E6]">Total: {formatBRL(totalCents / 100)}</span>
            </div>

            <div className="grid grid-cols-6 gap-2">
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={isSale ? 'Nome do cliente' : 'Nome do fornecedor'}
                aria-label={isSale ? 'Nome do cliente' : 'Nome do fornecedor'}
                className={`${INPUT} col-span-6`}
              />
              <input
                type="text"
                required
                value={document}
                onChange={(e) => setDocument(e.target.value)}
                placeholder="CPF ou CNPJ"
                aria-label="CPF ou CNPJ"
                className={`${INPUT} col-span-2 font-mono`}
              />
              <input
                type="text"
                value={stateRegistration}
                onChange={(e) => setStateRegistration(e.target.value)}
                placeholder="Inscrição estadual"
                aria-label="Inscrição estadual"
                className={`${INPUT} col-span-2`}
              />
              <input
                type="text"
                inputMode="numeric"
                value={address.cep}
                onChange={(e) => setAddress({ ...address, cep: e.target.value })}
                onBlur={() => void handleCep()}
                placeholder="CEP"
                aria-label="CEP"
                className={`${INPUT} col-span-2`}
              />
              {ADDRESS_FIELDS.map(([field, label, span]) => (
                <input
                  key={field}
                  type="text"
                  value={address[field]}
                  onChange={(e) =>
                    setAddress({
                      ...address,
                      [field]: field === 'uf' ? e.target.value.toUpperCase().slice(0, 2) : e.target.value,
                    })
                  }
                  placeholder={label}
                  aria-label={label}
                  className={`${INPUT} ${span}`}
                />
              ))}
            </div>
          </>
        )}

        {error && (
          <p role="alert" className="text-xs text-rose-700 dark:text-rose-300">
            {error}
          </p>
        )}
        {emission.needsDecision && (
          <UnresolvedEmissionNotice
            busy={busy}
            onResume={() => void emitWith(emission.resumePrevious, true)}
            onEmitAsNew={() => submitWith(emission.emitAsNew)}
          />
        )}
        {source && source.items.length > 0 && (
          <button
            type="submit"
            disabled={busy || lines.length === 0}
            className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#3D4C20] px-4 py-2 text-xs font-semibold text-white hover:bg-[#2F3B18] disabled:opacity-60 cursor-pointer"
          >
            <Send className="h-3.5 w-3.5" /> {busy ? 'Enviando...' : 'Emitir devolução'}
          </button>
        )}
      </form>
    </div>
  );
};
