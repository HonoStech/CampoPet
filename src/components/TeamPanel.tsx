/** Equipe da loja: quem tem acesso, com qual perfil, e os convites. Toda mudança passa pelo servidor, que confere o limite do plano. */
import { useState, type FormEvent } from 'react';
import { Lock, MailPlus } from 'lucide-react';
import { inviteMemberViaServer, setInviteViaServer, updateMemberViaServer } from '../lib/apiClient.ts';
import { classifyError } from '../lib/errorHandling.ts';
import { ROLE_LABELS, STAFF_ROLES, type StoreInvite, type UserProfile, type UserRole } from '../types/domain.ts';
import { usePrivacy } from './Privacy.tsx';
import { rolesManagedBy } from '../lib/permissions.ts';
import { CARD, DANGER, FIELD, LABEL, PRIMARY, SECONDARY, TEXT, TITLE } from './fiscal/panel.ts';

interface TeamPanelProps {
  storeId: string;
  members: UserProfile[];
  invites: StoreInvite[];
  role: UserRole;
  actorUid: string;
  /** Pessoas com acesso e convites em aberto de todas as lojas da empresa. Falta enquanto o plano não carregou. */
  seats?: { used: number; limit: number };
  onRefresh: () => Promise<void>;
}

const ROLE_SCOPES: Array<{ role: UserRole; scope: string }> = [
  { role: 'admin', scope: 'Todas as funções, inclusive o plano, os pagamentos e os dados da loja.' },
  { role: 'manager', scope: 'Vendas, notas de venda e de compra, cancelamento, produtos e preços, fiado, financeiro e a equipe do caixa e do estoque. Consulta o estoque e as validades.' },
  { role: 'cashier', scope: 'Vendas e a nota da venda, pedidos do site e baixa do fiado. Consulta o estoque e as validades.' },
  { role: 'stockist', scope: 'Consulta o estoque e as validades e recebe as notas de compra.' },
];

