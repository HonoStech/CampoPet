import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  State
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): State {
    let readable = error.message || 'Ocorreu um erro inesperado.';
    try {
      const parsed = JSON.parse(error.message) as { error?: string; path?: string };
      if (parsed?.error) {
        readable = `Permissão ou consulta recusada${parsed.path ? ` (${parsed.path})` : ''}: ${parsed.error}`;
      }
    } catch {
      // keep raw message
    }
    return { hasError: true, message: readable };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-[#FAF6EC] p-6">
          <div className="w-full max-w-md rounded-xl border border-[#DFD6BE] bg-[#FFFDF7] p-6">
            <div className="flex items-center gap-3 text-[#964427]">
              <AlertTriangle className="h-5 w-5 shrink-0" />
              <h2 className="text-lg font-semibold text-[#2C3618]">
                Não foi possível concluir a operação
              </h2>
            </div>
            <p className="mt-3 text-sm leading-relaxed text-[#4E5C2E]">
              {this.state.message}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-5 inline-flex items-center gap-2 rounded-lg bg-[#3D4C20] px-4 py-2.5 text-sm font-medium text-[#FFFDF7] hover:bg-[#4B5D28] transition-colors cursor-pointer"
            >
              <RotateCcw className="h-4 w-4" />
              Recarregar tela
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
