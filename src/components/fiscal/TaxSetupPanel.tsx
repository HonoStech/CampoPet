import React, { useCallback, useEffect, useState } from 'react';
import { fetchTaxSetupViaServer } from '../../lib/apiClient.ts';
import { classifyError } from '../../lib/errorHandling.ts';
import { TAX_GROUP_KEYS, TAX_GROUPS } from '../../lib/itemTaxes.ts';
import { formatDateBR, formatDateTimeBR } from '../../lib/utils.ts';
import type { TaxProductNote, TaxSetup, TaxSetupStatus } from '../../types/domain.ts';
import { CARD, type FiscalConfigPanelProps, PRIMARY, SECONDARY, TEXT, TITLE, WARNING } from './panel.ts';
import { TaxChoiceDialog } from './TaxChoiceDialog.tsx';
import { describeChoice, REGIME_LABELS } from './TaxFields.tsx';
import { TaxImpactView } from './TaxImpactView.tsx';
import { TaxSetupForm } from './TaxSetupForm.tsx';

const SUMMARY = 'cursor-pointer text-xs font-semibold text-[#3D4C20] dark:text-[#CBE09A]';

/** As respostas da loja, para o gerente e o contador lerem sem abrir o formulário. */
const TableAnswers: React.FC<{ setup: TaxSetup }> = ({ setup }) => (
  <details>
    <summary className={SUMMARY}>Ver a tabela</summary>
    <ul className="mt-2 divide-y divide-[#DFD6BE]/70 text-xs dark:divide-[#323A27]">
      {setup.regime === 'regime_regular' && (
        <li className="py-1.5">
          <span className="font-medium">Base do ICMS (a partir de 01/03/2027)</span>:{' '}
          {setup.excludeIbsCbsFromIcmsBase
            ? `exclui IBS e CBS${setup.icmsBaseProcessNumber ? ` · processo ${setup.icmsBaseProcessNumber}` : ''}`
            : 'inclui IBS e CBS (padrão das SEFAZ estaduais)'}
        </li>
      )}
      {TAX_GROUP_KEYS.map((key) => (
        <li key={key} className="py-1.5">
          <span className="font-medium">{TAX_GROUPS[key].label}</span>: {describeChoice(setup.groups[key], setup.regime)}
          {setup.groups[key].ignorePisCofinsList && ' · PIS/COFINS sempre tributado'}
        </li>
      ))}
      {setup.ncmRules.map((rule) => (
        <li key={rule.ncm} className="py-1.5">
          <span className="font-medium tabular-nums">NCM {rule.ncm}</span>: {describeChoice(rule, setup.regime)}
        </li>
      ))}
    </ul>
  </details>
);

const LawChanges: React.FC<{ store: TaxSetupStatus['store'] }> = ({ store }) => (
  <details className={CARD}>
    <summary className={SUMMARY}>O que muda em 2027</summary>
    <ul className="mt-2 list-disc space-y-1 pl-4 text-xs">
      {store.regime === 'regime_regular' ? (
        <li>
          01/03/2027: acabam o PIS e a COFINS e começa a cobrança do IBS e da CBS por fora do produto. Por padrão, IBS e CBS entram na base do ICMS (entendimento das SEFAZ estaduais); se a loja tiver decisão judicial para excluí-los, ajuste em "Mudar a tabela".
        </li>
      ) : (
        <li>01/03/2027: a nota do Simples passa a informar o IBS e a CBS que já estão no DAS. Peça ao contador os dois percentuais e escreva em "Empresa e certificado".</li>
      )}
      {store.uf === 'SP' && <li>01/04/2027: São Paulo tira mais 149 produtos da substituição tributária. Confira a tabela de novo nessa data.</li>}
      {store.regime === 'regime_regular' && <li>31/12/2027: termina o Convênio ICMS 100/97, que reduz o ICMS dos insumos agropecuários.</li>}
    </ul>
  </details>
);

interface TaxSetupPanelProps extends FiscalConfigPanelProps {
  isOwner: boolean;
  /** Impostos de produtos mudaram no servidor. */
  onCatalogChanged: () => Promise<void>;
}

