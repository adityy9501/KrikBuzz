import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error.message };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[krikbuzz] render error', error, info.componentStack);
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-full flex-col items-center justify-center gap-4 p-6 text-center" role="alert">
          <h1 className="text-xl font-bold">Something went wrong</h1>
          <p className="text-sm text-white/70">{this.state.message}</p>
          <button
            type="button"
            className="tab-focus rounded-lg bg-flame-500 px-5 py-2.5 font-semibold text-pitch-950"
            onClick={() => window.location.reload()}
          >
            Reload the app
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
