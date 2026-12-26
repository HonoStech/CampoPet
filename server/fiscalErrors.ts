/** Erro fiscal com status HTTP e código estável para o cliente. */
export class FiscalError extends Error {
  readonly statusCode: number;
  readonly code: string;
  recoverable?: boolean;
  sefazCode?: string;
  sefazMessage?: string;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    extra: { recoverable?: boolean; sefazCode?: string; sefazMessage?: string } = {},
  ) {
    super(message);
    this.name = 'FiscalError';
    this.statusCode = statusCode;
    this.code = code;
    if (extra.recoverable !== undefined) this.recoverable = extra.recoverable;
    if (extra.sefazCode !== undefined) this.sefazCode = extra.sefazCode;
    if (extra.sefazMessage !== undefined) this.sefazMessage = extra.sefazMessage;
  }
}
