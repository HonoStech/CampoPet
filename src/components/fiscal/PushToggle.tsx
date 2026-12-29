import React, { useEffect, useState } from 'react';
import { Bell, BellOff } from 'lucide-react';
import { sendTestPushViaServer } from '../../lib/apiClient.ts';
import { classifyError } from '../../lib/errorHandling.ts';
import { readPushState, turnOffPush, turnOnPush, type PushState } from '../../lib/pushNotifications.ts';
import { SECONDARY, TEXT } from './panel.ts';

const HELP: Partial<Record<PushState, string>> = {
  unsupported: 'Este navegador não recebe notificações. Use o Chrome, o Edge ou o Firefox no endereço publicado do sistema.',
  'needs-install': 'No iPhone e no iPad, toque em Compartilhar, depois em Adicionar à Tela de Início, e abra o sistema por lá para ligar as notificações.',
  blocked: 'As notificações deste site estão bloqueadas. Libere nas configurações do navegador e abra o sistema de novo.',
  off: 'Receba as notas novas neste aparelho, mesmo com o sistema fechado.',
  on: 'Este aparelho recebe as notas novas, mesmo com o sistema fechado.',
};

interface PushToggleProps {
  storeId: string;
  /** Na janela de aviso, só aparece quando falta ligar as notificações neste aparelho. */
  isBrief?: boolean;
  onChanged?: () => void;
}

export const PushToggle: React.FC<PushToggleProps> = ({ storeId, isBrief = false, onChanged }) => {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let isStale = false;
    setState(null);
    setMessage('');
    readPushState(storeId)
      .then((next) => !isStale && setState(next))
      // Sem internet, o botão continua: ligar de novo não faz mal.
      .catch(() => !isStale && setState('off'));
    return () => {
      isStale = true;
    };
  }, [storeId]);

  const run = async (action: () => Promise<string>) => {
    setBusy(true);
    setMessage('');
    try {
      setMessage(await action());
    } catch (err) {
      setMessage(err instanceof DOMException ? 'O navegador não conseguiu ligar as notificações. Tente de novo.' : classifyError(err).userMessage);
    } finally {
      setBusy(false);
    }
  };
  const turnOn = async () => {
    const next = await turnOnPush(storeId);
    setState(next);
    if (next === 'on') onChanged?.();
    return '';
  };
  const turnOff = async () => {
    await turnOffPush(storeId);
    setState('off');
    onChanged?.();
    return 'Notificações desligadas neste aparelho.';
  };
  const test = async () => {
    const { sent } = await sendTestPushViaServer(storeId);
    if (sent > 0) return 'Teste enviado. Se não aparecer em um minuto, confira as notificações do aparelho.';
    const next = await readPushState(storeId);
    setState(next);
    return next === 'on' ? 'O teste não saiu. Tente de novo em alguns minutos.' : 'A inscrição deste aparelho venceu. Ative as notificações de novo.';
  };

  if (!state || (isBrief && !message && state !== 'off' && state !== 'needs-install')) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p className={`${TEXT} min-w-48 flex-1`}>{HELP[state]}</p>
      {state === 'off' && (
        <button type="button" disabled={busy} onClick={() => void run(turnOn)} className={SECONDARY}>
          <Bell className="h-3.5 w-3.5" /> Ativar notificações
        </button>
      )}
      {state === 'on' && (
        <>
          <button type="button" disabled={busy} onClick={() => void run(test)} className={SECONDARY}>
            Enviar teste
          </button>
          <button type="button" disabled={busy} onClick={() => void run(turnOff)} className={SECONDARY}>
            <BellOff className="h-3.5 w-3.5" /> Desligar
          </button>
        </>
      )}
      {message && (
        <p role="status" className={`${TEXT} w-full`}>
          {message}
        </p>
      )}
    </div>
  );
};
