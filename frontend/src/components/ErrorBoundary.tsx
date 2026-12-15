import { Component, type ErrorInfo, type ReactNode } from "react";

// Without this, any error while drawing a page unmounts the whole app and
// leaves a blank white screen with no clue why. This shows the error message
// instead (users can screenshot it) and keeps the rest of the app usable.
// Layout passes the current address as resetKey, so moving to another page
// (or tab) clears the error - without remounting a page that's working.
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prev: { resetKey?: string }) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Page error:", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="mx-auto max-w-3xl space-y-3 rounded-lg border border-red-200 bg-red-50 p-5 text-sm text-red-800">
        <div className="text-base font-semibold">Something went wrong on this page.</div>
        <div>
          Please press <span className="font-semibold">Ctrl + F5</span> to reload. If it happens again, send a screenshot of this message to the Budget Officer.
        </div>
        <pre className="whitespace-pre-wrap break-words rounded border border-red-200 bg-white p-2 text-xs text-red-700">
          {error.name}: {error.message}
          {"\n"}Page: {window.location.pathname}
          {window.location.search}
        </pre>
        <button type="button" onClick={() => window.location.reload()} className="rounded-md bg-red-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-600">
          Reload page
        </button>
      </div>
    );
  }
}
