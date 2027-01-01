import React from 'react';
import { paymentMethodFor, type PlanSelection } from '../../lib/contracting.ts';
import { INPUT, INPUT_LABEL, SOFT_TEXT } from './styles.ts';

interface PayerEmailFieldProps {
  selection: PlanSelection;
  value: string;
  onChange: (email: string) => void;
}

/** O Mercado Pago liga a cobrança automática do plano anual à conta deste e-mail. No mensal, o campo não aparece. */
export const PayerEmailField: React.FC<PayerEmailFieldProps> = ({ selection, value, onChange }) =>
  paymentMethodFor(selection.billingCycle) === 'cartao_recorrente' ? (
    <label className={INPUT_LABEL}>
      E-mail da sua conta do Mercado Pago
      <input type="email" required maxLength={254} autoComplete="email" value={value} onChange={(e) => onChange(e.target.value)} className={INPUT} />
      <span className={`mt-1 block font-normal ${SOFT_TEXT}`}>
        Use o e-mail da conta que vai autorizar a cobrança. Se for outro, o Mercado Pago pode não deixar você concluir.
      </span>
    </label>
  ) : null;
