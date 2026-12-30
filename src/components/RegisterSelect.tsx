import { collection, query, where } from 'firebase/firestore';
import React, { useEffect, useState } from 'react';
import { db } from '../lib/firebase.ts';
import { trackedGetDocs } from '../lib/queryMetrics.ts';
import type { RegisterSession } from '../types/domain.ts';
import { FIELD, LABEL, WARNING } from './fiscal/panel.ts';
import { usePrivacy } from './Privacy.tsx';

interface RegisterSelectProps {
  storeId: string;
  label: string;
  value: string;
  onChange: (registerSessionId: string) => void;
}

/** Caixa aberto de onde o dinheiro sai ou em que entra. Com um só aberto, já vem escolhido. */
export function RegisterSelect({ storeId, label, value, onChange }: RegisterSelectProps) {
  const { name } = usePrivacy();
  const [open, setOpen] = useState<RegisterSession[] | null>(null);
  useEffect(() => {
    let isStale = false;
    trackedGetDocs(query(collection(db, 'stores', storeId, 'registerSessions'), where('status', '==', 'open')), {
      module: 'pdv',
      logicalPath: 'stores/{storeId}/registerSessions',
    })
      .then((snap) => {
        if (isStale) return;
        const found = snap.docs.map((d) => ({ ...(d.data() as RegisterSession), id: d.id }));
        setOpen(found);
        if (found.length === 1) onChange(found[0].id);
      })
      // Sem a lista, o servidor ainda usa o único caixa aberto ou responde o que falta.
      .catch(() => undefined);
    return () => {
      isStale = true;
    };
    // Só recarrega quando a loja muda: escolher um caixa não pode buscar a lista de novo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeId]);

  if (!open) return null;
  if (open.length === 0) return <p className={WARNING}>Nenhum caixa aberto. Abra um no PDV primeiro.</p>;
  return (
    <label className={LABEL}>
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)} className={FIELD}>
        {open.length > 1 && <option value="">Escolha o caixa</option>}
        {open.map((register) => (
          <option key={register.id} value={register.id}>
            {register.registerName} · {name(register.operatorName)}
          </option>
        ))}
      </select>
    </label>
  );
}