/** Tabela de impostos da loja: a primeira configuração, o que ela faz com os produtos e o que ainda falta responder. */
export const TaxSetupPanel: React.FC<TaxSetupPanelProps> = ({ storeId, busy, errorMsg, run, onConfig, isOwner, onCatalogChanged }) => {
  const [status, setStatus] = useState<TaxSetupStatus | null>(null);
  const [loadProblem, setLoadProblem] = useState('');
  const [isEditing, setIsEditing] = useState(false);
  const [adjusting, setAdjusting] = useState<TaxProductNote | null>(null);

  const load = useCallback(async () => setStatus((await fetchTaxSetupViaServer(storeId)).status), [storeId]);
  const open = useCallback(() => {
    setLoadProblem('');
    load().catch((err: unknown) => setLoadProblem(classifyError(err).userMessage));
  }, [load]);
  useEffect(open, [open]);

  if (!status) {
    return (
      <div className={`${CARD} space-y-3 text-center`}>
        <p className={TEXT}>{loadProblem || 'Abrindo os impostos da loja...'}</p>
        {loadProblem && (
          <button type="button" onClick={open} className={SECONDARY}>
            Tentar de novo
          </button>
        )}
      </div>
    );
  }

  if (isEditing) {
    return (
      <TaxSetupForm
        storeId={storeId}
        busy={busy}
        errorMsg={errorMsg}
        run={run}
        status={status}
        onConfirmed={async (config) => {
          onConfig(config);
          await Promise.all([load(), onCatalogChanged()]);
          setIsEditing(false);
        }}
        onClose={() => setIsEditing(false)}
      />
    );
  }

  const { setup, problem, store, impact } = status;
  const isMei = store.regime === 'mei';
  return (
    <div className="space-y-5 text-[#2C3618] dark:text-[#F4F1E6]">
      <section className={`${CARD} space-y-3`}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-2xl space-y-2">
            <h2 className={TITLE}>Impostos de cada produto</h2>
            {isMei ? (
              <p className={TEXT}>
                No MEI não há o que configurar: o imposto é o valor fixo do DAS, e toda venda sai com CSOSN 102 e CFOP 5102. O produto só precisa do NCM de 8 dígitos.
              </p>
            ) : (
              <p className={TEXT}>
                O proprietário responde uma vez, por categoria. Daí em diante, cada produto recebe os impostos sozinho, na venda e quando chega em nota de compra. O que a tabela não resolver fica parado até a loja responder.
              </p>
            )}
            {setup && !problem && setup.version > 0 && (
              <p className="text-xs font-medium">
                {REGIME_LABELS[store.regime]} em {store.uf}. Confirmada por {setup.confirmedByName} em {formatDateTimeBR(setup.confirmedAt)}
                {setup.accountantName ? `, com o contador ${setup.accountantName}, CRC ${setup.accountantCrc}` : ', sem contador'}. Versão {setup.version}.
              </p>
            )}
          </div>
          {isOwner && (
            <button type="button" disabled={busy} onClick={() => setIsEditing(true)} className={PRIMARY}>
              {isMei ? 'Mudar a entrada de produto novo' : problem ? 'Configurar os impostos' : 'Mudar a tabela'}
            </button>
          )}
        </div>
        {problem && (
          <p role="alert" className={WARNING}>
            {problem} {!isOwner && 'Só o proprietário da loja pode fazer isso.'}
          </p>
        )}
        {status.isReviewDue && (
          <p role="alert" className={WARNING}>
            A tabela foi confirmada há mais de seis meses, e a lei pode ter mudado. O proprietário precisa conferir e confirmar de novo.
          </p>
        )}
        {setup && !problem && !status.isReviewDue && setup.reviewBy && <p className={TEXT}>Próxima conferência até {formatDateBR(setup.reviewBy.slice(0, 10))}.</p>}
        {setup && !problem && !isMei && <TableAnswers setup={setup} />}
      </section>

      {impact && (
        <section className={CARD}>
          <TaxImpactView impact={impact} onAdjust={setAdjusting} />
        </section>
      )}
      {!isMei && <LawChanges store={store} />}

      {adjusting && setup && (
        <TaxChoiceDialog
          storeId={storeId}
          product={adjusting}
          setup={setup}
          isOwner={isOwner}
          onSaved={(message, config) => {
            setAdjusting(null);
            onConfig(config);
            void run(async () => {
              await Promise.all([load(), onCatalogChanged()]);
              return message;
            });
          }}
          onClose={() => setAdjusting(null)}
        />
      )}
    </div>
  );
};