export function TeamPanel({ storeId, members, invites, role, actorUid, seats, onRefresh }: TeamPanelProps) {
  /** O gerente cuida só de quem está no caixa e no estoque. */
  const managed = rolesManagedBy(role);
  const privacy = usePrivacy();
  const [email, setEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<UserRole>('cashier');
  const [isSaving, setIsSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; isError: boolean } | null>(null);

  async function save(action: () => Promise<string>) {
    setIsSaving(true);
    setMessage(null);
    try {
      setMessage({ text: await action(), isError: false });
      await onRefresh();
    } catch (err) {
      setMessage({ text: classifyError(err).userMessage, isError: true });
    } finally {
      setIsSaving(false);
    }
  }

  const handleInvite = (event: FormEvent) => {
    event.preventDefault();
    void save(async () => {
      await inviteMemberViaServer(storeId, { email, role: inviteRole });
      setEmail('');
      return `Convite criado para ${email.trim().toLowerCase()}. O sistema não envia e-mail: peça para a pessoa abrir este site e entrar com esse endereço.`;
    });
  };

  const handleRole = (member: UserProfile, next: UserRole) => {
    const isLeaving = next === 'customer';
    if (isLeaving && !window.confirm(`Tirar ${privacy.name(member.displayName)} da equipe? O acesso acaba na hora, e para voltar a pessoa precisa de outro convite.`)) return;
    void save(async () => {
      await updateMemberViaServer(storeId, member.id, { role: next });
      return isLeaving ? `${privacy.name(member.displayName)} saiu da equipe.` : `Perfil de ${privacy.name(member.displayName)}: ${ROLE_LABELS[next]}.`;
    });
  };

  const handleAccess = (member: UserProfile) =>
    save(async () => {
      await updateMemberViaServer(storeId, member.id, { active: !member.active });
      return `${privacy.name(member.displayName)} ${member.active ? 'ficou sem acesso' : 'voltou a ter acesso'} à loja.`;
    });

  const inviteStatus = (invite: StoreInvite) =>
    invite.acceptedByUid || members.some((member) => member.inviteId === invite.id) ? 'usado' : invite.active ? 'aberto' : 'cancelado';
  const listed = invites
    .map((invite) => ({ invite, status: inviteStatus(invite) }))
    .sort((a, b) => Number(b.status === 'aberto') - Number(a.status === 'aberto'));

  return (
    <div className={`${CARD} space-y-5`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className={TITLE}>Equipe e convites</h2>
        {seats && (
          <p className={`${TEXT} tabular-nums`}>
            Pessoas com acesso e convites em aberto, em todas as lojas: <strong>{seats.used}</strong>
            {seats.limit === -1 ? ' (sem limite no plano)' : <> de <strong>{seats.limit}</strong></>}
          </p>
        )}
      </div>

      {message && (
        <p
          role={message.isError ? 'alert' : 'status'}
          className={`rounded-lg px-3 py-2 text-xs font-medium ${
            message.isError
              ? 'bg-[#F8E9DF] text-[#964427] dark:bg-[#341E17] dark:text-[#F2A990]'
              : 'bg-[#EBF0DB] text-[#3D4C20] dark:bg-[#232D1B] dark:text-[#C8DDA2]'
          }`}
        >
          {message.text}
        </p>
      )}

      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        {ROLE_SCOPES.map((item) => (
          <div key={item.role} className="rounded-lg border border-[#DFD6BE] bg-[#FAF6EC] p-3 dark:border-[#323A27] dark:bg-[#161A12]">
            <dt className="text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]">{ROLE_LABELS[item.role]}</dt>
            <dd className={`mt-1 ${TEXT}`}>{item.scope}</dd>
          </div>
        ))}
      </dl>

      {managed.length > 0 && (
        <form
          onSubmit={handleInvite}
          className="grid grid-cols-1 gap-3 rounded-xl border border-[#DFD6BE] bg-[#FAF6EC] p-4 sm:grid-cols-4 dark:border-[#323A27] dark:bg-[#161A12]"
        >
          <label className={`sm:col-span-2 ${LABEL}`}>
            E-mail de quem vai trabalhar na loja
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="colaborador@exemplo.com.br"
              className={FIELD}
            />
          </label>
          <label className={LABEL}>
            Perfil na loja
            <select value={inviteRole} onChange={(e) => setInviteRole(e.target.value as UserRole)} className={FIELD}>
              {[...managed].reverse().map((option) => (
                <option key={option} value={option}>{ROLE_LABELS[option]}</option>
              ))}
            </select>
          </label>
          <div className="flex items-end">
            <button type="submit" disabled={isSaving} className={`w-full ${PRIMARY}`}>
              <MailPlus className="h-3.5 w-3.5" />
              Criar convite
            </button>
          </div>
        </form>
      )}

      {managed.length === 0 ? (
        <p className="flex items-center gap-2 rounded-lg bg-[#F8E9DF] p-4 text-xs text-[#964427] dark:bg-[#341E17] dark:text-[#F2A990]">
          <Lock className="h-4 w-4 shrink-0" />
          O perfil {ROLE_LABELS[role]} não vê a equipe da loja.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[#DFD6BE] text-[#4E5C2E] dark:border-[#323A27] dark:text-[#B4BEA3]">
              <tr>
                <th className="py-2.5 pr-3">Nome e e-mail</th>
                <th className="py-2.5 pr-3">Perfil</th>
                <th className="py-2.5 text-right">Acesso</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#DFD6BE] dark:divide-[#323A27]">
              {members.map((member) => {
                const isSelf = member.uid === actorUid;
                const canChange = !isSelf && managed.includes(member.role);
                return (
                  <tr key={member.id}>
                    <td className="py-3 pr-3">
                      <p className="font-medium text-[#2C3618] dark:text-[#F4F1E6]">
                        {privacy.name(member.displayName)}
                        {isSelf && ' (você)'}
                      </p>
                      <p className="text-[#4E5C2E] dark:text-[#B4BEA3]">{privacy.email(member.email)}</p>
                    </td>
                    <td className="py-3 pr-3">
                      <select
                        aria-label={`Perfil de ${privacy.name(member.displayName)}`}
                        disabled={!canChange || isSaving}
                        value={member.role}
                        onChange={(e) => handleRole(member, e.target.value as UserRole)}
                        className="rounded-md border border-[#DFD6BE] bg-[#FFFDF7] px-2.5 py-1.5 text-xs text-[#2C3618] disabled:opacity-60 dark:border-[#323A27] dark:bg-[#161A12] dark:text-[#F4F1E6]"
                      >
                        {(canChange ? managed : STAFF_ROLES).map((option) => (
                          <option key={option} value={option}>{ROLE_LABELS[option]}</option>
                        ))}
                        <option value="customer">Tirar da equipe</option>
                      </select>
                    </td>
                    <td className="py-3 text-right">
                      <span className="mr-2 text-[#4E5C2E] dark:text-[#B4BEA3]">{member.active ? 'Ligado' : 'Desligado'}</span>
                      {canChange && (
                        <button type="button" disabled={isSaving} onClick={() => void handleAccess(member)} className={member.active ? DANGER : SECONDARY}>
                          {member.active ? 'Desligar' : 'Ligar'}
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

      {managed.length > 0 && listed.length > 0 && (
        <div className="border-t border-[#DFD6BE] pt-4 dark:border-[#323A27]">
          <h3 className="text-xs font-semibold text-[#2C3618] dark:text-[#F4F1E6]">Convites desta loja</h3>
          <ul className="mt-2 divide-y divide-[#DFD6BE] text-xs dark:divide-[#323A27]">
            {listed.map(({ invite, status }) => (
              <li key={invite.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
                <p className="text-[#4E5C2E] dark:text-[#B4BEA3]">
                  <span className="font-medium text-[#2C3618] dark:text-[#F4F1E6]">{privacy.email(invite.email)}</span> · {ROLE_LABELS[invite.role]} · {status}
                </p>
                {status !== 'usado' && (
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={() =>
                      void save(async () => {
                        await setInviteViaServer(storeId, invite.id, !invite.active);
                        return invite.active ? `Convite de ${privacy.email(invite.email)} cancelado.` : `Convite de ${privacy.email(invite.email)} voltou a valer.`;
                      })
                    }
                    className={invite.active ? DANGER : SECONDARY}
                  >
                    {invite.active ? 'Cancelar convite' : 'Voltar a valer'}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
