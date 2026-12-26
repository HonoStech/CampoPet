/** Aviso de envio sem resposta: o operador escolhe entre conferir o anterior e emitir outra nota. */
export default function UnresolvedEmissionNotice({
  busy,
  onResume,
  onEmitAsNew,
}: {
  busy: boolean;
  onResume: () => void;
  onEmitAsNew: () => void;
}) {
  return (
    <div role="alert" className="space-y-2 rounded-lg bg-[#F6E7CF] p-3 text-xs text-[#6B4410]">
      <p>
        O envio anterior ficou sem resposta e a nota pode ter saído. Os dados mudaram desde então: confira o envio
        anterior antes de emitir outra nota.
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={onResume}
          className="rounded-lg bg-[#3D4C20] px-3 py-1.5 font-semibold text-white disabled:opacity-60 cursor-pointer"
        >
          Conferir envio anterior
        </button>
        <button
          type="button"
          disabled={busy}
          // Este botão não envia o formulário, então a conferência dos campos é pedida aqui.
          onClick={(e) => {
            if (e.currentTarget.form?.reportValidity() ?? true) onEmitAsNew();
          }}
          className="rounded-lg border border-[#6B4410]/40 px-3 py-1.5 font-semibold disabled:opacity-60 cursor-pointer"
        >
          É outra nota, emitir
        </button>
      </div>
    </div>
  );
}
