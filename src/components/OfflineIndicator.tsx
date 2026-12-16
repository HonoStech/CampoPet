import React from 'react';
import { WifiOff } from 'lucide-react';
import { useOnlineStatus } from '../hooks/usePWAInstall.ts';

export const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();

  if (isOnline) return null;

  return (
    <div
      role="status"
      className="fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-lg border border-[#DFD6BE] bg-[#2C3618] px-3.5 py-2 text-xs font-medium text-[#FFFDF7]"
    >
      <WifiOff className="h-3.5 w-3.5 text-[#F8E9DF]" />
      Sem conexão — exibindo dados salvos localmente
    </div>
  );
};
