import React from 'react';
import { usePrivacy } from './Privacy.tsx';

export interface AuditRow {
  id: string;
  action: string;
  entityType: string;
  summary: string;
  actorEmail?: string;
  createdAt?: unknown;
}

const timeFormat = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

function when(value: unknown): string {
  const date = typeof value === 'object' && value !== null && 'toDate' in value ? (value as { toDate: () => Date }).toDate() : null;
  return date ? timeFormat.format(date) : '';
}

/** Registros de auditoria: o que mudou, quem mudou e quando. */
/** O resumo gravado traz o e-mail de convites e acessos. */
const EMAIL_IN_TEXT = /[^\s"@]+@[^\s",;:]+/g;

export function AuditList<T extends AuditRow>({ rows, describeActor }: { rows: T[]; describeActor?: (row: T) => string }) {
  const { email } = usePrivacy();
  if (rows.length === 0) {
    return <p className="text-sm text-[#4E5C2E] dark:text-[#B4BEA3]">Nenhum evento de auditoria registrado ainda.</p>;
  }
  return (
    <ul className="divide-y divide-[#DFD6BE] text-xs dark:divide-[#323A27]">
      {rows.map((row) => (
        <li key={row.id} className="flex flex-col gap-1 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
          <div className="min-w-0">
            <p className="break-words font-semibold text-[#2C3618] dark:text-[#F4F1E6]">{row.summary.replace(EMAIL_IN_TEXT, (found) => email(found))}</p>
            <p className="mt-0.5 text-[#4E5C2E] dark:text-[#B4BEA3]">
              {row.action} · {row.entityType}
            </p>
          </div>
          <div className="shrink-0 text-[#4E5C2E] sm:text-right dark:text-[#B4BEA3]">
            <p>{[describeActor?.(row), row.actorEmail && email(row.actorEmail)].filter(Boolean).join(' · ')}</p>
            <p className="tabular-nums">{when(row.createdAt)}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}
