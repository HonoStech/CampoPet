import React, { useEffect, useState } from 'react';
import { fetchContractingStatus } from '../../lib/apiClient.ts';
import type { ContractProvider } from '../../types/domain.ts';

/** Contatos de atendimento do CampoPet, os mesmos do contrato. Nada aparece enquanto a contratação não foi aberta. */
export const SupportContact: React.FC<{ className?: string }> = ({ className }) => {
  const [provider, setProvider] = useState<ContractProvider | null>(null);

  useEffect(() => {
    let isStale = false;
    fetchContractingStatus()
      .then((status) => !isStale && setProvider(status.provider))
      // Sem resposta, a tela segue sem os contatos.
      .catch(() => undefined);
    return () => {
      isStale = true;
    };
  }, []);

  if (!provider) return null;
  return (
    <p className={className}>
      Atendimento do CampoPet:{' '}
      <a href={`mailto:${provider.contactEmail}`} className="font-semibold underline">
        {provider.contactEmail}
      </a>
      {provider.contactPhone && ` · ${provider.contactPhone}`}
    </p>
  );
};
